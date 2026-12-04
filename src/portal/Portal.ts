import Maid from "@rbxts/maid";
import Signal from "@rbxts/signal";
import { Players, RunService, Workspace } from "@rbxts/services";

import type { PortalConfig } from "../types";
import {
	mirrorCFrameForCamera,
	mirrorCFrameForTeleport,
	segmentCrossesRect,
	segmentCrossesRectBidirectional,
	Y_SPIN,
} from "../util/mirror";
import { PortalWindow } from "../window/PortalWindow";

/**
 * Resolve the parent for a portal's SurfaceGui. Roblox renders ViewportFrame
 * children only when the SurfaceGui is parented under a PlayerGui — parenting
 * the SurfaceGui directly to the BasePart causes plain Frames to render but
 * leaves ViewportFrame content invisible. So default to LocalPlayer.PlayerGui.
 */
function defaultGuiParent(): Instance {
	const player = Players.LocalPlayer;
	assert(player, "Portal: no LocalPlayer — this library is client-only. Run portals from a client controller / LocalScript.");
	return player.WaitForChild("PlayerGui");
}

let portalCounter = 0;

interface CharacterEntry {
	a: Map<Instance, Instance>;
	b: Map<Instance, Instance>;
}

type PortalSide = "A" | "B";

interface UpdateResult {
	/**
	 * Visual camera CFrame — the OffsetCam-adjusted value to display this frame.
	 * Apply this to `workspace.CurrentCamera.CFrame`.
	 */
	cframe: CFrame;
	/** Visual focus to display this frame. */
	focus: CFrame;
	/**
	 * Raw camera CFrame BEFORE the camera-through-portal OffsetCam mirror was applied.
	 * Use this as the next-frame BeforeInput restoration target so CameraModule's
	 * internal state stays consistent across frames (the visual offset is re-applied
	 * each frame in AfterCamera). If you display this instead of `cframe`, you skip
	 * the camera-through-portal effect entirely.
	 */
	rawCFrame: CFrame;
	/** Raw focus matching `rawCFrame`. */
	rawFocus: CFrame;
}

/**
 * Layer 2 — paired portal teleporter. Owns two `PortalWindow`s mounted to
 * `partA` and `partB`. Each frame, the viewer's camera CFrame is mirrored
 * through each portal plane and the partner window is rendered from that
 * mirrored POV. If a humanoid is attached via `setHumanoid()`, crossing the
 * portal plane teleports the character (and the camera) through.
 *
 * Use `bind()` for standalone single-portal usage. For multiple portals
 * sharing one render loop, let `PortalGroup` call `update()` directly.
 */
export class Portal {
	readonly entered: Signal<(side: PortalSide) => void> = new Signal();
	readonly exited: Signal<(side: PortalSide) => void> = new Signal();
	readonly teleported: Signal<(fromSide: PortalSide, toSide: PortalSide) => void> = new Signal();

	private maid = new Maid();
	private partA: BasePart;
	private partB: BasePart;
	private windowA: PortalWindow;
	private windowB: PortalWindow;
	private config: Required<Pick<PortalConfig, "yawFlip" | "teleportCooldown">>;

	private humanoid?: Humanoid;
	private hrp?: BasePart;
	private lastHrpPosition?: Vector3;
	private teleportTick = 0;
	private inside: Map<PortalSide, boolean> = new Map();

	private world?: Instance;
	private worldLookupA?: Map<Instance, Instance>;
	private worldLookupB?: Map<Instance, Instance>;
	private worldMaid?: Maid;
	private characterLookups = new Map<Model, CharacterEntry>();

	private lastCameraCFrame: CFrame;
	private lastCameraFocus: CFrame;
	private bound = false;
	private readonly bindingId: number;

	constructor(partA: BasePart, partB: BasePart, config: PortalConfig = {}) {
		this.bindingId = ++portalCounter;
		this.partA = partA;
		this.partB = partB;

		const camera = Workspace.CurrentCamera;
		this.lastCameraCFrame = camera ? camera.CFrame : new CFrame();
		this.lastCameraFocus = camera ? camera.Focus : new CFrame();

		this.config = {
			yawFlip: config.yawFlip ?? math.pi,
			teleportCooldown: config.teleportCooldown ?? 0.1,
		};

		const guiContainer = defaultGuiParent();
		this.windowA = PortalWindow.fromPart(
			partA,
			config.surfaceA ?? Enum.NormalId.Front,
			guiContainer,
			config.windowA ?? {},
		);
		this.windowB = PortalWindow.fromPart(
			partB,
			config.surfaceB ?? Enum.NormalId.Front,
			guiContainer,
			config.windowB ?? {},
		);

		this.maid.GiveTask(() => this.windowA.destroy());
		this.maid.GiveTask(() => this.windowB.destroy());
		this.maid.GiveTask(this.entered);
		this.maid.GiveTask(this.exited);
		this.maid.GiveTask(this.teleported);
	}

	getWindowA(): PortalWindow {
		return this.windowA;
	}

	getWindowB(): PortalWindow {
		return this.windowB;
	}

	getPartA(): BasePart {
		return this.partA;
	}

	getPartB(): BasePart {
		return this.partB;
	}

	/**
	 * Attach a humanoid for teleportation. Pass `undefined` to disable
	 * teleportation (rendering still works).
	 */
	setHumanoid(humanoid: Humanoid | undefined): void {
		this.humanoid = humanoid;
		this.hrp = humanoid?.RootPart;
		this.lastHrpPosition = this.hrp?.Position;
	}

	/**
	 * Clone a world model into both viewports. The partner portal part
	 * is excluded from each viewport's clone (so window A doesn't render
	 * its partner sitting in front of it, and vice versa). It's safe to
	 * pass a world model that contains the portal parts themselves —
	 * cloneInto skips ViewportFrames automatically so the windows don't
	 * recurse into themselves.
	 *
	 * Pass `extraExclude` to skip additional instances (e.g. characters that are
	 * cloned separately via `addCharacter`, so they don't appear twice).
	 *
	 * Call once. Subsequent calls replace the world.
	 *
	 * The clone is kept in sync with the world's descendants: anything added
	 * anywhere under `world` later (including parts that stream in under
	 * `Workspace.StreamingEnabled`) appears in the viewports, and anything removed
	 * (or streamed out) disappears. Property changes on already-cloned instances
	 * (moving parts, recolors) are NOT tracked — call `setWorld` again for those.
	 */
	setWorld(world: Instance, extraExclude?: ReadonlySet<Instance>): void {
		this.clearWorld();
		this.world = world;
		const excludeFromA = new Set<Instance>([this.partB]);
		const excludeFromB = new Set<Instance>([this.partA]);
		if (extraExclude) {
			for (const inst of extraExclude) {
				excludeFromA.add(inst);
				excludeFromB.add(inst);
			}
		}
		this.worldLookupA = this.windowA.cloneInto([world], undefined, undefined, undefined, excludeFromA);
		this.worldLookupB = this.windowB.cloneInto([world], undefined, undefined, undefined, excludeFromB);

		const worldMaid = new Maid();
		this.worldMaid = worldMaid;
		worldMaid.GiveTask(
			world.DescendantAdded.Connect((inst) => this.onWorldDescendantAdded(inst, excludeFromA, excludeFromB)),
		);
		worldMaid.GiveTask(world.DescendantRemoving.Connect((inst) => this.onWorldDescendantRemoving(inst)));
	}

	private onWorldDescendantAdded(
		inst: Instance,
		excludeFromA: ReadonlySet<Instance>,
		excludeFromB: ReadonlySet<Instance>,
	): void {
		const parent = inst.Parent;
		if (!parent) return;
		// Cloning a subtree clones its descendants too, so the DescendantAdded events
		// that follow for those descendants find them already in the lookup. A parent
		// with no clone was skipped or excluded, so its new children are skipped too.
		const lookupA = this.worldLookupA;
		const parentA = lookupA?.get(parent);
		if (lookupA && parentA && !lookupA.has(inst)) {
			this.windowA.cloneInto([inst], undefined, parentA, lookupA, excludeFromA);
		}
		const lookupB = this.worldLookupB;
		const parentB = lookupB?.get(parent);
		if (lookupB && parentB && !lookupB.has(inst)) {
			this.windowB.cloneInto([inst], undefined, parentB, lookupB, excludeFromB);
		}
	}

	private onWorldDescendantRemoving(inst: Instance): void {
		for (const lookup of [this.worldLookupA, this.worldLookupB]) {
			if (!lookup) continue;
			const clone = lookup.get(inst);
			if (!clone) continue;
			clone.Destroy();
			lookup.delete(inst);
			for (const descendant of inst.GetDescendants()) lookup.delete(descendant);
		}
	}

	/** Clone a character into both viewports and sync each frame. */
	addCharacter(character: Model): void {
		this.removeCharacter(character);
		const humanoid = character.FindFirstChildOfClass("Humanoid");
		const previousDistance = humanoid?.DisplayDistanceType;
		if (humanoid) humanoid.DisplayDistanceType = Enum.HumanoidDisplayDistanceType.None;

		const wasArchivable = character.Archivable;
		character.Archivable = true;
		const entry: CharacterEntry = {
			a: this.windowA.cloneInto([character]),
			b: this.windowB.cloneInto([character]),
		};
		character.Archivable = wasArchivable;
		if (humanoid && previousDistance !== undefined) humanoid.DisplayDistanceType = previousDistance;

		this.characterLookups.set(character, entry);
	}

	removeCharacter(character: Model): void {
		const entry = this.characterLookups.get(character);
		if (!entry) return;
		entry.a.get(character)?.Destroy();
		entry.b.get(character)?.Destroy();
		this.characterLookups.delete(character);
	}

	/**
	 * Bind this portal's render+teleport loop to RenderStepped. Use for
	 * standalone single-portal usage. For multi-portal scenes, prefer
	 * `PortalGroup` which shares one binding across all portals.
	 */
	bind(): void {
		if (this.bound) return;
		this.bound = true;

		const beforeName = `Portal${this.bindingId}_BeforeInput`;
		const afterName = `Portal${this.bindingId}_AfterCamera`;

		RunService.BindToRenderStep(beforeName, Enum.RenderPriority.Input.Value - 1, () => {
			const camera = Workspace.CurrentCamera;
			if (!camera) return;
			camera.CFrame = this.lastCameraCFrame;
			camera.Focus = this.lastCameraFocus;
		});

		RunService.BindToRenderStep(afterName, Enum.RenderPriority.Camera.Value + 1, () => {
			const camera = Workspace.CurrentCamera;
			if (!camera) return;
			const result = this.update(camera.CFrame, camera.Focus);
			camera.CFrame = result.cframe;
			camera.Focus = result.focus;
		});

		this.maid.GiveTask(() => {
			RunService.UnbindFromRenderStep(beforeName);
			RunService.UnbindFromRenderStep(afterName);
		});
	}

	unbind(): void {
		if (!this.bound) return;
		this.bound = false;
		RunService.UnbindFromRenderStep(`Portal${this.bindingId}_BeforeInput`);
		RunService.UnbindFromRenderStep(`Portal${this.bindingId}_AfterCamera`);
	}

	/**
	 * Run one frame of the portal loop given the viewer's camera CFrame
	 * and focus. Returns the (possibly mirrored) camera CFrame/focus that
	 * the caller should write back to Workspace.CurrentCamera.
	 *
	 * Side effects: may teleport the bound humanoid, syncs cloned
	 * characters, renders both windows.
	 */
	update(camCFrame: CFrame, focusCFrame: CFrame): UpdateResult {
		const surfaceA = this.windowA.getSurfaceCFrame();
		const sizeA = this.windowA.getSurfaceSize();
		const surfaceB = this.windowB.getSurfaceCFrame();
		const sizeB = this.windowB.getSurfaceSize();

		let workingCam = camCFrame;
		let workingFocus = focusCFrame;

		if (this.hrp && this.humanoid && this.lastHrpPosition) {
			const now = os.clock();
			if (now - this.teleportTick > this.config.teleportCooldown) {
				if (segmentCrossesRectBidirectional(this.lastHrpPosition, this.hrp.Position, surfaceA, sizeA)) {
					[workingCam, workingFocus] = this.performTeleport(workingCam, workingFocus, surfaceA, surfaceB);
					this.teleportTick = now;
					this.teleported.Fire("A", "B");
				} else if (segmentCrossesRectBidirectional(this.lastHrpPosition, this.hrp.Position, surfaceB, sizeB)) {
					[workingCam, workingFocus] = this.performTeleport(workingCam, workingFocus, surfaceB, surfaceA);
					this.teleportTick = now;
					this.teleported.Fire("B", "A");
				}
			}
			this.lastHrpPosition = this.hrp.Position;
		}

		// Snapshot the RAW (pre-OffsetCam) cam/focus. This is what next frame's BeforeInput
		// restores so CameraModule keeps a consistent view of the world: the OffsetCam mirror
		// is purely visual and gets re-derived every frame. Matches the original Lua which
		// stores LastCameraCFrame BEFORE the OffsetCam if/elseif.
		const rawCam = workingCam;
		const rawFocus = workingFocus;
		this.lastCameraCFrame = rawCam;
		this.lastCameraFocus = rawFocus;

		// Camera-through-portal: when the line from focus (character) to camera crosses
		// a portal plane, the camera is "behind" that portal looking at the focus on the
		// other side. Mirror the camera through to the partner so the rendered viewport
		// aligns and the player keeps seeing their character. Mutually exclusive — if/elseif
		// matches the original; using two independent `if`s would let A's mirror feed into
		// B's check and cancel itself out.
		let insideA = false;
		let insideB = false;
		if (segmentCrossesRect(workingFocus.Position, workingCam.Position, surfaceA, sizeA)) {
			workingCam = mirrorCFrameForCamera(workingCam, surfaceA, surfaceB);
			workingFocus = mirrorCFrameForCamera(workingFocus, surfaceA, surfaceB);
			insideA = true;
		} else if (segmentCrossesRect(workingFocus.Position, workingCam.Position, surfaceB, sizeB)) {
			workingCam = mirrorCFrameForCamera(workingCam, surfaceB, surfaceA);
			workingFocus = mirrorCFrameForCamera(workingFocus, surfaceB, surfaceA);
			insideB = true;
		}
		this.markInside("A", insideA);
		this.markInside("B", insideB);

		this.syncCharacters();

		// Surface passed to render() must match the frame the mirrored camera lives in. Since
		// mirrorCFrameForCamera applies Y_SPIN (planeB * Y_SPIN * local_), the surface we treat as
		// the "window" is the partner's surface also Y-spun. Matches original Lua exactly.
		const camThroughA = mirrorCFrameForCamera(workingCam, surfaceA, surfaceB);
		this.windowA.render(camThroughA, surfaceB.mul(Y_SPIN), sizeB);

		const camThroughB = mirrorCFrameForCamera(workingCam, surfaceB, surfaceA);
		this.windowB.render(camThroughB, surfaceA.mul(Y_SPIN), sizeA);

		return { cframe: workingCam, focus: workingFocus, rawCFrame: rawCam, rawFocus };
	}

	destroy(): void {
		this.unbind();
		this.clearWorld();
		for (const [character] of this.characterLookups) this.removeCharacter(character);
		this.maid.DoCleaning();
	}

	private clearWorld(): void {
		this.worldMaid?.DoCleaning();
		this.worldMaid = undefined;
		if (this.worldLookupA) {
			this.worldLookupA.get(this.world!)?.Destroy();
			this.worldLookupA.clear();
		}
		if (this.worldLookupB) {
			this.worldLookupB.get(this.world!)?.Destroy();
			this.worldLookupB.clear();
		}
		this.worldLookupA = undefined;
		this.worldLookupB = undefined;
		this.world = undefined;
	}

	private performTeleport(
		camCF: CFrame,
		focusCF: CFrame,
		from: CFrame,
		to: CFrame,
	): [CFrame, CFrame] {
		const hrp = this.hrp;
		const humanoid = this.humanoid;
		if (!hrp || !humanoid) return [camCF, focusCF];

		const hrpCF = hrp.CFrame;
		const localVel = hrpCF.VectorToObjectSpace(hrp.AssemblyLinearVelocity);
		const localMoveDir = hrpCF.VectorToObjectSpace(humanoid.MoveDirection);

		const newHRP = mirrorCFrameForTeleport(hrpCF, from, to);
		hrp.CFrame = newHRP;
		hrp.AssemblyLinearVelocity = newHRP.VectorToWorldSpace(localVel);
		humanoid.Move(newHRP.VectorToWorldSpace(localMoveDir));
		this.lastHrpPosition = hrp.Position;

		// Mirror cam+focus through the portal too. This isn't to "move the camera with the
		// character" — it's so that the post-teleport segmentCrossesRect check below sees
		// the mirrored cam crossing the partner portal's plane and mirrors it BACK,
		// netting out to the camera staying in world space. Without this round-trip,
		// CameraModule's character-follow kicks in next frame and yanks the camera over.
		const newCam = mirrorCFrameForCamera(camCF, from, to);
		const newFocus = mirrorCFrameForCamera(focusCF, from, to);
		return [newCam, newFocus];
	}

	private markInside(side: PortalSide, isInside: boolean): void {
		const previously = this.inside.get(side) ?? false;
		if (previously === isInside) return;
		this.inside.set(side, isInside);
		if (isInside) this.entered.Fire(side);
		else this.exited.Fire(side);
	}

	private syncCharacters(): void {
		for (const [, entry] of this.characterLookups) {
			this.syncLookup(entry.a);
			this.syncLookup(entry.b);
		}
	}

	private syncLookup(lookup: Map<Instance, Instance>): void {
		for (const [real, fake] of lookup) {
			if (real.IsA("BasePart") && fake.IsA("BasePart")) {
				fake.CFrame = real.CFrame;
				fake.LocalTransparencyModifier = real.LocalTransparencyModifier;
			}
		}
	}
}
