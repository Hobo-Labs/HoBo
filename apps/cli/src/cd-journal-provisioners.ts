import {
	JournalMemberNotClaimableError,
	type JournalMemberProvisioner,
} from "@hobo/cd";
import {
	createFetchTransport,
	createNeonClient,
	parseNeonIdentity,
} from "@hobo/data-neon";

import {
	type DurableClaimStore,
	secretStoreClaims,
} from "./secret-store-claims.js";

type OwnerStore = Parameters<JournalMemberProvisioner["create"]>[0]["store"];

const journalClaims = (store: OwnerStore): DurableClaimStore =>
	secretStoreClaims(store, { prefix: "HOBO_CD_JOURNAL_CLAIM_" });

export function neonJournalProvisioner(
	fetchImpl: typeof globalThis.fetch = globalThis.fetch,
	claims?: (store: OwnerStore) => DurableClaimStore,
): JournalMemberProvisioner {
	const claimsOf = claims ?? journalClaims;
	const clientOf = (store: DurableClaimStore) =>
		createNeonClient({
			transport: createFetchTransport({ fetchImpl }),
			store,
			clock: () => Date.now(),
		});
	return {
		plan: "neon-claimable",
		...(claims === undefined
			? { requiredOwnerStoreCapability: "atomic-create" as const }
			: undefined),
		async create({ idempotencyKey, store }) {
			const { response } = await clientOf(claimsOf(store)).createDatabase({
				ref: "hobo-cd",
				idempotencyKey,
			});
			if (response.connectionString === null)
				throw new Error(
					"Someone already claimed this Neon database, so Neon returned no connection string for it",
				);
			return {
				connectionString: response.connectionString,
				expiresAtMs: response.expiresAtMs,
			};
		},
		async issueClaimLink({ idempotencyKey, store }) {
			const held = claimsOf(store);
			const record = await held.get(idempotencyKey);
			if (record?.identity === undefined)
				throw new JournalMemberNotClaimableError(
					"Your secret store has no record of HoBo creating this database, so HoBo cannot make a claim link for it.",
				);
			const code = await clientOf(held).createClaimCode(
				parseNeonIdentity(record.identity),
			);
			return { url: code.claimUrl, expiresAtMs: code.expiresAtMs };
		},
	};
}

/** The provisioners `hobo cd up` uses by default. */
export function defaultJournalProvisioners(): readonly JournalMemberProvisioner[] {
	return [neonJournalProvisioner()];
}
