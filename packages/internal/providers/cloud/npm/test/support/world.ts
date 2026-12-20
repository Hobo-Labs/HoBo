import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
	HttpTransport,
	JsonValue,
	ResolveRequest,
	TransportRequest,
	TransportResponse,
} from "@hobo/core";
import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type ChaosInjection,
	type ChaosTransport,
	chaosTransport,
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { expect } from "vitest";
import {
	NPM_PACKAGE_VERSION_PRODUCT_ID,
	type NpmResolverOptions,
} from "../../src/index.js";

export const NAME = "@hobo-fixtures/widget";
export const TOKEN = "npm_fixtureRegistryToken0123456789";
export const ID_TOKEN =
	"eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJucG06cmVnaXN0cnkubnBtanMub3JnIn0.c2lnbmF0dXJl";
export const EXPIRED_ID_TOKEN = "eyJhbGciOiJub25lIn0.eyJleHAiOjF9.c2ln";
export const PUBLISH_TOKEN = "npm_shortLivedPublishToken9876543210";
export const VERDACCIO_BASE = "https://npm.internal.example:4873/registry";

export function fixture(name: string): Uint8Array {
	return new Uint8Array(
		readFileSync(new URL(`../fixtures/${name}`, import.meta.url)),
	);
}

export function digestOf(bytes: Uint8Array): string {
	return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export const TARBALL = fixture("widget-1.2.3.tgz");
export const TAMPERED = fixture("widget-1.2.3-tampered.tgz");
export const UNSCOPED_NAME = "hobo-fixtures-widget";
export const UNSCOPED_TARBALL = fixture("unscoped-widget-1.2.3.tgz");

export function memoryStore(...blobs: Uint8Array[]) {
	const map = new Map(blobs.map((bytes) => [digestOf(bytes), bytes]));
	return {
		map,
		async get(digest: string) {
			return map.get(digest);
		},
	};
}

const PACT_PATH = fileURLToPath(
	new URL("../../contracts/provider-npm-registry.pact.json", import.meta.url),
);

interface QueriedInteraction {
	readonly request: { readonly path: string; readonly query?: string };
}

function withQueryInPath(document: PactDocument, raw: string): PactDocument {
	const recorded: { interactions: readonly QueriedInteraction[] } =
		JSON.parse(raw);
	return {
		...document,
		interactions: document.interactions.map((interaction, index) => {
			const query = recorded.interactions[index]?.request.query;
			return query === undefined
				? interaction
				: {
						...interaction,
						request: {
							...interaction.request,
							path: `${interaction.request.path}?${query}`,
						},
					};
		}),
	};
}

const PACT_TEXT = readFileSync(PACT_PATH, "utf8");

export const NPM_PACT: PactDocument = withQueryInPath(
	parsePactDocument(JSON.parse(PACT_TEXT), PACT_PATH),
	PACT_TEXT,
);

export function recordedResponse(description: string): TransportResponse {
	const found = NPM_PACT.interactions.find(
		(interaction) => interaction.description === description,
	);
	if (found === undefined)
		throw new Error(`the npm pact no longer records "${description}"`);
	return {
		status: found.response.status,
		headers: { ...found.response.headers },
		body: JSON.stringify(found.response.body),
	};
}

const GET = `GET /${NAME}`;
const UNCACHED = `GET /${NAME}?write=true`;
const PUBLISH = `PUT /${NAME}`;
const STABLE = `PUT /-/package/${NAME}/dist-tags/stable`;
const SCOPED_EXCHANGE = `POST /-/npm/v1/oidc/token/exchange/package/${NAME.replace("/", "%2f")}`;
const UNSCOPED_EXCHANGE = `POST /-/npm/v1/oidc/token/exchange/package/${UNSCOPED_NAME}`;
const UNSCOPED_GET = `GET /${UNSCOPED_NAME}`;
const UNSCOPED_UNCACHED = `GET /${UNSCOPED_NAME}?write=true`;
const UNSCOPED_PUBLISH = `PUT /${UNSCOPED_NAME}`;
const VERDACCIO_GET = `GET /registry/${NAME}`;
const VERDACCIO_UNCACHED = `GET /registry/${NAME}?write=true`;
const VERDACCIO_PUBLISH = `PUT /registry/${NAME}`;

export const NPM_INTERACTIONS = {
	neverPublished: "observe a package that has never been published",
	publish: "publish version 1.2.3 with an explicit dist-tag",
	published: "observe the published version and its dist-tags",
	promote: "move the stable dist-tag to 1.2.3 (promotion)",
	exchange:
		"exchange a CI OIDC ID token for a short-lived publish token (trusted publishing, npmjs only, unscoped names)",
	uncachedLatest:
		"read the writable packument uncached (before deprecating, and to confirm any mutation)",
	deprecate: "deprecate version 1.2.3 (delete; unpublish is refused by policy)",
	unscopedPublished:
		"observe an unscoped package with the exchanged short-lived publish token",
	revoked:
		"publish refused: the token is invalid or lacks publish rights (401 Basic, Bearer challenge)",
	otp: "publish refused: the account enforces 2FA on writes (401 OTP challenge)",
	publishedOver:
		"publish refused: the version already exists (403 cannot publish over)",
	publishedOverLatest:
		"publish refused with the latest dist-tag: the version already exists (403 cannot publish over)",
	whollyUnpublished: "observe a package unpublished in its entirety",
	stableBehind: "observe 1.2.3 tagged candidate while stable still names 1.2.2",
	only124: "observe 1.2.4 holding every dist-tag",
	beside124: "observe 1.2.3 and 1.2.4 after 1.2.3 was published beside them",
	tampered: "observe 1.2.3 published with other bytes",
	tamperedNoShasum: "observe 1.2.3 published with other bytes and no shasum",
	weakIntegrity: "observe 1.2.3 whose integrity names no strong hash",
	shasumMismatch: "observe 1.2.3 whose shasum disagrees with its integrity",
	previouslyUnpublished:
		"observe 1.2.4 after 1.2.3 was published and unpublished",
	unpublishedOther:
		"observe a package unpublished in its entirety that never held 1.2.3",
	latestOnly: "observe 1.2.3 tagged latest only",
	deprecated: "observe the deprecated version",
	anonymous: "observe a public package without credentials",
	readRefused:
		"observe refused: the token is invalid (401 Basic, Bearer challenge)",
	uncachedAbsent:
		"read the writable packument uncached before the version exists",
	uncachedPublished: "confirm the publish of 1.2.3 tagged candidate uncached",
	uncachedProvenance:
		"confirm the publish of 1.2.3 and its provenance attestation uncached",
	uncachedPromoted: "confirm the stable dist-tag names 1.2.3 uncached",
	uncachedBeside124: "confirm 1.2.3 published beside 1.2.4 uncached",
	uncachedBeside124Promoted:
		"confirm the stable dist-tag moved to 1.2.3 beside 1.2.4 uncached",
	uncachedTampered: "read 1.2.3 published with other bytes uncached",
	uncachedDeprecated: "confirm the deprecation of 1.2.3 uncached",
	uncachedDeprecatedCustom:
		"confirm the deprecation of 1.2.3 with the desired message uncached",
	publishProvenance:
		"publish version 1.2.3 with its Sigstore provenance bundle",
	deprecateCustom: "deprecate version 1.2.3 with the desired message",
	exchangeDenied:
		"exchange refused: no trusted publisher matches the CI OIDC ID token",
	exchangeExpired:
		"exchange refused: the CI OIDC ID token has expired (scoped name, encoded)",
	scopedExchange:
		"exchange a CI OIDC ID token for a scoped package's publish token (encoded name)",
	scopedNeverPublished:
		"observe a scoped package that has never been published, with the exchanged token",
	scopedPublish: "publish scoped version 1.2.3 with the exchanged token",
	scopedUncachedPublished:
		"confirm the scoped publish with the exchanged token uncached",
	unscopedNeverPublished:
		"observe an unscoped package that has never been published, with the exchanged token",
	unscopedPublish: "publish unscoped version 1.2.3 with the exchanged token",
	unscopedUncachedPublished:
		"confirm the unscoped publish with the exchanged token uncached",
	verdaccioNeverPublished:
		"observe a package that has never been published on a Verdaccio origin with a base path",
	verdaccioPublish:
		"publish version 1.2.3 to a Verdaccio origin with a base path",
	verdaccioUncachedPublished:
		"confirm the publish on a Verdaccio origin with a base path uncached",
	releasePublish:
		"publish the signed release candidate tagged alpha with the exchanged token",
	releaseUncached:
		"confirm the signed release candidate tagged alpha with the exchanged token uncached",
	releaseObserved:
		"observe the signed release candidate tagged alpha with the exchanged token",
	releasePublic:
		"observe the signed release candidate tagged alpha without credentials",
} as const;

const I = NPM_INTERACTIONS;

type Answers = Readonly<Record<string, string>>;

function lifecycle(
	initial: string,
	answers: Readonly<Record<string, Answers>>,
	transitions: Readonly<Record<string, string>> = {},
): PactLifecycle {
	return {
		initial,
		created: Object.values(transitions)[0] ?? initial,
		creates: [PUBLISH, UNSCOPED_PUBLISH, VERDACCIO_PUBLISH].filter(
			(selector) => selector in transitions,
		),
		identity: "client-supplied",
		answers,
		transitions,
	};
}

const ABSENT = {
	[GET]: I.neverPublished,
	[UNCACHED]: I.uncachedAbsent,
	[PUBLISH]: I.publish,
};
const PUBLISHED = {
	[GET]: I.published,
	[UNCACHED]: I.uncachedPublished,
	[STABLE]: I.promote,
};
const PROMOTED = { [UNCACHED]: I.uncachedPromoted };
const BEHIND_CDN = {
	[GET]: I.neverPublished,
	[PUBLISH]: I.publishedOver,
	[UNCACHED]: I.uncachedPublished,
};

export const NPM_SCENARIOS = {
	fresh: lifecycle(
		"absent",
		{ absent: ABSENT, published: PUBLISHED, promoted: PROMOTED },
		{ [PUBLISH]: "published", [STABLE]: "promoted" },
	),
	freshBehindCdn: lifecycle(
		"absent",
		{ absent: ABSENT, "published-behind-cdn": BEHIND_CDN },
		{ [PUBLISH]: "published-behind-cdn" },
	),
	publishedBehindCdn: lifecycle("published-behind-cdn", {
		"published-behind-cdn": BEHIND_CDN,
	}),
	tamperedBehindCdn: lifecycle("tampered-behind-cdn", {
		"tampered-behind-cdn": {
			[GET]: I.neverPublished,
			[PUBLISH]: I.publishedOver,
			[UNCACHED]: I.uncachedTampered,
		},
	}),
	latestBehindCdn: lifecycle("latest-behind-cdn", {
		"latest-behind-cdn": {
			[GET]: I.neverPublished,
			[PUBLISH]: I.publishedOverLatest,
			[UNCACHED]: I.uncachedLatest,
		},
	}),
	invisiblePublish: lifecycle("absent", { absent: ABSENT }),
	revoked: lifecycle("absent", {
		absent: { ...ABSENT, [PUBLISH]: I.revoked },
	}),
	otp: lifecycle("absent", { absent: { ...ABSENT, [PUBLISH]: I.otp } }),
	provenance: lifecycle(
		"absent",
		{
			absent: { ...ABSENT, [PUBLISH]: I.publishProvenance },
			"published-with-provenance": { [UNCACHED]: I.uncachedProvenance },
		},
		{ [PUBLISH]: "published-with-provenance" },
	),
	published: lifecycle(
		"published",
		{ published: PUBLISHED, promoted: PROMOTED },
		{ [STABLE]: "promoted" },
	),
	stableBehind: lifecycle(
		"stable-behind",
		{
			"stable-behind": { [GET]: I.stableBehind, [STABLE]: I.promote },
			promoted: PROMOTED,
		},
		{ [STABLE]: "promoted" },
	),
	only124: lifecycle(
		"only-124",
		{
			"only-124": { [GET]: I.only124, [PUBLISH]: I.publish },
			"beside-124": {
				[GET]: I.beside124,
				[UNCACHED]: I.uncachedBeside124,
				[STABLE]: I.promote,
			},
			"beside-124-promoted": { [UNCACHED]: I.uncachedBeside124Promoted },
		},
		{ [PUBLISH]: "beside-124", [STABLE]: "beside-124-promoted" },
	),
	tampered: lifecycle("tampered", {
		tampered: { [GET]: I.tampered, [UNCACHED]: I.uncachedTampered },
	}),
	tamperedNoShasum: lifecycle("tampered", {
		tampered: { [GET]: I.tamperedNoShasum },
	}),
	weakIntegrity: lifecycle("weak", { weak: { [GET]: I.weakIntegrity } }),
	shasumMismatch: lifecycle("mismatch", {
		mismatch: { [GET]: I.shasumMismatch },
	}),
	previouslyUnpublished: lifecycle("unpublished", {
		unpublished: { [GET]: I.previouslyUnpublished },
	}),
	whollyUnpublished: lifecycle("unpublished", {
		unpublished: { [GET]: I.whollyUnpublished },
	}),
	unpublishedOther: lifecycle(
		"unpublished",
		{
			unpublished: {
				[GET]: I.unpublishedOther,
				[PUBLISH]: I.publish,
			},
			published: PUBLISHED,
		},
		{ [PUBLISH]: "published" },
	),
	latestOnly: lifecycle(
		"latest-only",
		{
			"latest-only": {
				[GET]: I.latestOnly,
				[UNCACHED]: I.uncachedLatest,
				[PUBLISH]: I.deprecate,
			},
			deprecated: { [GET]: I.deprecated, [UNCACHED]: I.uncachedDeprecated },
		},
		{ [PUBLISH]: "deprecated" },
	),
	latestOnlyCustomMessage: lifecycle(
		"latest-only",
		{
			"latest-only": {
				[UNCACHED]: I.uncachedLatest,
				[PUBLISH]: I.deprecateCustom,
			},
			deprecated: { [UNCACHED]: I.uncachedDeprecatedCustom },
		},
		{ [PUBLISH]: "deprecated" },
	),
	anonymous: lifecycle("public", { public: { [GET]: I.anonymous } }),
	readRefused: lifecycle("revoked", { revoked: { [GET]: I.readRefused } }),
	oidcUnscoped: lifecycle(
		"absent",
		{
			absent: {
				[UNSCOPED_EXCHANGE]: I.exchange,
				[UNSCOPED_GET]: I.unscopedNeverPublished,
				[UNSCOPED_PUBLISH]: I.unscopedPublish,
			},
			published: {
				[UNSCOPED_EXCHANGE]: I.exchange,
				[UNSCOPED_UNCACHED]: I.unscopedUncachedPublished,
			},
		},
		{ [UNSCOPED_PUBLISH]: "published" },
	),
	oidcUnscopedPublished: lifecycle("published", {
		published: {
			[UNSCOPED_EXCHANGE]: I.exchange,
			[UNSCOPED_GET]: I.unscopedPublished,
		},
	}),
	oidcDenied: lifecycle("untrusted", {
		untrusted: { [UNSCOPED_EXCHANGE]: I.exchangeDenied },
	}),
	oidcExpired: lifecycle("trusted", {
		trusted: { [SCOPED_EXCHANGE]: I.exchangeExpired },
	}),
	oidcScoped: lifecycle(
		"absent",
		{
			absent: {
				[SCOPED_EXCHANGE]: I.scopedExchange,
				[GET]: I.scopedNeverPublished,
				[PUBLISH]: I.scopedPublish,
			},
			published: { [UNCACHED]: I.scopedUncachedPublished },
		},
		{ [PUBLISH]: "published" },
	),
	verdaccio: lifecycle(
		"absent",
		{
			absent: {
				[VERDACCIO_GET]: I.verdaccioNeverPublished,
				[VERDACCIO_PUBLISH]: I.verdaccioPublish,
			},
			published: { [VERDACCIO_UNCACHED]: I.verdaccioUncachedPublished },
		},
		{ [VERDACCIO_PUBLISH]: "published" },
	),
	releaseCandidate: lifecycle(
		"absent",
		{
			absent: {
				[SCOPED_EXCHANGE]: I.scopedExchange,
				[GET]: I.scopedNeverPublished,
				[PUBLISH]: I.releasePublish,
			},
			released: {
				[SCOPED_EXCHANGE]: I.scopedExchange,
				[GET]: I.releaseObserved,
				[UNCACHED]: I.releaseUncached,
			},
		},
		{ [PUBLISH]: "released" },
	),
	releasePublic: lifecycle("released", {
		released: { [GET]: I.releasePublic },
	}),
} satisfies Readonly<Record<string, PactLifecycle>>;

export type NpmScenario = keyof typeof NPM_SCENARIOS;

export type ReplyAfterServe =
	| { readonly kind: "lost" }
	| { readonly kind: "replaced"; readonly response: TransportResponse };

export interface WorldPlan {
	readonly faults?: readonly ChaosInjection[];
	readonly afterServe?: Readonly<Record<number, ReplyAfterServe>>;
}

export interface RegistryWorld {
	readonly transport: HttpTransport;
	readonly requests: readonly TransportRequest[];
	readonly pact: PactWorld;
	readonly chaos: ChaosTransport;
	readonly state: () => string;
	readonly mutations: () => number;
}

const opened: {
	world: RegistryWorld;
	faults: number;
	replies: number;
	replaced: () => number;
}[] = [];

export function registryWorld(
	scenario: NpmScenario = "fresh",
	plan: WorldPlan = {},
): RegistryWorld {
	const pact = pactBackedTransport(NPM_PACT, {
		lifecycle: NPM_SCENARIOS[scenario],
	});
	let replaced = 0;
	const afterServe: HttpTransport = async (request) => {
		const reply = plan.afterServe?.[pact.calls.length];
		const served = await pact.transport(request);
		if (reply === undefined) return served;
		replaced += 1;
		if (reply.kind === "lost") throw new Error("ETIMEDOUT");
		return reply.response;
	};
	const chaos = chaosTransport(afterServe, plan.faults ?? []);
	const world: RegistryWorld = {
		transport: chaos.transport,
		get requests() {
			return chaos.calls;
		},
		pact,
		chaos,
		state: () => pact.state(),
		mutations: () =>
			chaos.calls.filter(
				(request) =>
					request.method !== "GET" &&
					!request.url.includes("/-/npm/v1/oidc/token/exchange/"),
			).length,
	};
	opened.push({
		world,
		faults: plan.faults?.length ?? 0,
		replies: Object.keys(plan.afterServe ?? {}).length,
		replaced: () => replaced,
	});
	return world;
}

export function verifyRegistryWorldsHonouredPact(): void {
	for (const { world, faults, replies, replaced } of opened.splice(0)) {
		expect(world.pact.countUnmatched()).toBe(0);
		expect(world.pact.fidelityViolations()).toEqual([]);
		expect(world.chaos.fired).toHaveLength(faults);
		expect(replaced()).toBe(replies);
	}
}

export function options(
	store: { get(digest: string): Promise<Uint8Array | undefined> },
	overrides: Partial<NpmResolverOptions> = {},
): NpmResolverOptions {
	return {
		registry: { kind: "npmjs" },
		auth: "token",
		resolveCredential: async () => TOKEN,
		artifacts: store,
		...overrides,
	};
}

export type DesiredOverrides = Readonly<Record<string, JsonValue | undefined>>;

export function request(
	overrides: DesiredOverrides = {},
	physicalId?: string,
): ResolveRequest {
	const desired: Record<string, JsonValue> = Object.create(null);
	const merged = {
		registry: "https://registry.npmjs.org",
		packageName: NAME,
		version: "1.2.3",
		distTag: "candidate",
		artifactDigest: digestOf(TARBALL),
		...overrides,
	};
	for (const [key, value] of Object.entries(merged))
		if (value !== undefined) desired[key] = value;
	return {
		ref: {
			slot: "service",
			productId: NPM_PACKAGE_VERSION_PRODUCT_ID,
			logicalId: "widget",
			...(physicalId ? { physicalId } : undefined),
		},
		desired,
		credentialRef: "vault://cd/npm/publish",
	};
}
