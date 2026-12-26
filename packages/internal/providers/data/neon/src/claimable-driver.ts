import type { CapabilityBinding, SecretRef } from "@hobo/manifest-bindings";
import { SecretValue } from "@hobo/manifest-bindings";
import {
	buildNeonCapabilityBinding,
	endpointsFor,
	type NeonEndpoints,
} from "./binding.js";
import {
	type ClaimableNeonClient,
	type ClaimableNeonIdentity,
	type RegisterClaimableNeonInput,
	serializeClaimableNeonIdentity,
} from "./claimable-client.js";
import {
	deriveDirectConnectionUri,
	parsePostgresConnectionUri,
	toDirectHost,
} from "./connection-string.js";
import { depositSecret, type SecretCustodyPort } from "./custody.js";
import { NeonProviderError } from "./errors.js";

export type ClaimableNeonState =
	| "unclaimed"
	| "awaiting-owner"
	| "claiming"
	| "claimed"
	| "expired"
	| "closed";

export type ClaimableNeonAccess = {
	readonly databaseName: string;
	readonly endpoints: NeonEndpoints;
	readonly credentialRef: SecretRef;
	readonly directCredentialRef: SecretRef;
	readonly binding: CapabilityBinding;
	readonly expiresAtMs: number;
};

export type ClaimableNeonObservation =
	| {
			readonly state: "unclaimed";
			readonly observedAtMs: number;
			readonly access: ClaimableNeonAccess;
	  }
	| {
			readonly state: Exclude<ClaimableNeonState, "unclaimed">;
			readonly observedAtMs: number;
	  };

export type ClaimableNeonProvision = {
	readonly identity: SecretValue;
	readonly adopted: boolean;
	readonly observation: ClaimableNeonObservation;
};

export type ClaimableNeonClaimOffer = {
	readonly claimRef: SecretRef;
	readonly expiresAtMs: number;
	readonly pollIntervalMs: number;
};

export type ClaimableNeonTarget = {
	readonly identity: ClaimableNeonIdentity;
	readonly resourceRef: string;
};

export type ClaimableNeonDriver = {
	provision(
		input: RegisterClaimableNeonInput & { readonly resourceRef: string },
	): Promise<ClaimableNeonProvision>;
	observe(target: ClaimableNeonTarget): Promise<ClaimableNeonObservation>;
	handOver(target: ClaimableNeonTarget): Promise<ClaimableNeonClaimOffer>;
	claimState(
		identity: ClaimableNeonIdentity,
	): Promise<Exclude<ClaimableNeonState, "unclaimed">>;
};

const PROVIDER_ID = "neon";

const ENDED = new Map<string, "claimed" | "expired" | "closed">([
	["project_claimed", "claimed"],
	["project_expired", "expired"],
	["invalid_grant", "closed"],
]);
const ACCESS_WITHDRAWN = new Set([
	"unauthorized",
	"token_expired",
	"scope_insufficient",
	"claim_in_progress",
]);

function vendorCode(cause: unknown): string | undefined {
	return cause instanceof NeonProviderError
		? cause.detail.vendorCode?.toString()
		: undefined;
}

export function createClaimableNeonDriver(options: {
	readonly client: ClaimableNeonClient;
	readonly custody: SecretCustodyPort;
	readonly clock: () => number;
	readonly producerEvidenceRef: string;
}): ClaimableNeonDriver {
	const { client, custody, clock } = options;

	async function open({
		identity,
		resourceRef,
	}: ClaimableNeonTarget): Promise<ClaimableNeonAccess> {
		const { databaseUrl, expiresAtMs } = await client.connection(identity);
		const parts = parsePostgresConnectionUri(databaseUrl);
		const directUrl = deriveDirectConnectionUri(databaseUrl);
		if (
			!parts.hasPassword ||
			!parts.tls ||
			!parts.host.endsWith(".neon.tech") ||
			directUrl === undefined
		)
			throw new NeonProviderError(
				"PROVIDER_CONTRACT_CHANGED",
				"Claimable Neon did not return a pooled neon.tech connection string with TLS and a password",
			);
		const deposit = (
			value: string,
			purpose: "connection-string-pooled" | "connection-string-direct",
		) =>
			depositSecret(custody, value, {
				providerId: PROVIDER_ID,
				resourceRef,
				purpose,
			});
		const pooled = await deposit(databaseUrl, "connection-string-pooled");
		const direct = await deposit(directUrl, "connection-string-direct");
		const endpoints = endpointsFor(parts, toDirectHost(parts.host));
		return {
			databaseName: parts.database,
			endpoints,
			credentialRef: pooled.ref,
			directCredentialRef: direct.ref,
			expiresAtMs,
			binding: buildNeonCapabilityBinding({
				bindingId: `${resourceRef}#postgres`,
				resourceRef,
				endpoints,
				pooledCredentialRef: pooled,
				directCredentialRef: direct,
				expiresAtMs,
				producerEvidenceRef: options.producerEvidenceRef,
				databaseName: parts.database,
				rotationSupported: false,
				revocationSupported: false,
			}),
		};
	}

	const claimState: ClaimableNeonDriver["claimState"] = async (identity) => {
		try {
			switch (await client.progress(identity)) {
				case "pending":
					return "awaiting-owner";
				case "accepted":
					return "claiming";
				case "reconciled":
					return "claimed";
			}
		} catch (cause) {
			const ended = ENDED.get(vendorCode(cause) ?? "");
			if (ended === undefined) throw cause;
			return ended;
		}
	};

	async function observe(
		target: ClaimableNeonTarget,
	): Promise<ClaimableNeonObservation> {
		try {
			const access = await open(target);
			return { state: "unclaimed", observedAtMs: clock(), access };
		} catch (cause) {
			const code = vendorCode(cause) ?? "";
			const ended = ENDED.get(code);
			if (ended !== undefined) return { state: ended, observedAtMs: clock() };
			if (!ACCESS_WITHDRAWN.has(code)) throw cause;
			return {
				state: await claimState(target.identity),
				observedAtMs: clock(),
			};
		}
	}

	return {
		observe,
		claimState,

		async provision({ resourceRef, ...input }) {
			const { allocation, adopted } = await client.register(input);
			const native = serializeClaimableNeonIdentity(allocation.identity);
			const ref = await depositSecret(custody, native, {
				providerId: PROVIDER_ID,
				resourceRef,
				purpose: "native-resource-id",
			});
			return {
				identity: new SecretValue(ref, native),
				adopted,
				observation: await observe({
					identity: allocation.identity,
					resourceRef,
				}),
			};
		},

		async handOver({ identity, resourceRef }) {
			const { claimUrl, ...offer } = await client.handOver(identity);
			const claim = await depositSecret(custody, claimUrl, {
				providerId: PROVIDER_ID,
				resourceRef,
				purpose: "claim-url",
			});
			return { ...offer, claimRef: claim.ref };
		},
	};
}
