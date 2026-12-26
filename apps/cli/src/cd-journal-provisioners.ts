import type { JournalMemberClaim, JournalMemberProvisioner } from "@hobo/cd";
import type { OpenedSecretStore } from "@hobo/ci";
import { supportsAtomicOwnerClaim } from "@hobo/ci/owner-store-errors";
import {
	type ClaimableNeonIntentStore,
	claimableNeonHttp,
	createClaimableNeonClient,
	NeonProviderError,
} from "@hobo/data-neon";

import { secretStoreClaims } from "./secret-store-claims.js";

const WITHOUT_LINK = new Map<string, JournalMemberClaim>([
	["PROJECT_CLAIMED", { state: "claimed" }],
	[
		"CLAIM_IN_PROGRESS",
		{
			state: "unavailable",
			detail: "its owner is moving it to a Neon organization now",
		},
	],
	[
		"LEASE_EXPIRED",
		{
			state: "unavailable",
			detail: "Neon deleted it because nobody claimed it in time",
		},
	],
	[
		"PROVIDER_AUTH_FAILED",
		{
			state: "unavailable",
			detail:
				"Neon no longer accepts HoBo's access to it, so it was claimed or has expired",
		},
	],
]);

export function neonJournalProvisioner(
	fetchImpl: typeof globalThis.fetch = globalThis.fetch,
	claims?: (store: OpenedSecretStore) => ClaimableNeonIntentStore,
): JournalMemberProvisioner {
	const open = (owner: OpenedSecretStore) => {
		const store = (
			claims ??
			((opened) =>
				secretStoreClaims(opened, { prefix: "HOBO_CD_JOURNAL_PROJECT_" }))
		)(owner);
		return {
			store,
			client: createClaimableNeonClient({
				http: claimableNeonHttp(fetchImpl),
				store,
				clock: () => Date.now(),
			}),
		};
	};
	return {
		plan: "neon-claimable",
		claimAdvice:
			"A Neon claim link lasts about 15 minutes: run hobo cd up again for new ones. Claiming replaces the database password, so afterwards copy the new connection string from Neon into the store.",
		...(claims === undefined
			? { requiredOwnerStoreCapability: "atomic-create" as const }
			: undefined),
		async create({ idempotencyKey, store: owner }) {
			const { client } = open(owner);
			const { allocation } = await client.register({
				source: "hobo-cd",
				idempotencyKey,
			});
			const { databaseUrl } = await client.connection(allocation.identity);
			const claimUrl = await client.handOver(allocation.identity).then(
				(offer) => offer.claimUrl,
				() => undefined,
			);
			return {
				connectionString: databaseUrl,
				...(claimUrl === undefined ? undefined : { claimUrl }),
			};
		},
		async renewClaimLink({ idempotencyKey, store: owner }) {
			if (claims === undefined && !supportsAtomicOwnerClaim(owner))
				return undefined;
			const { client, store } = open(owner);
			const recorded = await store.get(idempotencyKey);
			if (recorded?.state !== "created") return undefined;
			try {
				const { claimUrl } = await client.handOver(
					recorded.allocation.identity,
				);
				return { state: "unclaimed", claimUrl };
			} catch (cause) {
				const known =
					cause instanceof NeonProviderError
						? WITHOUT_LINK.get(cause.code)
						: undefined;
				if (known === undefined) throw cause;
				return known;
			}
		},
	};
}

export function defaultJournalProvisioners(): readonly JournalMemberProvisioner[] {
	return [neonJournalProvisioner()];
}
