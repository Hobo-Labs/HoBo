import { createHash } from "node:crypto";
import { Catalog } from "@hobo/cloud-defaults/digitalocean";
import type { SolutionRecipeInput } from "@hobo/manifest-recipes";
import { registerProviderYard } from "@hobo/yards";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { publishedRevision, serverSetup } from "./server-setup.ts";

const HOUR = 3_600_000;
const TERM_HOURS = 24;
const yard = registerProviderYard(
	Catalog({ name: "server", regions: ["nyc3"] }),
	{
		mappings: {
			service: {
				productDefinitionId: "digitalocean.droplet/v1",
				build: () => Effect.die("Accept the server offer, then run `hobo up`."),
			},
		},
		providers: () => Layer.empty,
	},
);
const revision = publishedRevision();

export const serverSetups =
	revision === undefined ? [] : [serverSetup(revision)];

export const serverRecipe = (setup: string) =>
	({
		schemaVersion: "hobo.solution-recipe/v1",
		id: "recipe.nod.dedicated-server/v1",
		displayName: "Nod on a new server",
		description:
			"One new server in your own DigitalOcean account, prepared for Nod. To use a server you already have, follow the README instead.",
		yards: [
			{
				yard,
				resourceOnly: false,
				sponsored: false,
				lease: {
					bootstrapClass: "self-hosted-hobo",
					cleanupPolicy: "retain-until-provider-expiry",
					renewable: false,
					claimByMsFromStart: TERM_HOURS * HOUR,
				},
			},
		],
		placements: [
			{
				placementId: "server",
				yard,
				campId: "server",
				primitive: "service",
				capabilityRef: "nod",
				satisfiesProfileId: "service.worker/v1",
				runtimeModel: "vm_iaas",
				server: {
					region: "nyc3",
					size: "s-8vcpu-16gb",
					image: "ubuntu-24-04-x64",
					minimumVcpus: 4,
					minimumMemoryMb: 16_384,
					minimumDiskGb: 100,
					hours: TERM_HOURS,
					maximumUsdMicros: 5_000_000,
					publicWeb: true,
					setupDigest: `sha256:${createHash("sha256").update(setup).digest("hex")}`,
				},
				claim: {
					mode: "none",
					atomicity: "single-resource",
					actionCount: 0,
					creatorAuthorityAfterClaim: "absent",
				},
			},
		],
		edges: [],
		delivers: {
			claimCount: 0,
			claimKind: "provider-native",
			persistence: "persistent",
			realtime: "none",
			credentialCustody: "secret-ref",
			bootstrap: "public-anonymous",
		},
		bootstrap: {
			sponsoredCostCapMinorUnits: 0,
			sourceDisclosure: "public-source",
			offerTtlMs: TERM_HOURS * HOUR,
		},
	}) satisfies SolutionRecipeInput;

export default serverSetups.map(serverRecipe);
