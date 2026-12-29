import { familySettings, type OpenedSecretStore } from "@hobo/ci-cli";
import { existingConnection } from "@hobo/iac-alchemy-contracts/existing-connection";
import { capability } from "@hobo-labs/core";
import {
	type AlchemyProviderYard,
	configureYard,
} from "@hobo-labs/platform-sdk/provisioning/alchemy/yard";
import { yard as yardCatalog } from "@hobo-labs/sdk/primitives/yards";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import {
	type JournalMemberProvisioner,
	prepareJournalFleet,
} from "./journal-fleet.js";

export const CD_JOURNAL_PRODUCT = "neon.claimable-postgres/v1";

export const CD_CONFIG_PRODUCT = "secrets.config-service/v1";

export class CdPlacementConnections extends Context.Service<
	CdPlacementConnections,
	{
		readonly store: OpenedSecretStore;
		readonly provisioners: readonly JournalMemberProvisioner[];
	}
>()("Hobo/CD/PlacementConnections") {}

const journal = existingConnection(
	"Hobo.CdJournalFleet",
	Effect.flatMap(CdPlacementConnections, ({ store, provisioners }) =>
		Effect.tryPromise(async () => {
			const step = await prepareJournalFleet({
				store,
				provisioners,
				whatIf: true,
			});
			if (step.outcome !== "unchanged")
				throw new Error("The prepared journal fleet is incomplete");
		}),
	),
);
const config = existingConnection(
	"Hobo.CdOwnerStore",
	Effect.flatMap(CdPlacementConnections, ({ store }) =>
		Effect.tryPromise(async () => {
			await familySettings(store, "cd").read();
		}),
	),
);

export const cdJournalYard: AlchemyProviderYard = configureYard(
	yardCatalog("hobo-cd-journal", {
		provider: "neon",
		labels: { project: "hobo-cd" },
		bindings: [
			{ profile: capability.data.postgres, productId: CD_JOURNAL_PRODUCT },
		],
	}),
	{ mappings: { db: journal.mapping }, providers: journal.providers },
);

export const cdConfigYard: AlchemyProviderYard = configureYard(
	yardCatalog("hobo-cd-config", {
		provider: "secrets",
		labels: { project: "hobo-cd" },
		bindings: [
			{
				profile: capability.secretRef.runtimeProjection,
				productId: CD_CONFIG_PRODUCT,
			},
		],
	}),
	{ mappings: { secretRef: config.mapping }, providers: config.providers },
);

export const CD_PLACEMENT_YARDS: readonly AlchemyProviderYard[] = Object.freeze(
	[cdJournalYard, cdConfigYard],
);
