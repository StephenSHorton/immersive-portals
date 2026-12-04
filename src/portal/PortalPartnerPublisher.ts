import Maid from "@rbxts/maid";
import { CollectionService, Players, RunService, Workspace } from "@rbxts/services";

import type { PortalPartnerPublisherConfig } from "../types";
import { PartnerPublication, planFocusChanges } from "./partners";

/** Default attribute carrying a part's partner CFrame. Shared with `PortalGroup`. */
export const DEFAULT_PARTNER_ATTRIBUTE = "PortalPartnerCFrame";

/**
 * Server-side helper for `Workspace.StreamingEnabled`. Watches the same tagged
 * portal parts as `PortalGroup` auto-discovery (same tag, same pair attribute,
 * Workspace descendants only), pairs them with the same rules, and writes each
 * part's partner CFrame into an attribute on the part (default
 * `PortalPartnerCFrame`). Attributes replicate with the part, so a client that
 * only has one half of a pair still knows where the other half is, and
 * `PortalGroup` asks the server to stream that area in.
 *
 * Kept current while parts move (polled every `updateInterval`, re-written
 * only past `positionTolerance` / `angleTolerance`), are added, removed or
 * re-keyed; cleared when a part loses its partner.
 *
 * Optional `focusRadius` pins the far half for players standing near a portal
 * with `Player:AddReplicationFocus`, so it cannot stream out while they are
 * there (see README "Instance streaming").
 */
export class PortalPartnerPublisher {
	private maid = new Maid();
	private trackedParts = new Map<BasePart, Maid>();
	private publication: PartnerPublication<BasePart, CFrame>;
	private foci = new Map<Player, Set<BasePart>>();
	private config: Required<PortalPartnerPublisherConfig>;
	private destroyed = false;

	constructor(config: PortalPartnerPublisherConfig = {}) {
		this.config = {
			tag: config.tag ?? "ImmersivePortal",
			pairAttribute: config.pairAttribute ?? "PortalPair",
			partnerAttribute: config.partnerAttribute ?? DEFAULT_PARTNER_ATTRIBUTE,
			updateInterval: config.updateInterval ?? 0.5,
			positionTolerance: config.positionTolerance ?? 0.05,
			angleTolerance: config.angleTolerance ?? 0.01,
			focusRadius: config.focusRadius ?? 0,
		};
		const partnerAttribute = this.config.partnerAttribute;
		const positionTolerance = this.config.positionTolerance;
		const angleTolerance = this.config.angleTolerance;
		this.publication = new PartnerPublication<BasePart, CFrame>({
			read: (part) => part.CFrame,
			write: (part, value) => {
				// The part may be mid-destroy; a failed write must not break pairing.
				pcall(() => part.SetAttribute(partnerAttribute, value));
			},
			same: (a, b) => {
				if (a === b) return true;
				if (a.Position.sub(b.Position).Magnitude > positionTolerance) return false;
				// Rotation angle from the relative rotation's trace, clamped so float
				// noise around identity cannot produce NaN (which would compare as
				// "moved" and rewrite the attribute every tick for a static part).
				const [, , , r00, , , , r11, , , , r22] = a.ToObjectSpace(b).GetComponents();
				const angle = math.acos(math.clamp((r00 + r11 + r22 - 1) / 2, -1, 1));
				return angle <= angleTolerance;
			},
		});

		const tag = this.config.tag;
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

		let elapsed = 0;
		this.maid.GiveTask(
			RunService.Heartbeat.Connect((dt) => {
				elapsed += dt;
				if (elapsed < this.config.updateInterval) return;
				elapsed = 0;
				this.publication.refresh();
				if (this.config.focusRadius > 0) this.updateFoci();
			}),
		);
		this.maid.GiveTask(
			Players.PlayerRemoving.Connect((player) => {
				this.foci.delete(player);
			}),
		);
	}

	/** Stop watching, clear every published attribute and drop every replication focus it added. */
	destroy(): void {
		if (this.destroyed) return;
		this.destroyed = true;
		this.maid.DoCleaning();
		for (const [, partMaid] of this.trackedParts) partMaid.DoCleaning();
		this.trackedParts.clear();
		this.publication.clear();
		this.releaseAllFoci();
	}

	/** Drop every replication focus this publisher added. */
	private releaseAllFoci(): void {
		for (const [player, parts] of this.foci) {
			for (const part of parts) pcall(() => player.RemoveReplicationFocus(part));
		}
		this.foci.clear();
	}

	private trackPart(part: BasePart): void {
		if (this.destroyed) return;
		if (this.trackedParts.has(part)) {
			this.evaluatePart(part);
			return;
		}
		const partMaid = new Maid();
		this.trackedParts.set(part, partMaid);
		partMaid.GiveTask(part.AncestryChanged.Connect(() => this.evaluatePart(part)));
		partMaid.GiveTask(
			part.GetAttributeChangedSignal(this.config.pairAttribute).Connect(() => this.evaluatePart(part)),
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
		this.publication.remove(part);
		for (const [player, parts] of this.foci) {
			if (parts.delete(part)) pcall(() => player.RemoveReplicationFocus(part));
		}
	}

	private evaluatePart(part: BasePart): void {
		if (!this.trackedParts.has(part)) return;
		this.publication.set(part, this.pairKeyFor(part));
	}

	private pairKeyFor(part: BasePart): string | undefined {
		if (!CollectionService.HasTag(part, this.config.tag)) return undefined;
		if (!part.IsDescendantOf(Workspace)) return undefined;
		const raw = part.GetAttribute(this.config.pairAttribute);
		if (!typeIs(raw, "string") || raw === "") return undefined;
		return raw;
	}

	/**
	 * For each player, focus the far half of every pair whose near half is within
	 * `focusRadius` of their character (released past 1.25x, so standing on the
	 * edge does not flip it every tick).
	 */
	private updateFoci(): void {
		const radius = this.config.focusRadius;
		for (const player of Players.GetPlayers()) {
			const root = player.Character?.FindFirstChild("HumanoidRootPart");
			const candidates = new Map<BasePart, number>();
			if (root && root.IsA("BasePart")) {
				for (const [near, far] of this.publication.getPartners()) {
					const distance = near.Position.sub(root.Position).Magnitude;
					const existing = candidates.get(far);
					if (existing === undefined || distance < existing) candidates.set(far, distance);
				}
			}
			let current = this.foci.get(player);
			if (!current) {
				current = new Set();
				this.foci.set(player, current);
			}
			const { add, remove } = planFocusChanges(current, candidates, radius, radius * 1.25);
			for (const part of remove) {
				current.delete(part);
				pcall(() => player.RemoveReplicationFocus(part));
			}
			for (const part of add) {
				const [ok, err] = pcall(() => player.AddReplicationFocus(part));
				if (ok) {
					current.add(part);
				} else {
					// Unavailable (e.g. older engine or StreamingEnabled off): turn the
					// feature off rather than retry and warn every tick.
					warn(`PortalPartnerPublisher: AddReplicationFocus failed, focusRadius disabled: ${err}`);
					this.config.focusRadius = 0;
					this.releaseAllFoci();
					return;
				}
			}
		}
	}
}

/**
 * One-call server setup: start publishing partner CFrames for tagged portal
 * parts. Returns a function that stops it and clears the attributes.
 *
 * ```ts
 * // ServerScriptService
 * publishPortalPartners();
 * ```
 */
export function publishPortalPartners(config?: PortalPartnerPublisherConfig): () => void {
	const publisher = new PortalPartnerPublisher(config);
	return () => publisher.destroy();
}
