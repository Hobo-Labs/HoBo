import type {
	CloudProvider as CoreCloudProvider,
	ResourcePlan,
} from "@hobo/core";
import type { DriverProgram } from "./driver-program.js";

export type {
	Capability,
	CapabilityManifest,
	CapabilityPortKind,
	CostSignal,
	Match,
	Outputs,
	PortRequest,
	ProviderClient,
	ResourcePlan,
} from "@hobo/core";

/**
 * Driver-program variant of core's CloudProvider port: identical contract
 * except `realize()` emits a deploy-driver program (ADR-0127 — the closed
 * PaaS exposes a deploy surface, not infrastructure state) instead of core's
 * `RealizedResources` IaC program.
 */
export interface CloudProvider extends Omit<CoreCloudProvider, "realize"> {
	realize(plan: ResourcePlan): { driver: DriverProgram };
}
