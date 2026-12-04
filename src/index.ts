export { Portal } from "./portal/Portal";
export { PortalGroup } from "./portal/PortalGroup";
export {
	DEFAULT_PARTNER_ATTRIBUTE,
	PortalPartnerPublisher,
	publishPortalPartners,
} from "./portal/PortalPartnerPublisher";
export { PortalWindow } from "./window/PortalWindow";

export { applyLightingToFrame, resolveLighting, snapshotLighting } from "./util/lighting";
export {
	mirrorCFrameForCamera,
	mirrorCFrameForTeleport,
	rayPlane,
	segmentCrossesRect,
	segmentCrossesRectBidirectional,
} from "./util/mirror";
export { createSkyboxModel } from "./util/skybox";

export type {
	LightingMode,
	LightingSnapshot,
	PartnerStreamingConfig,
	PortalConfig,
	PortalGroupConfig,
	PortalPartnerPublisherConfig,
	SkyboxConfig,
	WindowConfig,
} from "./types";
