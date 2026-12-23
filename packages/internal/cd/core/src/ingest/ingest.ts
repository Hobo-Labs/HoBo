import { clone, create } from "@bufbuild/protobuf";
import type { PrincipalRef } from "@hobo/core";
import { parseProvenanceStatement } from "@hobo/registry";
import {
	BuildManifestRecordSchema,
	BuildOrigin,
	type BuildRecord,
	BuildSubject,
	type ProvenanceRef,
	SourceRefSchema,
} from "../_generated/cd_pb.js";
import { emitCounter, principalName } from "../builds/journal.js";
import {
	isJsonObject,
	objectAt,
	parseJsonText,
	stringAt,
} from "../builds/json.js";
import { DIGEST_PATTERN, parseBuildManifest } from "../builds/manifest.js";
import { reason } from "../builds/reasons.js";
import { BUILD_MANIFEST_SCHEMA } from "../events.js";
import type {
	BuildIngest,
	BuildLedger,
	BuildSources,
	CdAuthorizer,
	CdBase,
	CdContext,
	Outcome,
	ProvenanceVerifier,
	Refusal,
	RegistrySources,
	TelemetrySink,
	TrustedPublisherVerifier,
} from "../ports.js";
import { CDEVENT_ATTESTATION_KEY, parseArtifactCdEvent } from "./cdevent.js";
import { readTrustedPublishers } from "./publishers.js";
import { artifactFromSubject, sourcesForPurl } from "./purl.js";
import { INGEST_METRIC, INGEST_REASON } from "./reasons.js";

export type BuildIngestDeps = CdBase & {
	readonly ledger: BuildLedger;
	readonly publishers: TrustedPublisherVerifier;
	readonly provenance: ProvenanceVerifier;
	readonly sources: BuildSources;
	readonly registrySources?: RegistrySources;
	readonly authorizer: CdAuthorizer;
	readonly telemetry?: TelemetrySink;
};

// declaration hash on an attestation-only push.
export const DECLARATION_HASH_PARAMETER = "hobo.cd/declaration-hash" as const;

function refuse(
	code: string,
	message: string,
	remediation: string,
	subject = "",
): Refusal {
	return { ok: false, reasons: [reason(code, message, remediation, subject)] };
}

function unique(values: readonly string[]): string[] {
	return [...new Set(values.filter((value) => value !== ""))].sort();
}

type AttestationInput = Readonly<{
	bindle: string;
	statement: Uint8Array;
	bundle: Uint8Array | undefined;
	publisherToken: string | undefined;
}>;

export async function publisherPrincipal(
	deps: CdBase & Pick<BuildIngestDeps, "publishers">,
	bindle: string,
	token: string | undefined,
	ctx: CdContext,
): Promise<Outcome<PrincipalRef>> {
	if (token === undefined) return { ok: true, value: ctx.principal };
	const verified = await deps.publishers.verify(token, ctx);
	if (!verified.ok) return verified;
	const record = (await readTrustedPublishers(deps)).get(
		verified.value.publisher,
	);
	if (!record?.bindles.includes(bindle)) {
		return refuse(
			INGEST_REASON.publisherScope,
			`publisher ${verified.value.publisher} is not trusted for Bindle ${bindle}`,
			"add the Bindle to the publisher's TrustedPublisherRecord, or publish from the right repository",
			bindle,
		);
	}
	return { ok: true, value: verified.value.principal };
}

export function createBuildIngest(deps: BuildIngestDeps): BuildIngest {
	function emit(
		name: string,
		attributes: Readonly<Record<string, string>>,
		value = 1,
	): void {
		emitCounter(deps.telemetry, {
			name,
			unit: "{event}",
			atMs: deps.now(),
			attributes: { tenant: deps.tenant, ...attributes },
			value,
		});
	}

	function finish(
		path: string,
		outcome: Outcome<BuildRecord>,
	): Outcome<BuildRecord> {
		if (outcome.ok) emit(INGEST_METRIC.accepted, { path });
		else
			emit(INGEST_METRIC.refused, {
				path,
				code: outcome.reasons[0]?.code ?? "",
			});
		return outcome;
	}

	async function govern(
		subject: Readonly<Record<string, string>>,
		ctx: CdContext,
	): Promise<Outcome<string>> {
		const decision = await deps.authorizer.authorize(
			"build.record",
			subject,
			ctx,
		);
		if (!decision.ok) {
			return {
				ok: false,
				reasons: [
					reason(
						INGEST_REASON.unauthorized,
						"build.record was denied by policy",
						"request the grant from a policy owner",
						subject.bindle ?? "",
					),
					...decision.reasons,
				],
			};
		}
		if (decision.value.proposalOnly) {
			return refuse(
				INGEST_REASON.proposalOnly,
				`${principalName(ctx.principal)} may only propose builds`,
				"publish from a trusted publisher or a granted principal",
				subject.bindle ?? "",
			);
		}
		return { ok: true, value: decision.value.decisionId };
	}

	async function fromAttestation(
		input: AttestationInput,
		origin: BuildOrigin,
		ctx: CdContext,
	): Promise<Outcome<BuildRecord>> {
		let text: string | undefined;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(input.statement);
		} catch {
			text = undefined;
		}
		const raw = text === undefined ? undefined : parseJsonText(text);
		if (!isJsonObject(raw))
			return refuse(
				INGEST_REASON.attestationInvalid,
				"statement is not a JSON object",
				"send the in-toto Statement v1 bytes",
				input.bindle,
			);
		const parsed = parseProvenanceStatement(raw);
		if (!parsed.ok) {
			return {
				ok: false,
				reasons: parsed.errors.map((error) =>
					reason(
						INGEST_REASON.attestationInvalid,
						`${error.code}: ${error.message}`,
						"attest with in-toto Statement v1 and an SLSA v1 predicate",
						input.bindle,
					),
				),
			};
		}
		const declaration = stringAt(
			objectAt(
				objectAt(objectAt(raw, "predicate"), "buildDefinition"),
				"externalParameters",
			),
			DECLARATION_HASH_PARAMETER,
		);
		if (declaration === undefined || !DIGEST_PATTERN.test(declaration)) {
			return refuse(
				INGEST_REASON.declarationMissing,
				`externalParameters["${DECLARATION_HASH_PARAMETER}"] must carry the Bindle declaration hash`,
				"add the declaration hash to the build's external parameters, or push a manifest",
				input.bindle,
			);
		}
		const principal = await publisherPrincipal(
			deps,
			input.bindle,
			input.publisherToken,
			ctx,
		);
		if (!principal.ok) return principal;
		const actx: CdContext = { ...ctx, principal: principal.value };
		const artifacts = parsed.statement.subject.map((subject) =>
			artifactFromSubject(subject.name, subject.sha256, deps.registrySources),
		);
		const pinned = (await deps.sources.list()).filter(
			(source) => source.bindle === input.bindle,
		);
		const request: Parameters<ProvenanceVerifier["verify"]>[0] = {
			statement: input.statement,
			subjects: artifacts,
			trustedBuilderIds: unique(
				pinned.flatMap((source) =>
					source.subscriptions.flatMap((sub) => sub.trustedBuilderIds),
				),
			),
			trustedSignerIdentities: unique(
				pinned.flatMap((source) =>
					source.subscriptions.flatMap((sub) => sub.trustedSignerIdentities),
				),
			),
		};
		const verified = await deps.provenance.verify(
			input.bundle ? { ...request, bundle: input.bundle } : request,
			actx,
		);
		const unverifiedHead = reason(
			INGEST_REASON.provenanceUnverified,
			"the attestation did not verify for every subject",
			"sign the exact statement (Sigstore bundle or HoBo-signed) with a trusted builder and signer",
			input.bindle,
		);
		if (!verified.ok)
			return { ok: false, reasons: [unverifiedHead, ...verified.reasons] };
		const refs: readonly ProvenanceRef[] = verified.value;
		const covered = new Set(
			refs.filter((ref) => ref.verified).flatMap((ref) => ref.subjectDigests),
		);
		if (
			refs.length === 0 ||
			refs.some((ref) => !ref.verified) ||
			artifacts.some((item) => !covered.has(item.digest))
		) {
			return { ok: false, reasons: [unverifiedHead] };
		}
		const governed = await govern(
			{
				bindle: input.bindle,
				origin: BuildOrigin[origin] ?? "",
				declarationHash: declaration,
			},
			actx,
		);
		if (!governed.ok) return governed;
		const manifest = create(BuildManifestRecordSchema, {
			schemaVersion: BUILD_MANIFEST_SCHEMA,
			bindle: input.bindle,
			declarationHash: declaration,
			artifacts,
			source: create(SourceRefSchema, {
				builderId: parsed.statement.predicate.builderId,
			}),
			provenance: [...refs],
			subject: BuildSubject.BINDLE,
		});
		return deps.ledger.record({ manifest, origin }, actx);
	}

	return {
		async manifest(input, ctx) {
			const parsed = parseBuildManifest(input.manifest);
			if (!parsed.ok) return finish("manifest", parsed);
			const principal = await publisherPrincipal(
				deps,
				parsed.value.bindle,
				input.publisherToken,
				ctx,
			);
			if (!principal.ok) return finish("manifest", principal);
			const actx: CdContext = { ...ctx, principal: principal.value };
			const governed = await govern(
				{
					bindle: parsed.value.bindle,
					origin: "MANIFEST",
					declarationHash: parsed.value.declarationHash,
				},
				actx,
			);
			if (!governed.ok) return finish("manifest", governed);
			const manifest = clone(BuildManifestRecordSchema, parsed.value);
			for (const ref of manifest.provenance) ref.verified = false;
			return finish(
				"manifest",
				await deps.ledger.record(
					{ manifest, origin: BuildOrigin.MANIFEST },
					actx,
				),
			);
		},

		async attestation(input, ctx) {
			const request: AttestationInput = {
				bindle: input.bindle,
				statement: input.statement,
				bundle: input.bundle,
				publisherToken: input.publisherToken,
			};
			return finish(
				"attestation",
				await fromAttestation(request, BuildOrigin.ATTESTATION, ctx),
			);
		},

		async poll(input, ctx) {
			const source = (await deps.sources.list()).find(
				(item) => item.name === input.source,
			);
			const principal = await publisherPrincipal(
				deps,
				source?.bindle ?? "",
				input.publisherToken,
				ctx,
			);
			const polled = principal.ok
				? await deps.sources.poll(input.source, {
						...ctx,
						principal: principal.value,
					})
				: principal;
			if (polled.ok) emit(INGEST_METRIC.accepted, { path: "poll" });
			else
				emit(INGEST_METRIC.refused, {
					path: "poll",
					code: polled.reasons[0]?.code ?? "",
				});
			return polled;
		},

		async cdevent(input, ctx) {
			const event = parseArtifactCdEvent(input.body);
			if (!event.ok) {
				emit(INGEST_METRIC.refused, {
					path: "cdevent",
					code: event.reasons[0]?.code ?? "",
				});
				return event;
			}
			const sources = await deps.sources.list();
			const scheduledPolls = sourcesForPurl(
				event.value.purl,
				sources,
				deps.registrySources,
			);
			if (scheduledPolls.length > 0) {
				await deps.sources.schedule(scheduledPolls, ctx);
				emit(
					INGEST_METRIC.pollsScheduled,
					{ path: "cdevent" },
					scheduledPolls.length,
				);
			}
			const carried = event.value.attestation;
			const attestationError = event.value.attestationError;
			if (!carried && attestationError === undefined)
				return { ok: true, value: { scheduledPolls } };
			const trigger = reason(
				INGEST_REASON.unverifiedTrigger,
				`CDEvent ${event.value.id} carried an attestation that did not verify; polls scheduled: ${scheduledPolls.join(", ") || "none"}`,
				"the scheduled polls read the source; fix the attestation to create builds from the event",
				event.value.subjectId,
			);
			if (!carried) {
				const refusal = reason(
					INGEST_REASON.attestationInvalid,
					attestationError ?? "the carried attestation could not be read",
					"base64-encode the statement and bundle in the carried attestation",
					CDEVENT_ATTESTATION_KEY,
				);
				emit(INGEST_METRIC.refused, {
					path: "cdevent",
					code: refusal.code,
				});
				return { ok: false, reasons: [trigger, refusal] };
			}
			const bindles = unique(
				sources
					.filter((source) => scheduledPolls.includes(source.name))
					.map((source) => source.bindle),
			);
			const bindle =
				carried.bindle !== ""
					? carried.bindle
					: bindles.length === 1
						? (bindles[0] ?? "")
						: "";
			if (bindle === "")
				return {
					ok: false,
					reasons: [
						trigger,
						reason(
							INGEST_REASON.attestationInvalid,
							"the attestation names no Bindle",
							"set bindle in the carried attestation",
							"",
						),
					],
				};
			const recorded = finish(
				"cdevent",
				await fromAttestation(
					{
						bindle,
						statement: carried.statement,
						bundle: carried.bundle,
						publisherToken: undefined,
					},
					BuildOrigin.CDEVENT,
					ctx,
				),
			);
			if (!recorded.ok)
				return { ok: false, reasons: [trigger, ...recorded.reasons] };
			return { ok: true, value: { build: recorded.value, scheduledPolls } };
		},
	};
}
