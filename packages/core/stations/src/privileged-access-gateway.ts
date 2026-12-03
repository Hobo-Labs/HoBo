export {
	type AuditSink,
	type CreatePrivilegedAccessGatewayOptions,
	createBoundaryPamGateway,
	createJumpServerPamGateway,
	createNativePamGateway,
	createPamAuditSink,
	createPrivilegedAccessGateway,
	createTeleportPamGateway,
	PAM_GATEWAY_SCHEMA,
	PAM_RAIL_CAPABILITY,
	type PamAuditEvent,
	type PamKind,
	type PrivilegedAccessGateway,
	type PrivilegedAccessGatewayHandle,
	railEnablesPam,
	type SessionHandle,
	type SessionRequest,
	type SessionTarget,
	type StationContext,
} from "@hobo/fleet-connectivity";

/** @deprecated use PamKind from connectivity */
export type PamIsolationClass =
	import("@hobo/fleet-connectivity").IsolationClass;
