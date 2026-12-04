# @rbxts/immersive-portals

![Two portals showing perspective-correct views into each other](./portal-img.png)

Perspective-correct portal rendering for [roblox-ts](https://roblox-ts.com). Two paired surfaces become real-looking windows into each other — and walk through them to teleport.

```ts
import { Portal, PortalGroup, PortalWindow } from "@rbxts/immersive-portals";
```

## Install

```bash
npm install @rbxts/immersive-portals
```

## Quick start

In a client controller (Flamework / vanilla LocalScript):

```ts
import { PortalGroup } from "@rbxts/immersive-portals";
import { Workspace } from "@rbxts/services";

const group = new PortalGroup({ autoDiscoverTag: "ImmersivePortal" });
group.enableAutoDiscovery();
group.setWorld(Workspace.WaitForChild("World"));
group.trackAllPlayers();
group.bind();
```

In Studio: drop two `BasePart`s in `Workspace`, tag both with `ImmersivePortal`, set a matching `PortalPair` string attribute on each. Done — they pair up and render.

Everything visual in the portal viewport comes from `Workspace.World` (any name; whatever you pass to `setWorld`). Put your scenery in that folder, and the library clones it into each portal's `ViewportFrame` — keeping it auto-synced as descendants are added and removed.

## How the World folder gets cloned

```mermaid
flowchart LR
    subgraph WS["Workspace (real)"]
        World["World (Folder)"]
        PortalA["PortalA part<br/>tag: ImmersivePortal<br/>PortalPair: door"]
        PortalB["PortalB part<br/>tag: ImmersivePortal<br/>PortalPair: door"]
        World --> Floor[Floor]
        World --> Walls[Walls]
        World --> Props[Props]
    end

    PG["PortalGroup"]
    PG -. "enableAutoDiscovery()" .-> PortalA
    PG -. "enableAutoDiscovery()" .-> PortalB
    PG -. "setWorld(World)" .-> World

    subgraph Viewports["Per-portal ViewportFrames (cloned)"]
        VA[WorldFrame A]
        VB[WorldFrame B]
    end
    World -. "auto-cloned + synced" .-> VA
    World -. "auto-cloned + synced" .-> VB
```

Add anything new to `World` at runtime — it appears in every portal's viewport automatically. Remove it — it disappears. The Camera, Terrain, and any character registered via `addCharacter` / `trackAllPlayers` are excluded automatically so they don't double-render.

## Three layers

The library is composable. Most consumers only need `PortalGroup`. The lower layers are useful on their own — `PortalWindow` is a generic "magic window" (security cameras, fish tanks, magic mirrors).

### `PortalGroup` — many portals, one render loop

Auto-discovers tagged portal parts via CollectionService, shares one `RenderStepped` callback across all of them.

```ts
const group = new PortalGroup({
  autoDiscoverTag: "ImmersivePortal",
  pairAttribute: "PortalPair",
  faceAttribute: "PortalFace", // optional integer NormalId per part
  defaultPortalConfig: { teleportCooldown: 0.2 }, // applied to every discovered pair
});
group.enableAutoDiscovery();
group.setWorld(Workspace.World);
group.trackAllPlayers();
group.bind();
```

### `Portal` — paired teleporter

Two parts → two `PortalWindow`s plus the mirror-camera loop and teleport check.

```ts
const portal = new Portal(partA, partB, {
  surfaceA: Enum.NormalId.Front,
  surfaceB: Enum.NormalId.Front,
  teleportCooldown: 0.1,
});
portal.setWorld(Workspace.PortalScene);
portal.setHumanoid(Players.LocalPlayer.Character!.FindFirstChildOfClass("Humanoid"));
portal.addCharacter(Players.LocalPlayer.Character!);
portal.teleported.Connect((from, to) => print(`${from} → ${to}`));
portal.bind();
```

`bind()` is only for standalone usage. Inside a `PortalGroup`, the group owns the render loop and calls `Portal.update` directly — don't bind individually.

### `PortalWindow` — render primitive

A perspective-correct `ViewportFrame` on a part face. Standalone-useful.

```ts
const window = PortalWindow.fromPart(part, Enum.NormalId.Front, part, {
  canvasSize: new Vector2(1024, 1024),
  lightingMode: "snapshot",
});
window.setSkybox(Lighting.FindFirstChildOfClass("Sky"));
window.cloneInto([Workspace.OtherRoom]);

RunService.RenderStepped.Connect(() => {
  const cam = Workspace.CurrentCamera;
  if (cam) window.render(cam.CFrame);
});
```

## Setup checklist

Two things that will trip you up:

1. **Both portal parts need `tag = "ImmersivePortal"` and a matching `PortalPair` attribute** for auto-discovery. The library waits until both halves are tagged to actually build the portal.
2. **The `SurfaceGui` ends up under `PlayerGui`, not on the part.** `ViewportFrame` content silently fails to render when the SurfaceGui is a direct child of a `BasePart` — only flat Frames render in that case. `PortalWindow.fromPart` handles this for you (`Adornee = part`, parent = `LocalPlayer.PlayerGui`, `ResetOnSpawn = false`).

## Edge cases

### Front face only

The library mounts the visible viewport on each part's Front face by default. Walk-through detection is bidirectional (you can enter from either face), but the back face renders as the bare part. Aim Front toward where players approach. Override per-part via the `PortalFace` integer attribute (a `NormalId` enum value).

### Character cloning timing

`Player.CharacterAdded` fires before body parts and accessories replicate. Calling `addCharacter` immediately clones a Shirt+Humanoid stub. `trackAllPlayers()` does the right thing (waits for `Humanoid`, `HumanoidRootPart`, and `CharacterAppearanceLoaded`). If you wire it manually, do the same.

### Tag stripping on clones

`cloneInto` strips CollectionService tags from every clone it produces. ViewportFrame contents are display-only; leaving tags on them re-fires `GetInstanceAddedSignal` for the auto-discovery layer and cascades into exponential portal creation. If you need tagged clones for some reason, re-tag them inside `cloneFunc`.

### `World` can be a Folder or Model

Pass anything; `cloneInto` recurses its children. Additions and removals anywhere under it (`DescendantAdded`/`DescendantRemoving`) are auto-synced. Property changes on already-cloned instances (a part that moves or recolors) are NOT — call `setWorld` again to re-snapshot.

### Stateful effects are skipped

`Sound`, `ParticleEmitter`, `Beam`, and `Trail` instances on cloned characters/scenery are skipped during clone. Sounds in particular would otherwise freeze in their current `Playing` state (no Humanoid to update them) and produce ghost footstep loops.

### Remote-player teleport smoothing

Local-player teleport is instant (direct `HumanoidRootPart.CFrame` assignment). Other players' characters interpolate over Roblox's ~100ms character network smoothing — no engine API disables this. Listen for `portal.teleported` and broadcast a server-side snap if you need pixel-perfect remote teleports.

### Instance streaming (`Workspace.StreamingEnabled`)

Auto-discovery is order-independent and keeps watching each tagged part, so pairs form whenever both halves are present on the client:

- A part that arrives before its partner waits; the portal is built when the partner streams in.
- When either half streams out, its portal is torn down and the other half waits again; the portal re-forms when the missing half streams back in.
- Parts tagged outside `Workspace`, or whose `PortalPair` attribute is set after the tag, are picked up when they move in / the attribute arrives. Changing `PortalPair` or `PortalFace` at runtime re-pairs.
- `group.getStats().waitingParts` counts tagged parts still missing a partner on this client; `partnerStreamRequests` counts stream requests made for far partners.

#### Far partners: `publishPortalPartners` (server)

A client only receives parts near its player, so if the two halves of a pair are farther apart than the streaming radius, the far half never arrives and the portal never forms. One call in a server script fixes that, with no Model wrapping:

```ts
// ServerScriptService (server script)
import { publishPortalPartners } from "@rbxts/immersive-portals";

publishPortalPartners(); // same defaults as PortalGroup: tag "ImmersivePortal", attribute "PortalPair"
```

The server pairs tagged parts with the same rules as the client and writes each part's partner CFrame into a `PortalPartnerCFrame` attribute on the part (kept current as parts move, are added, removed or re-keyed; cleared when unpaired). Attributes replicate with the part, so a client that has only one half knows where the other is. `PortalGroup` then calls `Players.LocalPlayer:RequestStreamAroundAsync(partnerPosition)` for it: once when the part starts waiting, then with backoff (2 s doubling to 30 s) while it still waits. While the local character is within 64 studs of a paired portal it re-requests the partner area every 10 s, so the far half is refreshed instead of streaming out under the player. Nothing to change on the client; it is on by default whenever `Workspace.StreamingEnabled` is on. Tune or turn it off with:

```ts
new PortalGroup({
  partnerStreaming: { keepAliveRadius: 96, keepAliveInterval: 8, requestTimeout: 10 }, // or `false`
});
```

Server options (`publishPortalPartners({ ... })`): `tag`, `pairAttribute`, `partnerAttribute`, `updateInterval` (0.5 s), `positionTolerance`, `angleTolerance`, and `focusRadius`. `publishPortalPartners` returns a function that stops it and clears the attributes (or use `new PortalPartnerPublisher(config)` / `.destroy()`).

**What this guarantees, and what it doesn't.** `RequestStreamAroundAsync` streams an area in once; it does not pin it. Under the default `StreamOutBehavior` content beyond the radius is only removed under memory pressure, so a requested far half usually stays; with `Opportunistic` stream-out it can leave again, at which point the portal is torn down, the near half waits, and the request fires again (with backoff, so a partner that keeps leaving costs one request per 30 s at most, not one per frame). The keep-alive narrows that window but cannot close it. To truly pin the far half while a player stands near a portal, set `focusRadius` on the server:

```ts
publishPortalPartners({ focusRadius: 64 }); // studs from the near half
```

The server then adds the far half as a replication focus for that player (`Player:AddReplicationFocus`), so the area around it streams like the area around the character, until they move past 1.25x the radius. This costs streaming bandwidth and client memory per player near a portal. Without the server helper (or without `StreamingEnabled`), the client feature does nothing.

Two further limits: the viewport only shows the parts of `World` the client has, so scenery around the far half appears as it streams in; and with more than two parts sharing one `PortalPair` key the server's pairing order can differ from a client's, so keep pair keys unique.

**Alternative, no server code:** put each portal part (with the scenery visible through it) in a `Model` with `ModelStreamingMode = Persistent` (or `PersistentPerPlayer`), set on the server/in Studio. `Atomic` keeps a model whole but still lets it stream out. Streamed-in `World` content is added to the viewports as it arrives.

## Lighting

ViewportFrames don't render `Atmosphere`, `Clouds`, or `Sky` natively. The library provides a manual skybox proxy and exposes `lightingMode`:

| Mode | When to use |
|---|---|
| `"snapshot"` (default) | Sample `Lighting.OutdoorAmbient`, `Lighting.ColorShift_Top`, and `Lighting:GetSunDirection()` once at construction. Best out-of-the-box match to the surrounding world. |
| `"manual"` | You set `ambient` + `lightColor` + `sunDirection` yourself. Most predictable. |
| `"live"` | Re-sample each frame. Use for day-night cycles. Slight cost per window. |

## Limitations

### No post-processing in viewports

**Expect the portal view to look flatter than the main render.** ViewportFrame does not run any post-processing — no bloom, sun rays, depth of field, color correction, atmosphere scattering, or tonemapping — even when those effects are present in the parent place's `Lighting`. The library samples the three lighting inputs a ViewportFrame *does* support (`Ambient`, `LightColor`, `LightDirection`) and that's the ceiling Roblox gives us. A portal in a place with heavy atmosphere/bloom will read noticeably darker and less saturated than the world around it; no engine-supported workaround exists. Pre-multiplying `LightColor` to compensate just blows out highlights without restoring the missing effects, so the library intentionally doesn't do that — set expectations rather than fight the renderer.

### No nested-portal recursion

The Portal-game effect of one portal looking through itself into an infinite tunnel is **not possible** in Roblox. `ViewportFrame` doesn't render nested GUIs — if a partner portal part is visible in the cloned world, you see its bare geometry, not its viewport graphic. Roblox exposes no offscreen-render-to-texture or feedback-pass primitive, so true recursion can't be faked. Treat partner portals in view as flat surfaces.

## API surface

**Classes:** `PortalWindow`, `Portal`, `PortalGroup`, `PortalPartnerPublisher` (server)

**Server:** `publishPortalPartners(config?)` returns a stop function

**Pure functions:**
- `createSkyboxModel(sky | config)` — `Sky` or `SkyboxConfig` → 6-part skybox `Model`
- `mirrorCFrameForCamera(cf, planeA, planeB)`, `mirrorCFrameForTeleport(cf, planeA, planeB)`
- `rayPlane(origin, direction, planePoint, planeNormal)`
- `segmentCrossesRect(from, to, planeCFrame, planeSize)` (one-way; used for camera-through-portal)
- `segmentCrossesRectBidirectional(from, to, planeCFrame, planeSize)` (used for teleport)
- `snapshotLighting()`, `resolveLighting(config)`, `applyLightingToFrame(frame, snapshot)`

**Types:** `WindowConfig`, `PortalConfig`, `PortalGroupConfig`, `PartnerStreamingConfig`, `PortalPartnerPublisherConfig`, `SkyboxConfig`, `LightingMode`, `LightingSnapshot`

## License

MIT
