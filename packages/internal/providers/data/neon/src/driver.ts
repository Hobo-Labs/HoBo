import {
	type CapabilityBinding,
	type SecretRef,
	SecretValue,
} from "@hobo/manifest-bindings";

import type {
	NeonClaimAction as NeonClaimActionWire,
	NeonClaimPlan as NeonClaimPlanWire,
} from "./_generated/provider_neon_pb.js";
import {
	type NeonClaimCode,
	type NeonDatabaseObservation,
	type NeonProjectIdentity,
	type NeonProjectStatus,
	parseNeonIdentity,
	serializeNeonIdentity,
} from "./api.js";
import {
	buildNeonCapabilityBinding,
	endpointsFor,
	type NeonEndpoints,
} from "./binding.js";
import type { CreateDatabaseInput, NeonClient } from "./client.js";
import {
	deriveDirectConnectionUri,
	parsePostgresConnectionUri,
	toDirectHost,
} from "./connection-string.js";
import { depositSecret, type SecretCustodyPort } from "./custody.js";
import { NeonProviderError } from "./errors.js";
import { NEON_EVIDENCE_CHECKED_AT } from "./evidence.js";
import type { DomainView } from "./wire.js";

export const NEON_DEFINITION_ID = "neon.claimable-postgres/v1";
export const NEON_PROVIDER_ID = "neon";

export const NEON_UNCLAIMED_LIMITS = {
	maxStorageBytes: 100 * 1024 * 1024,
	maxTransferBytes: 1024 * 1024 * 1024,
	region: "aws-us-east-2",
	postgresMajorVersion: 18,
} as const;

export type NeonClaimState = "unclaimed" | "claiming" | "complete" | "expired";

export type NeonClaimActionKind = "human-ceremony" | "owner-api";

// domain-view:
export type NeonClaimAction = DomainView<
	NeonClaimActionWire,
	{
		kind: NeonClaimActionKind;
	}
>;

// domain-view: pins the claim boundary as literal types — a plan naming the
// wrong strategy, boundary, resource kind, or atomicity fails to compile
// instead of failing a CUE check later — and spells `state` with the CUE
// vocabulary rather than the numeric proto enum.
export type NeonClaimPlan = DomainView<
	NeonClaimPlanWire,
	{
		strategy: "resource-claim";
		boundary: "resource";
		resourceKind: "neon-project-database";
		atomicity: "single-resource";
		state: NeonClaimState;
		actions: readonly NeonClaimAction[];
	}
>;

export type NeonClaimableDatabase = {
	readonly schemaVersion: "hobo.provider-neon.claimable-database/v2";
	readonly definitionId: typeof NEON_DEFINITION_ID;
	readonly providerId: typeof NEON_PROVIDER_ID;
	readonly resourceRef: string;
	readonly projectId: string;
	readonly identity: SecretValue;
	readonly providerStatus: NeonProjectStatus;
	readonly databaseName: string;
	readonly endpoints: NeonEndpoints;
	readonly credentialRef?: SecretRef;
	readonly directCredentialRef?: SecretRef;
	readonly binding?: CapabilityBinding;
	readonly expiresAtMs: number;
	readonly expiresAtIso: string;
	/** Always `provider-reported`; recorded so a receipt can prove it. */
	readonly expirySource: "provider-reported";
	readonly observedAtMs: number;
	readonly claim: NeonClaimPlan;
	readonly limits: typeof NEON_UNCLAIMED_LIMITS;
	/** True when this record came from adopting an earlier ambiguous attempt. */
	readonly adopted: boolean;
};

export type OwnershipEvidence = {
	readonly currentDatabase: string;
	readonly currentUser: string;
	/** `pg_control_system().system_identifier`, or any stable cluster identity. */
	readonly systemIdentifier: string;
	readonly observedAtMs: number;
};

/**
 * An optional data-plane probe. Ownership that is only asserted by the same
 * control-plane response that created the resource is not independent, so
 * without this port verification reports `verified: false`.
 */
export interface OwnershipProbePort {
	probe(input: {
		readonly credentialRef: SecretRef;
		readonly endpoint: NeonEndpoints["direct"];
	}): Promise<OwnershipEvidence>;
}

export type OwnershipSignal = {
	readonly id: string;
	readonly independent: boolean;
	readonly passed: boolean;
	readonly detail: string;
};

export type OwnershipVerification = {
	readonly verified: boolean;
	readonly signals: readonly OwnershipSignal[];
	readonly reasons: readonly string[];
};

export type ClaimVerification = {
	readonly state: NeonClaimState;
	readonly complete: boolean;
	readonly blockingActions: readonly NeonClaimAction[];
	readonly reasons: readonly string[];
};

export type NeonDriverOptions = {
	readonly client: NeonClient;
	readonly custody: SecretCustodyPort;
	readonly clock: () => number;
	readonly probe?: OwnershipProbePort;
	/** Evidence locator recorded on every emitted binding. */
	readonly producerEvidenceRef?: string;
};

export type ProvisionInput = CreateDatabaseInput & {
	/** HoBo-side resource identity this database is bound to. */
	readonly resourceRef: string;
};

export type ObserveInput = {
	readonly identity: NeonProjectIdentity;
	readonly resourceRef: string;
	/** Previous record, if any. Used for independent continuity checks. */
	readonly previous?: NeonClaimableDatabase;
};

const CLAIM_CEREMONY_ID = "neon.claim.transfer-to-account";
const NEW_CONNECTION_STRING_ID = "neon.claim.save-new-connection-string";

function claimActions(status: NeonProjectStatus): readonly NeonClaimAction[] {
	return [
		{
			id: CLAIM_CEREMONY_ID,
			kind: "human-ceremony",
			description:
				"Ask for a claim link, open it within 15 minutes, sign in to Neon, choose an organization and accept the transfer.",
			blocking: true,
			completed: status === "reconciled",
		},
		{
			id: NEW_CONNECTION_STRING_ID,
			kind: "owner-api",
			description:
				"Get the project's new connection string from the Neon organization that owns it. Neon revokes the old one when the transfer starts.",
			blocking: false,
			completed: false,
		},
	];
}

function claimStateFor(
	status: NeonProjectStatus,
	expiresAtMs: number,
	nowMs: number,
): NeonClaimState {
	switch (status) {
		case "reconciled":
			return "complete";
		case "accepted":
			return "claiming";
		case "pending":
			return expiresAtMs <= nowMs ? "expired" : "claiming";
		case "unclaimed":
			return expiresAtMs <= nowMs ? "expired" : "unclaimed";
	}
}

export type NeonClaimableDatabaseDriver = {
	readonly definitionId: typeof NEON_DEFINITION_ID;
	readonly providerId: typeof NEON_PROVIDER_ID;
	provision(input: ProvisionInput): Promise<NeonClaimableDatabase>;
	observe(input: ObserveInput): Promise<NeonClaimableDatabase>;
	verifyOwnership(
		record: NeonClaimableDatabase,
	): Promise<OwnershipVerification>;
	verifyClaim(record: NeonClaimableDatabase): ClaimVerification;
	issueClaimLink(record: NeonClaimableDatabase): Promise<NeonClaimCode>;
	assertLeaseLive(record: NeonClaimableDatabase): void;
};

export function createNeonClaimableDatabaseDriver(
	options: NeonDriverOptions,
): NeonClaimableDatabaseDriver {
	const producerEvidenceRef =
		options.producerEvidenceRef ??
		`hobo.evidence/provider-neon/claimable-neon@${NEON_EVIDENCE_CHECKED_AT}`;

	/**
	 * The only place a plaintext connection string exists. It is deposited
	 * before the function returns and is never assigned to the record.
	 */
	async function captureCredentials(
		response: NeonDatabaseObservation,
		resourceRef: string,
	): Promise<{
		readonly endpoints: NeonEndpoints;
		readonly databaseName: string;
		readonly credentialRef?: SecretRef;
		readonly directCredentialRef?: SecretRef;
		readonly binding?: CapabilityBinding;
	}> {
		if (response.connectionString === null) {
			return {
				endpoints: {
					pooled: { host: "unknown.invalid", tls: true },
					direct: { host: "unknown.invalid", tls: true },
				},
				databaseName: "unknown",
			};
		}

		const parts = parsePostgresConnectionUri(response.connectionString);
		if (!parts.hasPassword) {
			throw new NeonProviderError(
				"PROVIDER_CONTRACT_CHANGED",
				"provider connection string carried no password; refusing to bind an incomplete credential",
			);
		}
		const endpoints = endpointsFor(parts, toDirectHost(parts.host));

		const pooledRef = await depositSecret(
			options.custody,
			response.connectionString,
			{
				providerId: NEON_PROVIDER_ID,
				resourceRef,
				purpose: "connection-string-pooled",
			},
		);

		const directUri = deriveDirectConnectionUri(response.connectionString);
		const directRef =
			directUri === undefined
				? undefined
				: await depositSecret(options.custody, directUri, {
						providerId: NEON_PROVIDER_ID,
						resourceRef,
						purpose: "connection-string-direct",
					});

		const binding = buildNeonCapabilityBinding({
			bindingId: `${resourceRef}#postgres`,
			resourceRef,
			endpoints,
			pooledCredentialRef: pooledRef,
			...(directRef !== undefined
				? { directCredentialRef: directRef }
				: undefined),
			expiresAtMs: response.expiresAtMs,
			producerEvidenceRef,
			databaseName: parts.database,
		});

		return {
			endpoints,
			databaseName: parts.database,
			credentialRef: pooledRef.ref,
			...(directRef !== undefined
				? { directCredentialRef: directRef.ref }
				: undefined),
			binding,
		};
	}

	async function toRecord(
		response: NeonDatabaseObservation,
		input: {
			readonly identity: NeonProjectIdentity;
			readonly resourceRef: string;
			readonly adopted: boolean;
			readonly previous?: NeonClaimableDatabase;
		},
	): Promise<NeonClaimableDatabase> {
		const nowMs = options.clock();
		const serializedIdentity = serializeNeonIdentity(input.identity);
		const identityRef = await depositSecret(
			options.custody,
			serializedIdentity,
			{
				providerId: NEON_PROVIDER_ID,
				resourceRef: input.resourceRef,
				purpose: "identity-assertion",
			},
		);
		const captured =
			input.previous !== undefined && response.connectionString === null
				? {
						endpoints: input.previous.endpoints,
						databaseName: input.previous.databaseName,
						...(input.previous.credentialRef !== undefined
							? { credentialRef: input.previous.credentialRef }
							: undefined),
						...(input.previous.directCredentialRef !== undefined
							? { directCredentialRef: input.previous.directCredentialRef }
							: undefined),
						...(input.previous.binding !== undefined
							? { binding: input.previous.binding }
							: undefined),
					}
				: await captureCredentials(response, input.resourceRef);

		return {
			schemaVersion: "hobo.provider-neon.claimable-database/v2",
			definitionId: NEON_DEFINITION_ID,
			providerId: NEON_PROVIDER_ID,
			resourceRef: input.resourceRef,
			projectId: response.projectId,
			identity: new SecretValue(identityRef, serializedIdentity),
			providerStatus: response.status,
			databaseName: captured.databaseName,
			endpoints: captured.endpoints,
			...(captured.credentialRef !== undefined
				? { credentialRef: captured.credentialRef }
				: undefined),
			...(captured.directCredentialRef !== undefined
				? { directCredentialRef: captured.directCredentialRef }
				: undefined),
			...(captured.binding !== undefined
				? { binding: captured.binding }
				: undefined),
			expiresAtMs: response.expiresAtMs,
			expiresAtIso: response.expiresAtIso,
			expirySource: "provider-reported",
			observedAtMs: nowMs,
			claim: {
				strategy: "resource-claim",
				boundary: "resource",
				resourceKind: "neon-project-database",
				atomicity: "single-resource",
				state: claimStateFor(response.status, response.expiresAtMs, nowMs),
				actions: claimActions(response.status),
			},
			limits: NEON_UNCLAIMED_LIMITS,
			adopted: input.adopted,
		};
	}

	return {
		definitionId: NEON_DEFINITION_ID,
		providerId: NEON_PROVIDER_ID,

		async provision(input) {
			const outcome = await options.client.createDatabase({
				ref: input.ref,
				idempotencyKey: input.idempotencyKey,
			});
			return toRecord(outcome.response, {
				identity: outcome.identity,
				resourceRef: input.resourceRef,
				adopted: outcome.adopted,
			});
		},

		async observe(input) {
			if (
				input.previous !== undefined &&
				input.previous.projectId !== input.identity.projectId
			)
				throw new NeonProviderError(
					"PROVISIONING_CONFLICT",
					"the observed identity names a different Neon project; this is not the resource that was provisioned",
				);
			return toRecord(await options.client.getDatabase(input.identity), {
				identity: input.identity,
				resourceRef: input.resourceRef,
				adopted: true,
				...(input.previous !== undefined
					? { previous: input.previous }
					: undefined),
			});
		},

		async issueClaimLink(record) {
			return options.client.createClaimCode(
				parseNeonIdentity(record.identity.expose()),
			);
		},

		async verifyOwnership(record) {
			const signals: OwnershipSignal[] = [];
			const reasons: string[] = [];

			// Signal 1: a fresh read, independent of the create response.
			let reread: NeonDatabaseObservation | undefined;
			try {
				reread = await options.client.getDatabase(
					parseNeonIdentity(record.identity.expose()),
				);
			} catch (cause) {
				signals.push({
					id: "control-plane-reread",
					independent: true,
					passed: false,
					detail:
						cause instanceof NeonProviderError
							? cause.message
							: "control-plane read failed",
				});
				reasons.push(
					"the provider could not confirm the database on an independent read",
				);
			}
			if (reread !== undefined) {
				const matches = reread.projectId === record.projectId;
				signals.push({
					id: "control-plane-reread",
					independent: true,
					passed: matches,
					detail: matches
						? "the provider re-reports the same project for this identity"
						: "the provider reports a different project for this identity",
				});
				if (!matches)
					reasons.push("project identity changed between observations");
			}

			// Signal 2: the endpoint the binding points at is still the one the
			// provider names. Endpoint drift is how a claim silently rebinds.
			const endpointStable =
				reread === null ||
				reread === undefined ||
				reread.connectionString === null ||
				parsePostgresConnectionUri(reread.connectionString).host ===
					record.endpoints.pooled.host;
			signals.push({
				id: "endpoint-continuity",
				independent: true,
				passed: endpointStable,
				detail: endpointStable
					? "the pooled endpoint host is unchanged"
					: "the pooled endpoint host moved",
			});
			if (!endpointStable)
				reasons.push("endpoint host changed since provisioning");

			// Signal 3: a data-plane probe. Without it, everything above is the
			// provider vouching for itself.
			if (options.probe === undefined || record.credentialRef === undefined) {
				signals.push({
					id: "data-plane-probe",
					independent: true,
					passed: false,
					detail: "no independent data-plane probe is configured",
				});
				reasons.push(
					"ownership is asserted only by the provider control plane; configure an OwnershipProbePort for an independent check",
				);
			} else {
				const evidence = await options.probe.probe({
					credentialRef: record.credentialRef,
					endpoint: record.endpoints.direct,
				});
				const passed = evidence.currentDatabase === record.databaseName;
				signals.push({
					id: "data-plane-probe",
					independent: true,
					passed,
					detail: passed
						? "the data plane reports the expected database"
						: "the data plane reports a different database",
				});
				if (!passed)
					reasons.push(
						"data-plane probe disagrees with the recorded database name",
					);
			}

			return {
				verified: signals.every((signal) => signal.passed),
				signals,
				reasons,
			};
		},

		verifyClaim(record) {
			const blockingActions = record.claim.actions.filter(
				(action) => action.blocking && !action.completed,
			);
			const reasons: string[] = [];
			if (record.claim.state === "expired") {
				reasons.push("the claim window closed before the database was claimed");
			}
			for (const action of blockingActions) {
				reasons.push(
					`blocking claim action ${action.id} has not been completed`,
				);
			}
			return {
				state: record.claim.state,
				complete:
					record.claim.state === "complete" && blockingActions.length === 0,
				blockingActions,
				reasons,
			};
		},

		assertLeaseLive(record) {
			const nowMs = options.clock();
			if (
				record.providerStatus === "accepted" ||
				record.providerStatus === "reconciled"
			)
				return;
			if (record.expiresAtMs <= nowMs) {
				throw new NeonProviderError(
					record.claim.state === "claiming" ? "CLAIM_EXPIRED" : "LEASE_EXPIRED",
					`the claimable database expired at ${record.expiresAtIso}`,
					{
						detail: { expiresAtMs: record.expiresAtMs },
					},
				);
			}
		},
	};
}
