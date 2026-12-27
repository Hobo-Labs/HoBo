import type { Organizations } from "@hobo/control-plane/organizations";
import type { ConsolePage } from "../console.js";
import type { ConsoleSession } from "../console-session.js";
import { memberPages } from "./members.js";
import { ownOrganizationPages } from "./organizations.js";

export { type AdminPagesOptions, adminPages } from "./admin.js";
export { auditPages, type ConsoleAudit } from "./audit.js";
export { type CapabilityDesk, capabilityPages } from "./capabilities.js";
export { catalogPages } from "./catalogs.js";
export {
	type DeploymentPagesOptions,
	deploymentPages,
} from "./deployments.js";
export { marketplacePages } from "./marketplace.js";
export { type ProjectPageSources, projectPages } from "./projects.js";

export const organizationPages = (
	open: (session: ConsoleSession) => Organizations,
): readonly ConsolePage[] => [
	...ownOrganizationPages(open),
	...memberPages(open),
];
