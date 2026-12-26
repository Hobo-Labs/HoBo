// HTTP_INDEX subscriptions: a JSON list of `{version, url, digest}` (bare
// array, or `{items: [...]}`), optionally with `commit`, `createdAt`, `size`
// and `mediaType`. Entries with a non-sha256 digest, a non-https URL or URL
// credentials are dropped: the index is read, never trusted blindly.
import { create, equals } from "@bufbuild/protobuf";
import type { HttpTransport, JsonValue, TransportResponse } from "@hobo/core";
import {
	ArtifactKind,
	ArtifactRefSchema,
	SelectionStrategy,
	SubscriptionKind,
	type SubscriptionRecord,
} from "../../_generated/cd_pb.js";
import type { CdContext, CredentialResolver, Outcome } from "../../ports.js";
import { credentialHeaders, fetchSource, upstreamInvalid } from "../http.js";
import {
	field,
	isDigest,
	isList,
	isNumeric,
	latin1Bytes,
	list,
	parseJson,
	sha256Digest,
	text,
} from "../json.js";
import { refuse, SOURCE_REASON } from "../reasons.js";
import type { AttestingDriver } from "../types.js";
import { type Candidate, toDiscovery } from "./common.js";
import {
	createHttpsResolution,
	type HttpIndexResolution,
	pinnedIndexTransport,
} from "./https-resolution.js";
import { approvedEndpoint } from "./https-transport.js";
import { attestationOf } from "./oci.js";

export const INDEX_SIGNATURE_SUFFIX = ".sigstore.json";
const COMMIT = /^[0-9a-f]{7,64}$/;

export function safeHttpsUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return (
			url.protocol === "https:" &&
			url.username === "" &&
			url.password === "" &&
			!url.search &&
			!url.hash
		);
	} catch {
		return false;
	}
}

function digestsOf(body: string): readonly string[] {
	const binary = latin1Bytes(body);
	return [
		sha256Digest(new TextEncoder().encode(body)),
		...(binary ? [sha256Digest(binary)] : []),
	];
}

function entriesOf(
	document: JsonValue | undefined,
): readonly JsonValue[] | undefined {
	if (isList(document)) return document;
	const items = list(document, "items");
	return isList(field(document, "items")) ? items : undefined;
}

export function createHttpIndexDriver(
	d: Readonly<
		{ credentials?: CredentialResolver } & (
			| { http: HttpTransport; httpIndexResolution?: HttpIndexResolution }
			| { http?: HttpTransport; httpIndexResolution: HttpIndexResolution }
		)
	>,
): AttestingDriver {
	const policy = d.httpIndexResolution;
	const approvedPaths = policy ? [...policy.approvedPaths] : [];
	async function read(
		input: Readonly<{
			url: string;
			credentialRef: string;
			accept: readonly number[];
			signal: AbortSignal;
		}>,
		ctx: CdContext,
	): Promise<Outcome<TransportResponse>> {
		const endpoint = policy
			? approvedEndpoint(input.url, approvedPaths, policy.privateOrigins)
			: undefined;
		if (!safeHttpsUrl(input.url) || (policy && !endpoint))
			return upstreamInvalid(
				"HTTP index",
				"An approved HTTPS index is required",
			);
		const auth = await credentialHeaders(d.credentials, input.credentialRef);
		if (!auth.ok) return auth;
		const transport =
			policy && endpoint
				? pinnedIndexTransport(policy, endpoint, input.signal)
				: d.http;
		if (!transport)
			return upstreamInvalid("HTTP index", "An HTTPS transport is required");
		return fetchSource(
			transport,
			{
				url: input.url,
				accept: input.accept,
				headers: { ...auth.value, accept: "application/json" },
			},
			ctx.now(),
		);
	}
	function candidatesOf(
		entries: readonly JsonValue[],
		subscription: SubscriptionRecord,
	): readonly Candidate[] {
		const candidates: Candidate[] = [];
		for (const entry of entries) {
			const version = text(entry, "version");
			const url = text(entry, "url");
			const digest = text(entry, "digest");
			if (
				!version ||
				!url ||
				!digest ||
				!isDigest(digest) ||
				!safeHttpsUrl(url)
			)
				continue;
			const createdAt = text(entry, "createdAt");
			const newest = subscription.selection === SelectionStrategy.NEWEST_BUILD;
			if (newest && (!createdAt || Number.isNaN(Date.parse(createdAt))))
				continue;
			const size = field(entry, "size");
			if (
				policy &&
				(!approvedEndpoint(url, approvedPaths, policy.privateOrigins) ||
					!isNumeric(size) ||
					!Number.isSafeInteger(size) ||
					size < 0 ||
					!text(entry, "mediaType"))
			)
				continue;
			const commit = text(entry, "commit");
			const artifact = create(ArtifactRefSchema, {
				name: subscription.artifactName || subscription.name,
				kind: subscription.artifactKind || ArtifactKind.STATIC_ASSETS,
				digest,
				coordinate: url,
				mediaType: text(entry, "mediaType") ?? "",
				ecosystem: "http",
				sizeBytes:
					isNumeric(size) && Number.isSafeInteger(size) && size >= 0
						? BigInt(size)
						: 0n,
			});
			const rank =
				newest && createdAt
					? `${new Date(createdAt).toISOString()}\u0000${version}`
					: version;
			candidates.push(
				commit && COMMIT.test(commit)
					? { version, rank, artifact, commit }
					: { version, rank, artifact },
			);
		}
		return candidates;
	}
	const driver: AttestingDriver = {
		kind: SubscriptionKind.HTTP_INDEX,
		async discover(input, ctx) {
			const { subscription } = input;
			const response = await read(
				{
					url: subscription.locator,
					credentialRef: subscription.credentialRef,
					accept: [304],
					signal: input.signal,
				},
				ctx,
			);
			if (!response.ok) return response;
			if (response.value.status === 304)
				return {
					ok: true,
					value: { artifacts: [], cursor: input.cursor ?? "" },
				};
			if (response.value.status !== 200)
				return upstreamInvalid(
					subscription.locator,
					"A complete index response is required",
				);
			const entries = entriesOf(parseJson(response.value.body));
			if (!entries)
				return upstreamInvalid(
					subscription.locator,
					"index is not a JSON list or {items: [...]}",
				);
			return toDiscovery(input, candidatesOf(entries, subscription), ctx);
		},
		async attestations({ subscription, artifact: record, signal }, ctx) {
			const { locator, credentialRef } = subscription;
			if (subscription.selection === SelectionStrategy.NEWEST_BUILD)
				return refuse(
					SOURCE_REASON.provenanceMissing,
					`${subscription.name} orders a signed index by createdAt, which can change without the signed version changing`,
					"select versions with SEMVER or LEXICAL",
					subscription.name,
				);
			const fetched = await read(
				{ url: locator, credentialRef, accept: [], signal },
				ctx,
			);
			if (!fetched.ok) return fetched;
			const artifact = record.artifact;
			const listed =
				artifact &&
				candidatesOf(
					entriesOf(parseJson(fetched.value.body)) ?? [],
					subscription,
				).some(
					(item) =>
						item.version === record.version &&
						(item.commit ?? "") === record.commit &&
						equals(ArtifactRefSchema, item.artifact, artifact),
				);
			if (!artifact || !listed)
				return upstreamInvalid(
					locator,
					`the index stopped listing ${record.version} as it was discovered`,
				);
			const signature = await read(
				{
					url: `${locator}${INDEX_SIGNATURE_SUFFIX}`,
					credentialRef,
					accept: [404],
					signal,
				},
				ctx,
			);
			if (!signature.ok) return signature;
			if (signature.value.status === 404)
				return refuse(
					SOURCE_REASON.provenanceMissing,
					`${locator} has no signature beside it`,
					`publish the index's Sigstore bundle at ${locator}${INDEX_SIGNATURE_SUFFIX}; the next poll reads it`,
					artifact.name,
				);
			const { body } = signature.value;
			const bundle = latin1Bytes(body) ?? new TextEncoder().encode(body);
			const material = attestationOf(bundle, "sigstore.bundle") ?? {
				statement: bundle,
				bundle,
			};
			const name = locator.slice(locator.lastIndexOf("/") + 1);
			const served = digestsOf(fetched.value.body);
			const attested = list(
				parseJson(new TextDecoder().decode(material.statement)),
				"subject",
			)
				.filter((subject) => text(subject, "name") === name)
				.map((subject) => `sha256:${text(field(subject, "digest"), "sha256")}`);
			const digest =
				attested.length > 0
					? served.find((item) => attested.includes(item))
					: served[0];
			if (!digest)
				return upstreamInvalid(
					locator,
					"the index is not the one its signature covers; it was changed after signing, or a publication is still in progress",
				);
			return {
				ok: true,
				value: [
					{
						...material,
						subjects: [
							artifact,
							create(ArtifactRefSchema, { name, digest, coordinate: locator }),
						],
					},
				],
			};
		},
	};
	return policy
		? { ...driver, resolution: createHttpsResolution(policy, d.credentials) }
		: driver;
}
