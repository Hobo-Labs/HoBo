import {
	type ProfileImplementation,
	providerEvidenceExpiresAtMs,
	type SelectionCandidate,
} from "@hobo/manifest-profiles";
import { DIGITALOCEAN_HOST_FORMS } from "./host-forms.js";
import { DIGITALOCEAN_PROVIDER_TARGET } from "./options.js";
import { DIGITALOCEAN_DROPLET_PRODUCT_ID } from "./resolvers.js";

type DropletSemantics = Omit<
	SelectionCandidate,
	"definitionId" | "providerId" | "hasRegisteredDriver"
> & {
	readonly schemaVersion: "hobo.resource-definition";
	readonly productId: string;
	readonly displayName: string;
	readonly placementConstraints: readonly [];
	readonly bootstrapStrategyRef: string;
	readonly claimStrategyRef: string;
	readonly compilerRef: string;
	readonly executorRef: string;
	readonly permissionProfileRef: string;
	readonly trustEvidenceRef: string;
	readonly sourceEvidenceRefs: readonly string[];
	readonly remediation: readonly {
		readonly code: string;
		readonly message: string;
	}[];
};

export interface DigitalOceanDropletDefinition {
	readonly id: string;
	readonly providerId: string;
	readonly port: string;
	readonly semantics: DropletSemantics;
}

export interface DigitalOceanDropletDefinitionOverrides {
	readonly conformance?: ProfileImplementation["conformance"];
	readonly evidenceSignatureValid?: boolean;
	readonly secretCustodyAvailable?: boolean;
}

const VM_SOURCES =
	DIGITALOCEAN_HOST_FORMS.find(
		({ productId }) => productId === DIGITALOCEAN_DROPLET_PRODUCT_ID,
	)?.formSources ?? [];

export function createDigitalOceanDropletDefinition(
	overrides: DigitalOceanDropletDefinitionOverrides = {},
): DigitalOceanDropletDefinition {
	const conformance = overrides.conformance ?? "unknown";
	const checkedAt = VM_SOURCES[0]?.checkedAt;
	return {
		id: DIGITALOCEAN_DROPLET_PRODUCT_ID,
		providerId: DIGITALOCEAN_PROVIDER_TARGET,
		port: "compute",
		semantics: {
			schemaVersion: "hobo.resource-definition",
			productId: DIGITALOCEAN_DROPLET_PRODUCT_ID,
			displayName: "DigitalOcean Droplet in the owner's account",
			implementsProfiles: ["service.worker/v1", "web.hosted/v1"].map(
				(profileId) => ({
					profileId,
					versionRange: ">=1",
					realization: "native",
					conformanceRef: `hobo.conformance/${profileId}#digitalocean.droplet`,
					conformance,
				}),
			),
			runtimeModels: ["vm_iaas"],
			structuredCapabilities: {
				bootstrap: "operator-credential",
				anonymousDeployment: false,
				customDomain: false,
			},
			placementConstraints: [],
			producesBindingProfiles: [],
			migrationProfiles: [],
			bootstrapStrategyRef: "bootstrap.digitalocean.operator-credential/v1",
			claimStrategyRef: "claim.none/v1",
			compilerRef: "compile.digitalocean.droplet/v1",
			executorRef: "execute.digitalocean.droplet/v1",
			permissionProfileRef: "permissions.digitalocean.operator-token/v1",
			trustEvidenceRef: "hobo.evidence/provider-digitalocean/droplet",
			sourceEvidenceRefs: VM_SOURCES.map(({ url }) => url),
			remediation: [
				{
					code: "auth.token-required",
					message:
						"This product needs a DigitalOcean API token in the owner's secret store.",
				},
			],
			providerClass: "established",
			...(checkedAt === undefined
				? undefined
				: { evidenceExpiresAtMs: providerEvidenceExpiresAtMs(checkedAt) }),
			evidenceSignatureValid: overrides.evidenceSignatureValid ?? false,
			secretCustodyAvailable: overrides.secretCustodyAvailable ?? false,
			creatorAuthorityAfterClaim: "absent",
			claimAtomicity: "single-resource",
			claimActionCount: 0,
			continuity: {
				endpoint: "not-applicable",
				data: "not-applicable",
				credentials: "not-applicable",
			},
			supportsExport: false,
			supportsRotation: false,
			supportsRevocation: true,
			sponsorExposureMinorUnits: 0,
		},
	};
}

export const DIGITALOCEAN_DROPLET_DEFINITION: DigitalOceanDropletDefinition =
	createDigitalOceanDropletDefinition();
