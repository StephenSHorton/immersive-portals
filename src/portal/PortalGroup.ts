import Maid from "@rbxts/maid";
import { CollectionService, Lighting, Players, RunService, Workspace } from "@rbxts/services";

import type { PartnerStreamingConfig, PortalConfig, PortalGroupConfig } from "../types";
import { PairingRegistry } from "./pairing";
import { Portal } from "./Portal";
import { DEFAULT_PARTNER_ATTRIBUTE } from "./PortalPartnerPublisher";
import { type StreamNeed, StreamRequestScheduler } from "./streamSchedule";

let groupCounter = 0;

interface GroupStats {
	portals: number;
	bound: boolean;
	/**
	 * Auto-discovered parts that are eligible (tagged, in Workspace, pair key set)
	 * but have no partner on this client yet, e.g. because the partner has not
	 * streamed in. Stays above 0 when a pair can never form.
	 */
	waitingParts: number;
	/** Whether partner streaming help is running (client, StreamingEnabled, not turned off). */
	partnerStreaming: boolean;
	/** `RequestStreamAroundAsync` calls made for far partners so far. */
	partnerStreamRequests: number;
}

/** How often (seconds) PortalGroup re-checks which parts need their partner streamed in. */
const PARTNER_STREAMING_TICK = 0.25;

/**
 * Layer 3 — orchestrates multiple `Portal`s under a single shared
 * RenderStepped binding. Supports auto-discovery via CollectionService.
 *
 * Authoring contract (auto-discovery mode):
 * - Tag both portal `BasePart`s with the configured tag (default
 *   `"ImmersivePortal"`)
 * - Set a string attribute (default `PortalPair`) to the SAME value on
 *   both halves of a pair
 * - Optionally set an integer attribute (default `PortalFace`) to a
 *   `NormalId` enum value to override the surface face
 *
 * Discovery is live and order-independent, so it works with
 * `Workspace.StreamingEnabled`: a part that arrives before its partner waits;
 * a part tagged outside Workspace, or whose pair attribute arrives later, is
 * picked up when it moves in / the attribute is set; when one half of a pair
 * streams out the portal is torn down and the other half waits again, and the
 * portal re-forms when the missing half streams back in.
 *
 * With the server helper (`publishPortalPartners()`), each part also carries
 * its partner's CFrame, and the group asks the server to stream a missing far
 * half in (`Player:RequestStreamAroundAsync`, retried with backoff while the
 * part waits, refreshed while the player is near a paired portal). See
 * `PortalGroupConfig.partnerStreaming`.
 */
export class PortalGroup {
	private maid = new Maid();
	private portals = new Set<Portal>();
	private config: Required<PortalGroupConfig>;
	private bound = false;
	private humanoid?: Humanoid;
	private world?: Instance;
	private characters = new Set<Model>();
	private autoDiscoveryActive = false;
	/** Tagged parts we watch (AncestryChanged / AttributeChanged / Destroying). */
	private trackedParts = new Map<BasePart, Maid>();
	private pairing = new PairingRegistry<BasePart, Portal>({
		create: (a, b) => this.createDiscoveredPortal(a, b),
		destroy: (portal) => {
			this.portals.delete(portal);
			portal.destroy();
		},
	});
	private readonly bindingId: number;
	private streamScheduler?: StreamRequestScheduler<BasePart>;
	private streamRequests = 0;

	constructor(config: PortalGroupConfig = {}) {
		this.bindingId = ++groupCounter;
		this.config = {
			autoDiscoverTag: config.autoDiscoverTag ?? "ImmersivePortal",
			pairAttribute: config.pairAttribute ?? "PortalPair",
			faceAttribute: config.faceAttribute ?? "PortalFace",
			defaultPortalConfig: config.defaultPortalConfig ?? {},
			partnerStreaming: config.partnerStreaming ?? {},
		};
	}

	/** Manually register a portal. */
	addPortal(portal: Portal): void {
		if (this.portals.has(portal)) return;
		this.portals.add(portal);
		if (this.humanoid) portal.setHumanoid(this.humanoid);
		if (this.world) portal.setWorld(this.world, this.characters);
		// Auto-clone tracked characters into newly-added portals. Without this, a
		// character that registered before the portal was discovered (common when
		// auto-discovery completes after CharacterAdded fires) wouldn't appear in
		// the new portal's viewport.
		for (const character of this.characters) portal.addCharacter(character);
		// Auto-configure skybox per window. Priority:
		//   1. partA/partB has a Sky child (legacy pattern from Shrink/Grow Studio:
		//      window-A renders partB's Sky and vice versa, so each side sees the
		//      sky of the other portal's destination).
		//   2. Otherwise fall back to Lighting:FindFirstChildOfClass("Sky") so the
		//      viewports inherit the game's real sky for free.
		const partASky = portal.getPartA().FindFirstChildOfClass("Sky");
		const partBSky = portal.getPartB().FindFirstChildOfClass("Sky");
		const lightingSky = Lighting.FindFirstChildOfClass("Sky");
		portal.getWindowA().setSkybox(partBSky ?? lightingSky);
		portal.getWindowB().setSkybox(partASky ?? lightingSky);
	}

	removePortal(portal: Portal, destroyPortal = false): void {
		if (!this.portals.delete(portal)) return;
		if (destroyPortal) portal.destroy();
	}

	/** Forwarded to every owned portal. */
	setHumanoid(humanoid: Humanoid | undefined): void {
		this.humanoid = humanoid;
		for (const portal of this.portals) portal.setHumanoid(humanoid);
	}

	/**
	 * Register a character to be cloned into every owned portal's viewport, including
	 * portals that join the group later. The library auto-tracks character lifetime
	 * (drops the registration on Destroying) so consumers don't need to call
	 * `removeCharacter` themselves.
	 */
	addCharacter(character: Model): void {
		if (this.characters.has(character)) return;
		this.characters.add(character);
		for (const portal of this.portals) portal.addCharacter(character);
		this.maid.GiveTask(
			character.Destroying.Connect(() => {
				this.characters.delete(character);
				for (const portal of this.portals) portal.removeCharacter(character);
			}),
		);
	}

	removeCharacter(character: Model): void {
		if (!this.characters.delete(character)) return;
		for (const portal of this.portals) portal.removeCharacter(character);
	}

	/**
	 * Convenience: track every player's character so they all appear in portal
	 * viewports. Wires up Players.PlayerAdded + CharacterAdded with the standard
	 * "wait for body parts + appearance" guard, and also attaches the LOCAL
	 * player's Humanoid for teleport detection.
	 *
	 * Replaces the boilerplate consumers would otherwise write themselves.
	 * Safe to call once at startup; covers already-joined players + future joins.
	 */
	trackAllPlayers(): void {
		const localPlayer = Players.LocalPlayer;
		const bind = (player: Player, character: Model) => {
			character.WaitForChild("Humanoid");
			character.WaitForChild("HumanoidRootPart");
			if (!player.HasAppearanceLoaded()) player.CharacterAppearanceLoaded.Wait();
			if (player === localPlayer) {
				const humanoid = character.WaitForChild("Humanoid") as Humanoid;
				this.setHumanoid(humanoid);
			}
			this.addCharacter(character);
		};
		const track = (player: Player) => {
			this.maid.GiveTask(player.CharacterAdded.Connect((c) => bind(player, c)));
			if (player.Character) task.spawn(bind, player, player.Character);
		};
		this.maid.GiveTask(Players.PlayerAdded.Connect(track));
		for (const player of Players.GetPlayers()) track(player);
	}

	/**
	 * Clone this instance (Model or Folder) into every owned portal's viewports.
	 * You can pass `workspace` itself — Camera, Terrain, and any characters tracked
	 * via `addCharacter` are automatically excluded so they don't clone twice.
	 */
	setWorld(world: Instance): void {
		this.world = world;
		for (const portal of this.portals) portal.setWorld(world, this.characters);
	}

	/**
	 * @deprecated Use `setWorld` instead — same behavior. Kept for back-compat.
	 */
	attachWorld(world: Instance): void {
		this.setWorld(world);
	}

	/**
	 * Begin watching CollectionService for the configured tag. Existing
	 * tagged parts are paired immediately; future additions/removals are
	 * handled live.
	 */
	enableAutoDiscovery(): void {
		if (this.autoDiscoveryActive) return;
		this.autoDiscoveryActive = true;

		const tag = this.config.autoDiscoverTag;
		// Connect before the initial sweep so nothing tagged in between is missed
		// (tracking is idempotent, so a part seen by both is handled once).
		this.maid.GiveTask(
			CollectionService.GetInstanceAddedSignal(tag).Connect((inst) => {
				if (inst.IsA("BasePart")) this.trackPart(inst);
			}),
		);
		this.maid.GiveTask(
			CollectionService.GetInstanceRemovedSignal(tag).Connect((inst) => {
				if (inst.IsA("BasePart")) this.untrackPart(inst);
			}),
		);
		for (const inst of CollectionService.GetTagged(tag)) {
			if (inst.IsA("BasePart")) this.trackPart(inst);
		}
		this.startPartnerStreaming();
	}

	/**
	 * Bind the shared per-frame loop. One BeforeInput restore + one
	 * AfterCamera update, covering all owned portals.
	 */
	bind(): void {
		if (this.bound) return;
		this.bound = true;

		// Track RAW (pre-OffsetCam) state to restore in BeforeInput. The OffsetCam mirror
		// is a per-frame visual layer — if we cached the post-OffsetCam value here, CameraModule
		// would start each frame from a moved camera and the visual would oscillate. The
		// original Lua portal does exactly this split (LastCameraCFrame is assigned BEFORE the
		// OffsetCam if-block, but workspace.CurrentCamera.CFrame is set AFTER).
		let lastRawCFrame: CFrame | undefined;
		let lastRawFocus: CFrame | undefined;
		const beforeName = `PortalGroup${this.bindingId}_BeforeInput`;
		const afterName = `PortalGroup${this.bindingId}_AfterCamera`;

		RunService.BindToRenderStep(beforeName, Enum.RenderPriority.Input.Value - 1, () => {
			const camera = Workspace.CurrentCamera;
			if (!camera || !lastRawCFrame || !lastRawFocus) return;
			camera.CFrame = lastRawCFrame;
			camera.Focus = lastRawFocus;
		});

		RunService.BindToRenderStep(afterName, Enum.RenderPriority.Camera.Value + 1, () => {
			const camera = Workspace.CurrentCamera;
			if (!camera) return;

			let workingCam = camera.CFrame;
			let workingFocus = camera.Focus;
			let rawCam = workingCam;
			let rawFocus = workingFocus;
			for (const portal of this.portals) {
				const result = portal.update(workingCam, workingFocus);
				workingCam = result.cframe;
				workingFocus = result.focus;
				rawCam = result.rawCFrame;
				rawFocus = result.rawFocus;
			}

			camera.CFrame = workingCam;
			camera.Focus = workingFocus;
			lastRawCFrame = rawCam;
			lastRawFocus = rawFocus;
		});

		this.maid.GiveTask(() => {
			RunService.UnbindFromRenderStep(beforeName);
			RunService.UnbindFromRenderStep(afterName);
		});
	}

	unbind(): void {
		if (!this.bound) return;
		this.bound = false;
		RunService.UnbindFromRenderStep(`PortalGroup${this.bindingId}_BeforeInput`);
		RunService.UnbindFromRenderStep(`PortalGroup${this.bindingId}_AfterCamera`);
	}

	getPortals(): ReadonlyArray<Portal> {
		const arr: Portal[] = [];
		for (const portal of this.portals) arr.push(portal);
		return arr;
	}

	getStats(): GroupStats {
		return {
			portals: this.portals.size(),
			bound: this.bound,
			waitingParts: this.pairing.getWaitingCount(),
			partnerStreaming: this.streamScheduler !== undefined,
			partnerStreamRequests: this.streamRequests,
		};
	}

	destroy(): void {
		this.unbind();
		this.autoDiscoveryActive = false;
		for (const [, partMaid] of this.trackedParts) partMaid.DoCleaning();
		this.trackedParts.clear();
		this.streamScheduler?.clear();
		this.streamScheduler = undefined;
		this.pairing.clear();
		for (const portal of this.portals) portal.destroy();
		this.portals.clear();
		this.maid.DoCleaning();
	}

	/**
	 * Start watching a tagged part. Its eligibility is re-evaluated whenever it
	 * moves (AncestryChanged: parented into Workspace late, moved out, streamed
	 * out) or its pair attribute changes (set after the tag, edited at runtime).
	 */
	private trackPart(part: BasePart): void {
		if (this.trackedParts.has(part)) {
			this.evaluatePart(part);
			return;
		}
		// Roblox's Clone() copies CollectionService tags. A clone of a portal part
		// inside a ViewportFrame (e.g. a consumer's own world clone) must never
		// become a portal, or each new portal's world clone would spawn more
		// portals. cloneInto strips tags already; this guards other clones.
		if (part.FindFirstAncestorWhichIsA("ViewportFrame")) return;

		const partMaid = new Maid();
		this.trackedParts.set(part, partMaid);
		partMaid.GiveTask(part.AncestryChanged.Connect(() => this.evaluatePart(part)));
		partMaid.GiveTask(
			part.GetAttributeChangedSignal(this.config.pairAttribute).Connect(() => this.evaluatePart(part)),
		);
		partMaid.GiveTask(
			part.GetAttributeChangedSignal(this.config.faceAttribute).Connect(() => this.pairing.refresh(part)),
		);
		partMaid.GiveTask(part.Destroying.Connect(() => this.untrackPart(part)));
		this.evaluatePart(part);
	}

	private untrackPart(part: BasePart): void {
		const partMaid = this.trackedParts.get(part);
		if (partMaid) {
			this.trackedParts.delete(part);
			partMaid.DoCleaning();
		}
		this.streamScheduler?.forget(part);
		this.pairing.remove(part);
	}

	/** Report the part's current pair key (or ineligibility) to the registry. */
	private evaluatePart(part: BasePart): void {
		if (!this.trackedParts.has(part)) return;
		this.pairing.set(part, this.pairKeyFor(part));
	}

	private pairKeyFor(part: BasePart): string | undefined {
		if (!CollectionService.HasTag(part, this.config.autoDiscoverTag)) return undefined;
		// Only real Workspace parts can be portals. Parts parented elsewhere
		// (ReplicatedStorage, nil after streaming out) are re-checked on
		// AncestryChanged.
		if (!part.IsDescendantOf(Workspace)) return undefined;
		const raw = part.GetAttribute(this.config.pairAttribute);
		if (!typeIs(raw, "string") || raw === "") return undefined;
		return raw;
	}

	/**
	 * Start the partner-streaming loop (client + StreamingEnabled + not turned
	 * off). Every PARTNER_STREAMING_TICK it classifies each tracked part
	 * (waiting for a partner whose position is known / paired and near the
	 * local character / idle) and starts any request the scheduler says is due.
	 * Requests yield, so each runs in its own thread; the scheduler keeps at
	 * most one in flight per part and spaces them out with backoff.
	 */
	private startPartnerStreaming(): void {
		if (this.streamScheduler) return;
		const option = this.config.partnerStreaming;
		if (option === false) return;
		if (!RunService.IsClient() || !Workspace.StreamingEnabled) return;
		const localPlayer = Players.LocalPlayer;
		if (!localPlayer) return;

		const settings: Required<PartnerStreamingConfig> = {
			partnerAttribute: option.partnerAttribute ?? DEFAULT_PARTNER_ATTRIBUTE,
			requestTimeout: option.requestTimeout ?? 10,
			retryMinDelay: option.retryMinDelay ?? 2,
			retryMaxDelay: option.retryMaxDelay ?? 30,
			keepAliveRadius: option.keepAliveRadius ?? 64,
			keepAliveInterval: option.keepAliveInterval ?? 10,
		};
		const scheduler = new StreamRequestScheduler<BasePart>({
			minDelay: settings.retryMinDelay,
			maxDelay: settings.retryMaxDelay,
			keepInterval: settings.keepAliveInterval,
		});
		this.streamScheduler = scheduler;

		const partnerCFrameOf = (part: BasePart): CFrame | undefined => {
			const raw = part.GetAttribute(settings.partnerAttribute);
			return typeIs(raw, "CFrame") ? raw : undefined;
		};

		const request = (part: BasePart) => {
			const partnerCFrame = partnerCFrameOf(part);
			if (!partnerCFrame || this.streamScheduler !== scheduler) {
				scheduler.finish(part, os.clock());
				return;
			}
			this.streamRequests += 1;
			const [ok, err] = pcall(() =>
				localPlayer.RequestStreamAroundAsync(partnerCFrame.Position, settings.requestTimeout),
			);
			if (!ok) warn(`PortalGroup: RequestStreamAroundAsync failed for ${part.GetFullName()}'s partner: ${err}`);
			// A destroyed group (or untracked part) already forgot the entry; finish is then a no-op.
			scheduler.finish(part, os.clock());
		};

		let elapsed = PARTNER_STREAMING_TICK;
		this.maid.GiveTask(
			RunService.Heartbeat.Connect((dt) => {
				elapsed += dt;
				if (elapsed < PARTNER_STREAMING_TICK) return;
				elapsed = 0;
				if (this.streamScheduler !== scheduler) return;

				const now = os.clock();
				const root = localPlayer.Character?.FindFirstChild("HumanoidRootPart");
				const rootPosition = root && root.IsA("BasePart") ? root.Position : undefined;
				for (const [part] of this.trackedParts) {
					const paired = this.pairing.getPair(part) !== undefined;
					let need: StreamNeed = "idle";
					if (partnerCFrameOf(part) !== undefined) {
						if (this.pairing.isWaiting(part)) {
							need = "waiting";
						} else if (
							paired &&
							settings.keepAliveRadius > 0 &&
							rootPosition &&
							part.Position.sub(rootPosition).Magnitude <= settings.keepAliveRadius
						) {
							need = "keep";
						}
					}
					scheduler.update(part, need, paired, now);
				}
				for (const part of scheduler.takeDue(now)) task.spawn(request, part);
			}),
		);
	}

	/** PairingRegistry `create` callback: build + register a Portal for two matched parts. */
	private createDiscoveredPortal(partA: BasePart, partB: BasePart): Portal | undefined {
		// Merge the group's defaultPortalConfig with per-pair overrides. Per-part
		// attribute (PortalFace) wins over defaults for surfaceA/B.
		const config: PortalConfig = {
			...this.config.defaultPortalConfig,
			surfaceA: this.faceFor(partA) ?? this.config.defaultPortalConfig.surfaceA,
			surfaceB: this.faceFor(partB) ?? this.config.defaultPortalConfig.surfaceB,
		};
		// Portal construction can yield (waits for PlayerGui). The registry discards
		// the result if either part left or changed key in the meantime.
		const [ok, result] = pcall(() => new Portal(partA, partB, config));
		if (!ok) {
			warn(`PortalGroup: failed to build portal for ${partA.GetFullName()} <-> ${partB.GetFullName()}: ${result}`);
			return undefined;
		}
		const portal = result as Portal;
		if (!this.autoDiscoveryActive) {
			// Group was destroyed while the constructor yielded.
			portal.destroy();
			return undefined;
		}
		// addPortal clones the world and characters into the new viewports. If that
		// throws, the registry must still get an answer (it would otherwise leave
		// both parts stuck mid-pairing), so fail the pair cleanly instead.
		const [added, addError] = pcall(() => this.addPortal(portal));
		if (!added) {
			warn(`PortalGroup: failed to set up portal for ${partA.GetFullName()} <-> ${partB.GetFullName()}: ${addError}`);
			this.portals.delete(portal);
			portal.destroy();
			return undefined;
		}
		return portal;
	}

	private faceFor(part: BasePart): Enum.NormalId | undefined {
		const raw = part.GetAttribute(this.config.faceAttribute);
		if (typeIs(raw, "number")) {
			return raw === Enum.NormalId.Top.Value
				? Enum.NormalId.Top
				: raw === Enum.NormalId.Bottom.Value
					? Enum.NormalId.Bottom
					: raw === Enum.NormalId.Left.Value
						? Enum.NormalId.Left
						: raw === Enum.NormalId.Right.Value
							? Enum.NormalId.Right
							: raw === Enum.NormalId.Back.Value
								? Enum.NormalId.Back
								: Enum.NormalId.Front;
		}
		return undefined;
	}
}
