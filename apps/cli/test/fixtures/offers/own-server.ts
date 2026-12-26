import { registerProviderYard } from "@hobo/yards";
import { composeYard } from "@hobo/yards/catalog";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setupDigestOf } from "../../../src/dedicated-server-setup.js";

const HOUR = 3_600_000;
const yard = registerProviderYard(
	composeYard("server", {
		provider: "digitalocean",
		regions: [],
		bindings: [],
	}),
	{
		mappings: {
			service: {
				productDefinitionId: "digitalocean.droplet/v1",
				build: () => Effect.die("an offer must not provision a resource"),
			},
		},
		providers: () => Layer.empty,
	},
);
const setup = "#!/bin/bash\ntrue\n";

export const serverSetups = [setup];
const ownServer = (id: string, terms: { readonly publicWeb?: true } = {}) => ({
	schemaVersion: "hobo.solution-recipe/v1",
	id,
	displayName: "Own server",
	description: "One server in the owner's provider account.",
	yards: [
		{
			yard,
			resourceOnly: false,
			sponsored: false,
			lease: {
				bootstrapClass: "self-hosted-hobo",
				cleanupPolicy: "retain-until-provider-expiry",
				renewable: false,
				claimByMsFromStart: 24 * HOUR,
			},
		},
	],
	placements: [
		{
			placementId: "server",
			yard,
			campId: "server",
			primitive: "service",
			capabilityRef: "application",
			satisfiesProfileId: "service.worker/v1",
			runtimeModel: "vm_iaas",
			server: {
				region: "test1",
				size: "test-4cpu-16gb",
				image: "ubuntu-24-04-x64",
				minimumVcpus: 4,
				minimumMemoryMb: 16_384,
				minimumDiskGb: 100,
				hours: 24,
				maximumUsdMicros: 5_000_000,
				setupDigest: setupDigestOf(setup),
				...terms,
			},
			claim: {
				mode: "resource-claim",
				atomicity: "single-resource",
				actionCount: 0,
				creatorAuthorityAfterClaim: "absent",
			},
		},
	],
	delivers: {
		claimCount: 1,
		claimKind: "provider-native",
		persistence: "persistent",
		realtime: "none",
		credentialCustody: "secret-ref",
		bootstrap: "public-anonymous",
	},
	bootstrap: {
		sponsoredCostCapMinorUnits: 0,
		sourceDisclosure: "public-source",
		offerTtlMs: 24 * HOUR,
	},
});

export default [
	ownServer("recipe.fixture.own-server/v1"),
	ownServer("recipe.fixture.own-web-server/v1", { publicWeb: true }),
];
