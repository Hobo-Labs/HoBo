/**
 * Direct DigitalOcean API v2 resource resolvers — the default deployment path.
 *
 * Why this module exists: a provider package that publishes an allocatable Yard
 * catalog and ships no `ResourceResolver` fails closed on every deploy. These
 * resolvers close that gap the way the Cloudflare, GCP and AWS ones do: a
 * `ResourceResolver` per product, talking to `api.digitalocean.com/v2` over an
 * injected, guarded transport, with no IaC engine and no state file in the
 * middle.
 *
 * The property that makes that safe is **convergence**. DigitalOcean's v2
 * collections are keyed by a server-assigned `id`, not by the name the caller
 * chose, so "does my resource already exist" is a *listing* question rather
 * than a GET. Every `reconcile()` here therefore pages the collection — under a
 * bounded page budget, never an unbounded loop — looking for the
 * deterministically-named record *before* it creates anything, then applies
 * only the mutable deltas. Running it twice yields the same `physicalId`,
 * exactly one resource, and exactly one create call, which is what makes a
 * crashed half-apply safe to re-run instead of something an operator
 * reconciles by hand. `delete()` treats "already gone" as success for the same
 * reason. `"replace"` is never emitted: replacing a database or a Droplet
 * destroys data, so drift on an immutable field (region, engine, image) is
 * reported as a diagnostic and left for a human.
 *
 * A name that matches more than one record is refused rather than resolved.
 * DigitalOcean does not enforce name uniqueness on Droplets or Load Balancers,
 * and picking "the first one" would make `physicalId` depend on listing order —
 * which is exactly how a reconcile starts silently managing somebody else's
 * resource.
 *
 * Provisioning is asynchronous and this module says so rather than reporting a
 * `create` as ready. A database comes back `status: "creating"`, an app comes
 * back with no `live_url` and a Droplet comes back `status: "new"`; each of
 * those lands in `diagnostics` as *accepted, not confirmed*. There is no
 * polling here at all: a resolver that blocks a deploy on a provider's
 * provisioning clock is worse than one that reports the truth and lets the
 * caller decide.
 *
 * A product with no convergent path ships **no resolver** rather than a
 * plausible one — see {@link DIGITALOCEAN_UNRESOLVED_PRODUCT_IDS}, which names
 * each one and why. A resolver that duplicates a resource on every retry is
 * worse than an absent one.
 *
 * Credentials are locators, never material. A resolver is constructed with an
 * injected `resolveCredential(ref)`; `ResolveRequest.credentialRef` must be a
 * `scheme://…` locator — the grammar core's `parseResolveRequest` enforces —
 * and a value that looks like the personal access token itself is refused,
 * because a raw token in a request record is a token in the event log. The
 * token reaches exactly one place: the `authorization` header. It is never
 * logged, never put in `outputs`, and DigitalOcean's error text is redacted
 * before it reaches a message.
 *
 * Determinism: no clock, no randomness, no environment reads.
 *
 * HONEST SCOPE (also in the README):
 *   - These resolvers are exercised against an *injected fake* transport
 *     modelling a DigitalOcean team. Nothing in this package proves a live
 *     deploy: that additionally needs a real token, real network egress, and a
 *     real DigitalOcean account, none of which a unit test supplies.
 *   - The endpoint paths, request bodies and response field names below are
 *     written from DigitalOcean's published API reference. They have not been
 *     replayed against the running service, so a field DigitalOcean has since
 *     renamed would fail at deploy time, not here.
 *   - Coverage is a slice of each product's API — enough to allocate, observe,
 *     converge and remove — and explicitly not the whole surface.
 *   - The `productId` strings are read off the `./slots.js` factories, so the
 *     registry and the Yard catalog cannot drift apart. Whether a matching
 *     Resource Definition is registered is still checked at resolution time
 *     (`YARD_BINDING_PRODUCT_UNKNOWN`), not here.
 */

import { type AwsCredentials, signAwsRequest } from "@hobo/aws-sigv4";
import {
	type AuthorizedCall,
	claimOwnership,
	createResolverRegistry,
	type HttpTransport,
	type MutationAuthority,
	type OwnedResource,
	RESOLVER_CONTRACT,
	type ResolveOutcome,
	type ResolveRequest,
	type ResolverAction,
	ResolverError,
	type ResourceResolver,
	resourceOwnerMark,
	type SlotBinding,
	type TransportResponse,
} from "@hobo/core";
import {
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import {
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";
import { compareCodeUnits } from "@hobo/core/order";
import {
	createProviderRedactor,
	LONG_TOKEN_RUN_PROFILE,
	type ProviderRedactionProfile,
} from "@hobo/redaction";
import { DIGITALOCEAN_PROVIDER_TARGET } from "./options.js";
import {
	appPlatform,
	blockStorage,
	droplet,
	functions,
	kubernetesCluster,
	loadBalancer,
	managed,
	managedValkey,
	spaces,
} from "./slots.js";
import {
	DIGITALOCEAN_MAX_RESPONSE_BYTES,
	DIGITALOCEAN_MAX_TIMEOUT_MS,
	digitaloceanApiUrl,
	functionsUrl,
	guardedDigitalOceanTransport,
	guardedFunctionsTransport,
	guardedSpacesTransport,
	spacesUrl,
} from "./transport.js";

// ---------------------------------------------------------------------------
// Product ids — read off the slot factories so the registry cannot drift from
// the catalog it is supposed to serve.
// ---------------------------------------------------------------------------

function productIdOf(binding: SlotBinding, factory: string): string {
	const { productId } = binding;
	if (productId === undefined) {
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`slot factory ${factory}() emitted a binding without a productId, so no resolver can be keyed to it`,
		);
	}
	return productId;
}

export const DIGITALOCEAN_APP_SERVICE_PRODUCT_ID = productIdOf(
	appPlatform.service(),
	"appPlatform.service",
);
export const DIGITALOCEAN_APP_STATIC_SITE_PRODUCT_ID = productIdOf(
	appPlatform.staticSite(),
	"appPlatform.staticSite",
);
export const DIGITALOCEAN_APP_WORKER_PRODUCT_ID = productIdOf(
	appPlatform.worker(),
	"appPlatform.worker",
);
export const DIGITALOCEAN_APP_JOB_PRODUCT_ID = productIdOf(
	appPlatform.job(),
	"appPlatform.job",
);
export const DIGITALOCEAN_FUNCTIONS_PRODUCT_ID = productIdOf(
	functions(),
	"functions",
);
export const DIGITALOCEAN_DROPLET_PRODUCT_ID = productIdOf(
	droplet(),
	"droplet",
);
export const DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID = productIdOf(
	loadBalancer(),
	"loadBalancer",
);
export const DIGITALOCEAN_MANAGED_MONGODB_PRODUCT_ID = productIdOf(
	managed.mongodb(),
	"managed.mongodb",
);
export const DIGITALOCEAN_MANAGED_MYSQL_PRODUCT_ID = productIdOf(
	managed.mysql(),
	"managed.mysql",
);
export const DIGITALOCEAN_MANAGED_OPENSEARCH_PRODUCT_ID = productIdOf(
	managed.opensearch(),
	"managed.opensearch",
);
export const DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID = productIdOf(
	managed.postgres(),
	"managed.postgres",
);
export const DIGITALOCEAN_MANAGED_VALKEY_PRODUCT_ID = productIdOf(
	managedValkey(),
	"managedValkey",
);
export const DIGITALOCEAN_SPACES_PRODUCT_ID = productIdOf(spaces(), "spaces");
export const DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID = productIdOf(
	blockStorage(),
	"blockStorage",
);
export const DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID = productIdOf(
	kubernetesCluster(),
	"kubernetesCluster",
);

export const DIGITALOCEAN_VPC_PRODUCT_ID = "digitalocean.vpc/v1";
export const DIGITALOCEAN_FIREWALL_PRODUCT_ID = "digitalocean.firewall/v1";

export const DIGITALOCEAN_NETWORK_PRODUCT_IDS: readonly string[] =
	Object.freeze([
		DIGITALOCEAN_FIREWALL_PRODUCT_ID,
		DIGITALOCEAN_VPC_PRODUCT_ID,
	]);

export const DIGITALOCEAN_RESOLVED_PRODUCT_IDS: readonly string[] =
	Object.freeze(
		[
			DIGITALOCEAN_APP_SERVICE_PRODUCT_ID,
			DIGITALOCEAN_APP_STATIC_SITE_PRODUCT_ID,
			DIGITALOCEAN_DROPLET_PRODUCT_ID,
			DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID,
			DIGITALOCEAN_MANAGED_MONGODB_PRODUCT_ID,
			DIGITALOCEAN_MANAGED_MYSQL_PRODUCT_ID,
			DIGITALOCEAN_MANAGED_OPENSEARCH_PRODUCT_ID,
			DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID,
			DIGITALOCEAN_MANAGED_VALKEY_PRODUCT_ID,
			DIGITALOCEAN_SPACES_PRODUCT_ID,
			DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
			DIGITALOCEAN_APP_WORKER_PRODUCT_ID,
			DIGITALOCEAN_APP_JOB_PRODUCT_ID,
			DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
		].sort(compareCodeUnits),
	);

/**
 * Product ids this package catalogs but does not resolve.
 *
 * Empty. Every product in the DigitalOcean catalog has a convergent path.
 *
 * It is exported anyway, and the tests still assert that resolved + unresolved
 * accounts for the catalog exactly once. The list existing and being empty is a
 * different claim from the list not existing: a product added to `./slots.ts`
 * without a resolver has to be named here, and that is a decision a reviewer
 * sees rather than a gap nobody counted.
 */
export const DIGITALOCEAN_UNRESOLVED_PRODUCT_IDS: readonly string[] =
	Object.freeze([]);

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

/** What a host must supply to build the resolvers. */
export interface DigitalOceanResolverOptions {
	/**
	 * Resolves a credential *locator* to a DigitalOcean personal access token.
	 * Injected so the resolver never holds a secret and never decides where
	 * secrets live.
	 */
	readonly resolveCredential: (ref: string) => Promise<string>;
	/**
	 * How many pages of a collection a lookup may read before it refuses.
	 * Bounded on purpose: an unbounded listing is an unbounded deploy, and a
	 * team with more resources than this budget covers should say so rather
	 * than have the resolver silently conclude "not found" and create a
	 * duplicate. Defaults to {@link DEFAULT_MAX_LIST_PAGES}.
	 */
	readonly maxListPages?: number;
	/**
	 * Resolves a credential *locator* to a Spaces access key pair. Separate
	 * from `resolveCredential` because Spaces is a separate credential: the
	 * control-plane personal access token does not authenticate against
	 * `<region>.digitaloceanspaces.com`, and letting one function serve both
	 * would invite sending the wrong secret to the wrong origin. Required only
	 * to build the Spaces resolver.
	 */
	readonly resolveSpacesCredential?: (ref: string) => Promise<SpacesKeyPair>;
	/**
	 * SigV4 signing clock, injected. Reading `Date.now()` inside the resolver
	 * would make a signed request untestable, which is the same reason the AWS
	 * provider takes one. Required only to build the Spaces resolver.
	 */
	readonly nowMs?: number | (() => number);
}

/** A Spaces access key pair, as the host's custody hands it over. */
export interface SpacesKeyPair {
	readonly accessKeyId: string;
	readonly secretAccessKey: string;
}

/** Twenty pages of 200 records: 4,000 resources before a listing refuses. */
export const DEFAULT_MAX_LIST_PAGES = 20;

/** Records per page requested from a collection endpoint. */
export const PAGE_SIZE = 200;

/**
 * A credential locator, using the same grammar core's `parseResolveRequest`
 * enforces (`scheme://path`, no userinfo). Restated here rather than imported
 * because a resolver must refuse a bad ref even when a caller skipped the parse
 * boundary — and a second grammar would be a second answer.
 */
const CREDENTIAL_REF_PATTERN = /^[a-z][a-z0-9+.-]*:\/\/[^\s@]+$/u;

/**
 * What a DigitalOcean personal access token looks like when someone pastes the
 * value into `credentialRef` by mistake. Refusing this shape is the difference
 * between a locator in the event log and a live token in the event log.
 */
const RAW_CREDENTIAL_PATTERN = /^(?:dop_v1_)?[A-Za-z0-9_-]{32,}$/u;

/**
 * Anything long and token-shaped is scrubbed out of provider error text, on top
 * of the shared shapes (`@hobo/provider-redaction`): a private key, a
 * bearer token, a JWT, connection strings, URL credentials, and secret-named
 * keys short enough to slip under the length rule. The length rule is searched
 * last, so it cannot split a JWT or a key the shared shapes redact whole.
 */
/** The provider's own patterns, on top of the shared ones. */
export const DIGITALOCEAN_REDACTION_PROFILE: ProviderRedactionProfile =
	LONG_TOKEN_RUN_PROFILE;

const redactTokenText = createProviderRedactor(DIGITALOCEAN_REDACTION_PROFILE);

/**
 * Redact provider text before it reaches a message, a diagnostic, or a log.
 * DigitalOcean echoes request context in `message`, and that context has
 * carried resource ids and token fragments before.
 */
export function redactDigitalOceanText(text: string, limit = 400): string {
	return redactTokenText(text, limit);
}

// ---------------------------------------------------------------------------
// Small shared parsers
// ---------------------------------------------------------------------------

export function optionalString(
	record: JsonObject | undefined,
	key: string,
): string | undefined {
	if (record === undefined) return undefined;
	const value = Object.hasOwn(record, key) ? record[key] : undefined;
	return isJsonString(value) && value.trim().length > 0 ? value : undefined;
}

export function optionalBoolean(
	record: JsonObject | undefined,
	key: string,
): boolean | undefined {
	if (record === undefined) return undefined;
	const value = Object.hasOwn(record, key) ? record[key] : undefined;
	return isJsonBoolean(value) ? value : undefined;
}

export function optionalInteger(
	record: JsonObject | undefined,
	key: string,
): number | undefined {
	if (record === undefined) return undefined;
	const value = Object.hasOwn(record, key) ? record[key] : undefined;
	return isJsonNumber(value) && Number.isSafeInteger(value) ? value : undefined;
}

function requestedArtifactDigest(
	context: DigitalOceanResolverContext,
): string | undefined {
	const value = context.desired.artifactDigest;
	if (value === undefined) return undefined;
	if (!isJsonString(value) || !SHA256_REFERENCE.test(value))
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			"desired.artifactDigest must be a canonical sha256 reference",
		);
	return value;
}

const SHA256_REFERENCE = /^sha256:[a-f0-9]{64}$/u;
const ARTIFACT_TAG_PREFIX = "hobo-artifact:";
const OWNER_TAG_PREFIX = "hobo-owner:";
const ARTIFACT_ENV = "HOBO_ARTIFACT_DIGEST";
const OWNER_ENV = "HOBO_OWNERSHIP_REF";
const OWNER_ANNOTATION = "hobo-owner";

function ownerTags(context: DigitalOceanResolverContext): string[] {
	const { owner } = context.request;
	return owner === undefined ? [] : [`${OWNER_TAG_PREFIX}${owner}`];
}

function markerTags(context: DigitalOceanResolverContext): string[] {
	const tags = Array.isArray(context.desired.tags) ? context.desired.tags : [];
	if (tags.some((tag) => !isJsonString(tag)))
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			"desired.tags must contain strings",
		);
	const authored = tags.filter(isJsonString);
	const artifact = requestedArtifactDigest(context);
	const markers = [
		...(artifact === undefined ? [] : [`${ARTIFACT_TAG_PREFIX}${artifact}`]),
		...ownerTags(context),
	];
	for (const marker of markers) {
		const prefix = marker.slice(0, marker.indexOf(":") + 1);
		if (authored.some((tag) => tag.startsWith(prefix)))
			throw new ResolverError(
				"RESOLVER_PRODUCT_UNSUPPORTED",
				`the ${JSON.stringify(prefix)} tag is written by HoBo and cannot be set in desired.tags`,
			);
	}
	return [...authored, ...markers].sort(compareCodeUnits);
}

function observedArtifactTag(record: JsonObject): JsonObject {
	const tags = Array.isArray(record.tags)
		? record.tags.filter(isJsonString)
		: [];
	const matches = tags.filter((tag) => tag.startsWith(ARTIFACT_TAG_PREFIX));
	if (matches.length > 1)
		throw new ResolverError(
			"RESOLVER_OUTPUT_UNPARSEABLE",
			"provider returned ambiguous hosting marker tags",
		);
	const artifactDigest = matches[0]?.slice(ARTIFACT_TAG_PREFIX.length);
	if (artifactDigest === undefined) return {};
	if (!SHA256_REFERENCE.test(artifactDigest))
		throw new ResolverError(
			"RESOLVER_OUTPUT_UNPARSEABLE",
			"provider returned an invalid hosting marker tag",
		);
	return { artifactDigest };
}

function withMarkerEnvs(
	record: JsonObject,
	markers: Readonly<Record<string, string | undefined>>,
): JsonObject {
	const authored = Array.isArray(record.envs)
		? record.envs.filter(isJsonObject)
		: [];
	const added = Object.entries(markers).flatMap(([key, value]) =>
		value === undefined
			? []
			: [{ key, value, type: "GENERAL", scope: "RUN_TIME" }],
	);
	if (added.length === 0) return record;
	if (authored.some((entry) => added.some(({ key }) => key === entry.key)))
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`the environment variables ${added.map(({ key }) => key).join(" and ")} are written by HoBo and cannot be set in the request`,
		);
	return { ...record, envs: [...authored, ...added] };
}

function observedArtifactEnv(record: JsonObject): JsonObject {
	const envs = Array.isArray(record.envs)
		? record.envs.filter(isJsonObject)
		: [];
	const matches = envs.filter((entry) => entry.key === ARTIFACT_ENV);
	if (matches.length > 1)
		throw new ResolverError(
			"RESOLVER_OUTPUT_UNPARSEABLE",
			"provider returned ambiguous hosting environment markers",
		);
	const artifactDigest = matches[0]?.value;
	if (artifactDigest === undefined) return {};
	if (!isJsonString(artifactDigest) || !SHA256_REFERENCE.test(artifactDigest))
		throw new ResolverError(
			"RESOLVER_OUTPUT_UNPARSEABLE",
			"provider returned invalid hosting environment markers",
		);
	return { artifactDigest };
}

function keyedMark(
	record: JsonObject,
	listKey: "envs" | "annotations",
	name: string,
): string | undefined {
	const items = answeredList(record, listKey).filter(isJsonObject);
	return soleMark(
		items
			.filter((item) => item.key === name)
			.map(({ value }) =>
				isJsonString(value) ? value : JSON.stringify(value),
			),
	);
}

function tagMark(record: JsonObject): string | undefined {
	return soleMark(
		answeredList(record, "tags")
			.filter(isJsonString)
			.filter((tag) => tag.startsWith(OWNER_TAG_PREFIX))
			.map((tag) => tag.slice(OWNER_TAG_PREFIX.length)),
	);
}

function soleMark(marks: readonly string[]): string | undefined {
	return marks.length === 0 ? undefined : marks.join(", ");
}

function answeredList(
	record: JsonObject,
	key: string,
): readonly (JsonValue | undefined)[] {
	const value = Object.hasOwn(record, key) ? record[key] : undefined;
	if (value === undefined || value === null) return [];
	if (Array.isArray(value)) return value;
	throw new ResolverError(
		"RESOLVER_OUTPUT_UNPARSEABLE",
		`DigitalOcean answered ${JSON.stringify(key)} with something other than a list, so who owns the resource cannot be read`,
	);
}

function claimTagged(
	context: DigitalOceanResolverContext,
	label: string,
	record: JsonObject,
): OwnedResource {
	return claimOwnership(context.request, {
		label,
		name: optionalString(record, "name") ?? context.name,
		physicalId: identityOf(record, `digitalocean read ${context.name}`),
		evidence: {
			kind: "mark",
			field: `${JSON.stringify(OWNER_TAG_PREFIX)} tag value`,
			value: tagMark(record),
		},
	});
}

function refuseForeign(
	context: DigitalOceanResolverContext,
	claim: () => OwnedResource,
): void {
	if (context.request.owner !== undefined) claim();
}

export function nestedRecord(
	record: JsonObject | undefined,
	key: string,
): JsonObject {
	if (record === undefined) return {};
	const value = Object.hasOwn(record, key) ? record[key] : undefined;
	return isJsonObject(value) ? value : {};
}

function desiredOf(request: ResolveRequest): JsonObject {
	return parseJsonObject(JSON.stringify(request.desired));
}

/** DigitalOcean ids are numbers on Droplets and UUID strings elsewhere. */
export function identityOf(record: JsonObject, label: string): string {
	const value = record.id;
	if (isJsonString(value) && value.trim().length > 0) return value;
	if (isJsonNumber(value) && Number.isSafeInteger(value)) {
		return String(value);
	}
	throw new ResolverError(
		"RESOLVER_OUTPUT_UNPARSEABLE",
		`${label}: DigitalOcean returned a record without a usable id, so the resource cannot be addressed`,
	);
}

// ---------------------------------------------------------------------------
// The wire
// ---------------------------------------------------------------------------

interface DigitalOceanRequest {
	/** Host-relative, with every dynamic segment already encoded. */
	readonly path: string;
	readonly json?: unknown;
}

export type DigitalOceanCall = DigitalOceanRequest & AuthorizedCall;

type SendContext = Pick<DigitalOceanResolverContext, "transport" | "token"> &
	Partial<Pick<DigitalOceanResolverContext, "knownPhysicalId">>;

function missingPinnedResource(): ResolverError {
	return new ResolverError(
		"RESOLVER_PROVIDER_REJECTED",
		"the pinned physical resource is absent; a replacement requires a new authorized resource identity",
	);
}

function forwardedAuthority(
	context: SendContext,
	call: AuthorizedCall,
): { readonly authority?: MutationAuthority } {
	if (call.authority === "create" && context.knownPhysicalId !== undefined)
		throw missingPinnedResource();
	return call.authority === undefined ? {} : { authority: call.authority };
}

/**
 * Send one call, through the guard. The guard is applied here rather than left
 * to the caller: an unguarded transport slipping through would be a
 * legal-TypeScript security defect, and the token is in the header of every one
 * of these requests.
 */
export async function send(
	context: SendContext,
	call: DigitalOceanCall,
): Promise<TransportResponse> {
	const body = call.json === undefined ? undefined : JSON.stringify(call.json);
	const guarded = guardedDigitalOceanTransport(context.transport);
	return guarded({
		method: call.method,
		...forwardedAuthority(context, call),
		url: digitaloceanApiUrl(call.path),
		headers: {
			accept: "application/json",
			authorization: `Bearer ${context.token}`,
			...(body !== undefined
				? { "content-type": "application/json" }
				: undefined),
		},
		...(body !== undefined ? { body } : undefined),
		timeoutMs: DIGITALOCEAN_MAX_TIMEOUT_MS,
		maxResponseBytes: DIGITALOCEAN_MAX_RESPONSE_BYTES,
	});
}

function isNotFound(response: TransportResponse): boolean {
	return response.status === 404;
}

/**
 * Parse a JSON body. An empty body on a success status is `{}` —
 * DigitalOcean answers deletes with `204 No Content` — and anything else that
 * is not a JSON object is `RESOLVER_OUTPUT_UNPARSEABLE`, because a body this
 * code cannot read leaves the outcome of the call unknown, and an unknown
 * outcome is refused rather than assumed.
 */
function parseJsonRecord(
	response: TransportResponse,
	label: string,
): JsonObject {
	if (response.body.trim().length === 0) return {};
	let parsed: JsonValue;
	try {
		// SAFETY: JSON.parse yields a JSON value at this DigitalOcean document boundary.
		parsed = JSON.parse(response.body) as JsonValue;
	} catch {
		throw new ResolverError(
			"RESOLVER_OUTPUT_UNPARSEABLE",
			`${label}: DigitalOcean returned a status ${response.status} body that is not JSON, so the outcome of the call is unknown and it is refused rather than assumed`,
		);
	}
	if (!isJsonObject(parsed)) {
		throw new ResolverError(
			"RESOLVER_OUTPUT_UNPARSEABLE",
			`${label}: DigitalOcean returned JSON that is not an object (status ${response.status}), so the resource it describes cannot be identified`,
		);
	}
	return parsed;
}

/**
 * The refusal path. DigitalOcean's error envelope is
 * `{"id":"unprocessable_entity","message":"…"}`; the message is redacted
 * before it is quoted, because provider text is the most common way a token
 * fragment or a caller's private path reaches a log.
 */
function providerRejection(
	response: TransportResponse,
	label: string,
): ResolverError {
	let detail = "no error detail was returned";
	try {
		const record = parseJsonRecord(response, label);
		const id = optionalString(record, "id");
		const message = optionalString(record, "message");
		const parts = [id, message].filter(
			(part): part is string => part !== undefined,
		);
		if (parts.length > 0) {
			detail = redactDigitalOceanText(parts.join(": "));
		}
	} catch {
		const snippet = response.body.trim();
		if (snippet.length > 0) detail = redactDigitalOceanText(snippet, 160);
	}
	return new ResolverError(
		"RESOLVER_PROVIDER_REJECTED",
		`${label}: DigitalOcean refused the call with status ${response.status}: ${detail}`,
	);
}

/** A successful response as a record; any 4xx/5xx is a typed refusal. */
export function expectOk(
	response: TransportResponse,
	label: string,
): JsonObject {
	if (response.status >= 400) throw providerRejection(response, label);
	return parseJsonRecord(response, label);
}

// ---------------------------------------------------------------------------
// Resolver plumbing
// ---------------------------------------------------------------------------

/** Everything a resolver body needs, with the credential already resolved. */
export interface DigitalOceanResolverContext {
	readonly request: ResolveRequest;
	readonly transport: HttpTransport;
	readonly token: string;
	/** The deterministic resource name: `desired.name`, else the logical id. */
	readonly name: string;
	readonly desired: JsonObject;
	/** True when the caller already knows the physical id (adopt vs noop). */
	readonly knownPhysicalId: string | undefined;
	readonly maxListPages: number;
	/** Present only on the Spaces path; undefined elsewhere by construction. */
	readonly spacesKeys: SpacesKeyPair | undefined;
	/** Injected SigV4 clock. Only the Spaces path signs. */
	readonly nowMs: () => number;
}

function outcome(
	action: ResolverAction,
	physicalId: string,
	outputs: { readonly [key: string]: JsonValue | undefined },
	diagnostics: readonly string[],
): ResolveOutcome {
	return Object.freeze({
		contract: RESOLVER_CONTRACT,
		action,
		physicalId,
		outputs: Object.freeze(parseJsonObject(JSON.stringify(outputs))),
		diagnostics: Object.freeze([...diagnostics]),
	});
}

function refuseMovedResource(
	context: DigitalOceanResolverContext,
	label: string,
	requested: string,
	fields: string,
): void {
	const { knownPhysicalId: recorded } = context;
	if (recorded === undefined || recorded === requested) return;
	throw new ResolverError(
		"RESOLVER_PRODUCT_UNSUPPORTED",
		`this deployment recorded ${label} ${JSON.stringify(recorded)}, but the request addresses ${JSON.stringify(requested)}, which is another ${label}. HoBo does not move one and did not change or delete either. Set ${fields} back to the recorded value, or delete the recorded one first and deploy the new one without its recorded id`,
		context.request.ref.productId,
	);
}

function settledAction(context: DigitalOceanResolverContext): ResolverAction {
	return context.knownPhysicalId === undefined ? "adopt" : "noop";
}

export function assertListPages(pages: number | undefined): number {
	if (pages === undefined) return DEFAULT_MAX_LIST_PAGES;
	if (!Number.isSafeInteger(pages) || pages < 1 || pages > 500) {
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`digitalocean resolvers need a bounded maxListPages between 1 and 500, received ${JSON.stringify(pages)}; an unbounded listing is an unbounded deploy`,
		);
	}
	return pages;
}

/**
 * The credential parse boundary. A blank ref is `RESOLVER_CREDENTIAL_MISSING`
 * (with remediation), a token-shaped one is `RESOLVER_CREDENTIAL_NOT_A_REF` — a
 * raw secret in a request record has already leaked by the time it is used —
 * and a host that hands back nothing is missing, never "carry on
 * unauthenticated", which would surface at DigitalOcean as a confusing 401.
 */
export async function resolveToken(
	request: Pick<ResolveRequest, "credentialRef">,
	resolve: (ref: string) => Promise<string>,
): Promise<string> {
	const ref = request.credentialRef;
	if (ref.trim().length === 0) {
		throw new ResolverError(
			"RESOLVER_CREDENTIAL_MISSING",
			'digitalocean resolver: credentialRef is empty. Supply a locator such as "owner://DIGITALOCEAN_TOKEN" or "secret://camp/digitalocean-pat" and register it with the host credential resolver; the resolver never accepts inline credential material',
		);
	}
	const trimmed = ref.trim();
	if (RAW_CREDENTIAL_PATTERN.test(trimmed)) {
		throw new ResolverError(
			"RESOLVER_CREDENTIAL_NOT_A_REF",
			"digitalocean resolver: credentialRef looks like credential material rather than a locator. Store the personal access token with the host secret custody and pass its reference (scheme://path); a raw token in a ResolveRequest is a token in the event log",
		);
	}
	if (!CREDENTIAL_REF_PATTERN.test(trimmed)) {
		throw new ResolverError(
			"RESOLVER_CREDENTIAL_NOT_A_REF",
			`digitalocean resolver: credentialRef ${JSON.stringify(redactDigitalOceanText(trimmed, 60))} is not a locator. Expected "<scheme>://<path>", for example "owner://DIGITALOCEAN_TOKEN"`,
		);
	}
	let material: string;
	try {
		material = await resolve(trimmed);
	} catch (cause) {
		throw new ResolverError(
			"RESOLVER_CREDENTIAL_MISSING",
			`digitalocean resolver: the host could not resolve credentialRef ${JSON.stringify(trimmed)}: ${redactDigitalOceanText(
				cause instanceof Error ? cause.message : String(cause),
				160,
			)}. Register the reference with the credential resolver before deploying`,
		);
	}
	if (material.trim().length === 0) {
		throw new ResolverError(
			"RESOLVER_CREDENTIAL_MISSING",
			`digitalocean resolver: credentialRef ${JSON.stringify(trimmed)} resolved to nothing. A missing credential is refused rather than retried unauthenticated, which would look like a permissions error at DigitalOcean`,
		);
	}
	return material.trim();
}

/**
 * The Spaces credential parse boundary. Same discipline as `resolveToken`: the
 * ref must be a locator, the host resolves it, and a pair with an empty half is
 * refused rather than sent as a half-signed request.
 */
async function resolveSpacesKeys(
	request: ResolveRequest,
	resolve: ((ref: string) => Promise<SpacesKeyPair>) | undefined,
): Promise<SpacesKeyPair> {
	if (resolve === undefined) {
		throw new ResolverError(
			"RESOLVER_CREDENTIAL_MISSING",
			"digitalocean spaces resolver: no resolveSpacesCredential was injected",
		);
	}
	const ref = request.credentialRef;
	if (ref.trim().length === 0) {
		throw new ResolverError(
			"RESOLVER_CREDENTIAL_MISSING",
			'digitalocean spaces resolver: credentialRef is empty. Supply a locator such as "secret://camp/digitalocean-spaces-keys"; the resolver never accepts inline credential material',
		);
	}
	const trimmed = ref.trim();
	if (RAW_CREDENTIAL_PATTERN.test(trimmed)) {
		throw new ResolverError(
			"RESOLVER_CREDENTIAL_NOT_A_REF",
			"digitalocean spaces resolver: credentialRef looks like credential material rather than a locator. Store the Spaces key pair with the host secret custody and pass its reference (scheme://path)",
		);
	}
	if (!CREDENTIAL_REF_PATTERN.test(trimmed)) {
		throw new ResolverError(
			"RESOLVER_CREDENTIAL_NOT_A_REF",
			`digitalocean spaces resolver: credentialRef ${JSON.stringify(redactDigitalOceanText(trimmed, 60))} is not a locator. Expected "<scheme>://<path>"`,
		);
	}
	let keys: SpacesKeyPair;
	try {
		keys = await resolve(trimmed);
	} catch (cause) {
		throw new ResolverError(
			"RESOLVER_CREDENTIAL_MISSING",
			`digitalocean spaces resolver: the host could not resolve credentialRef ${JSON.stringify(trimmed)}: ${redactDigitalOceanText(
				cause instanceof Error ? cause.message : String(cause),
				160,
			)}`,
		);
	}
	if (
		keys.accessKeyId.trim().length === 0 ||
		keys.secretAccessKey.trim().length === 0
	) {
		throw new ResolverError(
			"RESOLVER_CREDENTIAL_MISSING",
			`digitalocean spaces resolver: credentialRef ${JSON.stringify(trimmed)} resolved to an incomplete key pair. A half-populated pair would produce a signature that fails at Spaces with a message about the wrong thing`,
		);
	}
	return {
		accessKeyId: keys.accessKeyId,
		secretAccessKey: keys.secretAccessKey,
	};
}

function resourceName(request: ResolveRequest, productId: string): string {
	const desiredName = optionalString(desiredOf(request), "name");
	if (desiredName !== undefined) return desiredName;
	const logicalId = request.ref.logicalId;
	if (logicalId.trim().length > 0) {
		return logicalId;
	}
	throw new ResolverError(
		"RESOLVER_PRODUCT_UNSUPPORTED",
		`${productId}: the request names no resource — set desired.name or ref.logicalId. The name is what makes reconcile convergent, so it is never generated here`,
	);
}

/** The physical id the caller already knows, if it supplied a usable one. */
function knownPhysicalId(request: ResolveRequest): string | undefined {
	const value = request.ref.physicalId;
	return value !== undefined && value.trim().length > 0 ? value : undefined;
}

/**
 * The region a regional product needs. Never defaulted: a resource silently
 * created in `nyc3` because nobody said otherwise is a residency incident, not
 * a convenience.
 */
function desiredRegion(
	context: DigitalOceanResolverContext,
): string | undefined {
	return (
		optionalString(context.desired, "region") ??
		optionalString(context.desired, "location")
	);
}

function requiredRegion(
	context: DigitalOceanResolverContext,
	productId: string,
): string {
	const region = desiredRegion(context);
	if (region === undefined) {
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`${productId}: the request names no region — set desired.region, for example "nyc3". A region is never chosen here, because a resource placed in an unrequested region is a residency decision this resolver may not take`,
		);
	}
	return region;
}

function requiredString(
	context: DigitalOceanResolverContext,
	key: string,
	productId: string,
	example: string,
): string {
	const value = optionalString(context.desired, key);
	if (value === undefined) {
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`${productId}: the request names no ${key} — set desired.${key}, for example ${JSON.stringify(example)}. This resolver invents no plan size or image, because a resource billed at a size nobody asked for is a cost incident`,
		);
	}
	return value;
}

// ---------------------------------------------------------------------------
// Collections: page, then match by name
// ---------------------------------------------------------------------------

/** How one collection is shaped: its path, its list key, and its item key. */
interface Collection {
	/** `/v2/databases`, `/v2/droplets`, … */
	readonly path: string;
	/** The array key in a list response: `databases`, `droplets`, … */
	readonly listKey: string;
	/** The object key in a single-item response: `database`, `droplet`, … */
	readonly itemKey: string;
	/** Reads the caller-visible name off one record. */
	readonly nameOf: (record: JsonObject) => string | undefined;
}

function listPath(collection: Collection, page: number): string {
	return `${collection.path}?page=${page}&per_page=${PAGE_SIZE}`;
}

/**
 * Find the single record carrying this name, paging under the injected budget.
 *
 * Two records with the same name is a refusal, not a coin flip: DigitalOcean
 * does not enforce name uniqueness on Droplets or Load Balancers, and picking
 * the first would make `physicalId` depend on listing order — which is how a
 * reconcile starts silently managing somebody else's resource.
 *
 * Running out of pages is also a refusal. Concluding "not found" from an
 * exhausted budget would create a duplicate of a resource that exists on the
 * page nobody read.
 */
async function findByName(
	context: DigitalOceanResolverContext,
	collection: Collection,
): Promise<JsonObject | undefined> {
	const label = `digitalocean list ${collection.listKey} for ${context.name}`;
	if (context.knownPhysicalId !== undefined) {
		const response = await send(context, {
			method: "GET",
			path: `${collection.path}/${encodeURIComponent(context.knownPhysicalId)}`,
		});
		if (isNotFound(response)) return undefined;
		const record = nestedRecord(expectOk(response, label), collection.itemKey);
		if (identityOf(record, label) !== context.knownPhysicalId)
			throw new ResolverError(
				"RESOLVER_OUTPUT_UNPARSEABLE",
				`${label}: physical identity differs from the pinned resource`,
			);
		return record;
	}
	const matches: JsonObject[] = [];
	for (let page = 1; page <= context.maxListPages; page += 1) {
		const record = expectOk(
			await send(context, { method: "GET", path: listPath(collection, page) }),
			label,
		);
		const items = record[collection.listKey];
		if (!Array.isArray(items)) {
			throw new ResolverError(
				"RESOLVER_OUTPUT_UNPARSEABLE",
				`${label}: DigitalOcean returned a page without a ${JSON.stringify(collection.listKey)} array, so the collection cannot be searched and a create would risk duplicating an existing resource`,
			);
		}
		if (
			items.some(
				(item) => !isJsonObject(item) || collection.nameOf(item) === undefined,
			)
		)
			throw new ResolverError(
				"RESOLVER_OUTPUT_UNPARSEABLE",
				`${label}: an incomplete collection record cannot establish absence or uniqueness`,
			);
		for (const item of items) {
			if (isJsonObject(item) && collection.nameOf(item) === context.name) {
				matches.push(item);
			}
		}
		if (items.length < PAGE_SIZE) {
			if (matches.length > 1) throw ambiguous(context, collection);
			return matches[0];
		}
	}
	if (matches.length > 1) throw ambiguous(context, collection);
	throw new ResolverError(
		"RESOLVER_PROVIDER_REJECTED",
		`digitalocean ${collection.listKey}: read ${context.maxListPages} pages of ${PAGE_SIZE} without reaching the end of the collection. Neither uniqueness nor absence of ${JSON.stringify(context.name)} has been proven, so the lookup refuses to adopt or create from an exhausted page budget; raise maxListPages if the team really is this large`,
	);
}

function ambiguous(
	context: DigitalOceanResolverContext,
	collection: Collection,
): ResolverError {
	return new ResolverError(
		"RESOLVER_PROVIDER_REJECTED",
		`digitalocean ${collection.listKey}: more than one record is named ${JSON.stringify(context.name)}. DigitalOcean does not enforce name uniqueness here, and choosing one by listing order would make the managed resource depend on the order the API answered in; rename the duplicates or pass ref.physicalId`,
	);
}

// ---------------------------------------------------------------------------
// Managed databases — /v2/databases
// ---------------------------------------------------------------------------

const DATABASE_COLLECTION: Collection = Object.freeze({
	path: "/v2/databases",
	listKey: "databases",
	itemKey: "database",
	nameOf: (record: JsonObject) => optionalString(record, "name"),
});

/** Engine slugs the DigitalOcean API takes, per catalogued product. */
const DATABASE_ENGINES: Readonly<Record<string, string>> = Object.freeze({
	[DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID]: "pg",
	[DIGITALOCEAN_MANAGED_MYSQL_PRODUCT_ID]: "mysql",
	[DIGITALOCEAN_MANAGED_MONGODB_PRODUCT_ID]: "mongodb",
	[DIGITALOCEAN_MANAGED_OPENSEARCH_PRODUCT_ID]: "opensearch",
	[DIGITALOCEAN_MANAGED_VALKEY_PRODUCT_ID]: "valkey",
});

/**
 * Outputs never carry the connection URI. DigitalOcean returns
 * `connection.uri` with the password inline, and an output is a value the
 * deployment record keeps — so the host and port go out and the credential
 * stays where it was.
 */
function databaseOutputs(record: JsonObject) {
	const connection = nestedRecord(record, "connection");
	const host = optionalString(connection, "host");
	const port = optionalInteger(connection, "port");
	const database = optionalString(connection, "database");
	const user = optionalString(connection, "user");
	const status = optionalString(record, "status");
	const engine = optionalString(record, "engine");
	const version = optionalString(record, "version");
	return {
		ready: status === "online" && host !== undefined,
		...(optionalString(record, "name") !== undefined
			? { name: optionalString(record, "name") }
			: undefined),
		...(host !== undefined ? { host } : undefined),
		...(port !== undefined ? { port } : undefined),
		...(database !== undefined ? { database } : undefined),
		...(user !== undefined ? { user } : undefined),
		...(engine !== undefined ? { engine } : undefined),
		...(version !== undefined ? { version } : undefined),
		...(status !== undefined ? { status } : undefined),
	};
}

function databaseDiagnostics(
	context: DigitalOceanResolverContext,
	record: JsonObject,
	productId: string,
): readonly string[] {
	const diagnostics: string[] = [];
	const status = optionalString(record, "status");
	if (status !== undefined && status !== "online") {
		diagnostics.push(
			`database cluster is ${status}, not online: DigitalOcean provisions asynchronously and this resolver does not poll, so the create is accepted, not confirmed`,
		);
	}
	const wantedRegion = optionalString(context.desired, "region");
	const actualRegion = optionalString(record, "region");
	if (
		wantedRegion !== undefined &&
		actualRegion !== undefined &&
		wantedRegion !== actualRegion
	) {
		diagnostics.push(
			`database cluster is in ${actualRegion} but the request asks for ${wantedRegion}; a cluster's region is immutable and this resolver never replaces a database, so the drift is reported for a human rather than "fixed" by destroying the data`,
		);
	}
	const wantedEngine = DATABASE_ENGINES[productId];
	const actualEngine = optionalString(record, "engine");
	if (
		wantedEngine !== undefined &&
		actualEngine !== undefined &&
		wantedEngine !== actualEngine
	) {
		diagnostics.push(
			`cluster ${JSON.stringify(context.name)} runs engine ${actualEngine} but ${productId} allocates ${wantedEngine}; the engine is fixed at creation, so this is reported rather than silently adopted as the right product`,
		);
	}
	return diagnostics;
}

function databaseSpec(
	productId: string,
): Omit<DigitalOceanResolverSpec, "productId"> {
	const engine = DATABASE_ENGINES[productId];
	if (engine === undefined) {
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`digitalocean database resolver has no engine for ${productId}`,
		);
	}
	return {
		async read(context) {
			const observed = await findByName(context, DATABASE_COLLECTION);
			if (observed === undefined) return undefined;
			refuseForeign(context, () =>
				claimTagged(context, "Managed database", observed),
			);
			return outcome(
				settledAction(context),
				identityOf(observed, `digitalocean read database ${context.name}`),
				databaseOutputs(observed),
				databaseDiagnostics(context, observed, productId),
			);
		},
		async reconcile(context) {
			const observed = await findByName(context, DATABASE_COLLECTION);
			if (observed === undefined) {
				const label = `digitalocean create database ${context.name}`;
				const created = expectOk(
					await send(context, {
						method: "POST",
						authority: "create",
						path: DATABASE_COLLECTION.path,
						json: {
							name: context.name,
							engine,
							region: requiredRegion(context, productId),
							size: requiredString(
								context,
								"size",
								productId,
								"db-s-1vcpu-1gb",
							),
							num_nodes: optionalInteger(context.desired, "nodeCount") ?? 1,
							tags: ownerTags(context),
							...(optionalString(context.desired, "version") !== undefined
								? { version: optionalString(context.desired, "version") }
								: undefined),
							...(optionalString(context.desired, "privateNetworkUuid") !==
							undefined
								? {
										private_network_uuid: optionalString(
											context.desired,
											"privateNetworkUuid",
										),
									}
								: undefined),
							...(optionalInteger(context.desired, "storageMib") !== undefined
								? {
										storage_size_mib: optionalInteger(
											context.desired,
											"storageMib",
										),
									}
								: undefined),
						},
					}),
					label,
				);
				const database = nestedRecord(created, DATABASE_COLLECTION.itemKey);
				return outcome(
					"create",
					identityOf(database, label),
					databaseOutputs(database),
					databaseDiagnostics(context, database, productId),
				);
			}
			const owned = claimTagged(context, "Managed database", observed);
			const id = owned.physicalId;
			const wantedSize = optionalString(context.desired, "size");
			const wantedNodes = optionalInteger(context.desired, "nodeCount");
			const currentSize = optionalString(observed, "size");
			const currentNodes = optionalInteger(observed, "num_nodes");
			const sizeDrift = wantedSize !== undefined && wantedSize !== currentSize;
			const nodeDrift =
				wantedNodes !== undefined && wantedNodes !== currentNodes;
			if (!sizeDrift && !nodeDrift) {
				return outcome(
					settledAction(context),
					id,
					databaseOutputs(observed),
					databaseDiagnostics(context, observed, productId),
				);
			}
			const label = `digitalocean resize database ${context.name}`;
			expectOk(
				await send(context, {
					method: "PUT",
					authority: owned,
					path: `${DATABASE_COLLECTION.path}/${encodeURIComponent(id)}/resize`,
					json: {
						size: wantedSize ?? currentSize,
						num_nodes: wantedNodes ?? currentNodes ?? 1,
					},
				}),
				label,
			);
			// The resize endpoint answers 202 with no body, so the outputs come
			// from a fresh read rather than from the record we sent — a resolver
			// that echoed the request would report a size the cluster does not
			// have yet.
			const refreshed =
				(await findByName(context, DATABASE_COLLECTION)) ?? observed;
			return outcome("update", id, databaseOutputs(refreshed), [
				...databaseDiagnostics(context, refreshed, productId),
				"resize accepted; DigitalOcean applies it asynchronously and this resolver does not poll, so the new size is requested, not confirmed",
			]);
		},
		async remove(context) {
			const observed = await findByName(context, DATABASE_COLLECTION);
			if (observed === undefined) return;
			const label = `digitalocean delete database ${context.name}`;
			const id = identityOf(observed, label);
			const response = await send(context, {
				method: "DELETE",
				authority: claimTagged(context, "Managed database", observed),
				path: `${DATABASE_COLLECTION.path}/${encodeURIComponent(id)}`,
			});
			if (isNotFound(response)) return;
			expectOk(response, label);
		},
	};
}

// ---------------------------------------------------------------------------
// Droplets — /v2/droplets
// ---------------------------------------------------------------------------

const DROPLET_COLLECTION: Collection = Object.freeze({
	path: "/v2/droplets",
	listKey: "droplets",
	itemKey: "droplet",
	nameOf: (record: JsonObject) => optionalString(record, "name"),
});

function dropletImage(record: JsonObject): string | undefined {
	const image = nestedRecord(record, "image");
	const id = optionalInteger(image, "id");
	return (
		optionalString(image, "slug") ?? (id === undefined ? undefined : String(id))
	);
}

function dropletOutputs(record: JsonObject) {
	const networks = nestedRecord(record, "networks");
	const v4 = Array.isArray(networks.v4) ? networks.v4 : [];
	const publicAddress = v4
		.filter(isJsonObject)
		.find((entry) => optionalString(entry, "type") === "public");
	const privateAddress = v4
		.filter(isJsonObject)
		.find((entry) => optionalString(entry, "type") === "private");
	const region = nestedRecord(record, "region");
	return {
		...observedArtifactTag(record),
		vcpus: optionalInteger(record, "vcpus"),
		memoryMb: optionalInteger(record, "memory"),
		diskGb: optionalInteger(record, "disk"),
		image: dropletImage(record),
		vpcUuid: optionalString(record, "vpc_uuid"),
		tags: Array.isArray(record.tags)
			? record.tags.filter(isJsonString).sort(compareCodeUnits)
			: undefined,
		ready: optionalString(record, "status") === "active",
		operationConfirmed: optionalString(record, "status") === "active",
		...(optionalString(record, "name") !== undefined
			? { name: optionalString(record, "name") }
			: undefined),
		...(optionalString(record, "status") !== undefined
			? { status: optionalString(record, "status") }
			: undefined),
		...(optionalString(record, "size_slug") !== undefined
			? { size: optionalString(record, "size_slug") }
			: undefined),
		...(optionalString(region, "slug") !== undefined
			? { region: optionalString(region, "slug") }
			: undefined),
		...(publicAddress !== undefined &&
		optionalString(publicAddress, "ip_address") !== undefined
			? { publicIpv4: optionalString(publicAddress, "ip_address") }
			: undefined),
		...(privateAddress !== undefined &&
		optionalString(privateAddress, "ip_address") !== undefined
			? { privateIpv4: optionalString(privateAddress, "ip_address") }
			: undefined),
	};
}

function dropletDiagnostics(
	context: DigitalOceanResolverContext,
	record: JsonObject,
): readonly string[] {
	const diagnostics: string[] = [];
	const status = optionalString(record, "status");
	if (status !== undefined && status !== "active") {
		diagnostics.push(
			`droplet is ${status}, not active: DigitalOcean provisions asynchronously and this resolver does not poll, so the create is accepted, not confirmed`,
		);
	}
	const wantedRegion = desiredRegion(context);
	const actualRegion = optionalString(nestedRecord(record, "region"), "slug");
	if (
		wantedRegion !== undefined &&
		actualRegion !== undefined &&
		wantedRegion !== actualRegion
	) {
		diagnostics.push(
			`droplet is in ${actualRegion} but the request asks for ${wantedRegion}; a droplet cannot be moved between regions and this resolver never replaces one, so the drift is reported for a human`,
		);
	}
	const wantedSize = optionalString(context.desired, "size");
	const actualSize = optionalString(record, "size_slug");
	if (
		wantedSize !== undefined &&
		actualSize !== undefined &&
		wantedSize !== actualSize
	) {
		diagnostics.push(
			`droplet is size ${actualSize} but the request asks for ${wantedSize}; resizing a droplet requires a power-off, which this resolver will not do to a running machine on its own — action left for a human`,
		);
	}
	const wantedImage = optionalString(context.desired, "image");
	const actualImage = dropletImage(record);
	const imageId = optionalInteger(nestedRecord(record, "image"), "id");
	if (
		wantedImage !== undefined &&
		actualImage !== undefined &&
		wantedImage !== actualImage &&
		wantedImage !== String(imageId)
	) {
		diagnostics.push(
			`droplet runs image ${actualImage} but the request asks for ${wantedImage}; rebuilding a droplet destroys its disk, so the drift is reported for a human`,
		);
	}
	const wantedVpc = optionalString(context.desired, "vpcUuid");
	const actualVpc = optionalString(record, "vpc_uuid");
	if (
		wantedVpc !== undefined &&
		actualVpc !== undefined &&
		wantedVpc !== actualVpc
	) {
		diagnostics.push(
			`droplet is in network ${actualVpc} but the request asks for ${wantedVpc}; this resolver never moves a droplet between networks, so the drift is reported for a human`,
		);
	}
	const { tags: wantedTags } = context.desired;
	const actualTags = Array.isArray(record.tags) ? record.tags : [];
	for (const tag of Array.isArray(wantedTags) ? wantedTags : []) {
		if (!actualTags.includes(tag))
			diagnostics.push(
				`droplet does not carry the requested tag ${String(tag)}, so a firewall that targets the tag does not cover it`,
			);
	}
	return diagnostics;
}

const DROPLET_SPEC: Omit<DigitalOceanResolverSpec, "productId"> = {
	async read(context) {
		const observed = await findByName(context, DROPLET_COLLECTION);
		if (observed === undefined) return undefined;
		refuseForeign(context, () => claimTagged(context, "Droplet", observed));
		return outcome(
			settledAction(context),
			identityOf(observed, `digitalocean read droplet ${context.name}`),
			dropletOutputs(observed),
			dropletDiagnostics(context, observed),
		);
	},
	async reconcile(context) {
		const observed = await findByName(context, DROPLET_COLLECTION);
		if (observed !== undefined) {
			// Every mutable difference on a Droplet (size, image) needs a
			// power-off or a rebuild, so there is no in-place update path here.
			// Reporting the drift is the honest outcome; "converging" it would
			// mean taking a running machine down without being asked.
			return outcome(
				settledAction(context),
				claimTagged(context, "Droplet", observed).physicalId,
				dropletOutputs(observed),
				dropletDiagnostics(context, observed),
			);
		}
		const productId = DIGITALOCEAN_DROPLET_PRODUCT_ID;
		const label = `digitalocean create droplet ${context.name}`;
		const created = expectOk(
			await send(context, {
				method: "POST",
				authority: "create",
				path: DROPLET_COLLECTION.path,
				json: {
					name: context.name,
					region: requiredRegion(context, productId),
					size: requiredString(context, "size", productId, "s-1vcpu-1gb"),
					image: requiredString(
						context,
						"image",
						productId,
						"ubuntu-24-04-x64",
					),
					tags: markerTags(context),
					...(optionalString(context.desired, "userData") !== undefined
						? { user_data: optionalString(context.desired, "userData") }
						: undefined),
					...(optionalBoolean(context.desired, "backups") !== undefined
						? { backups: optionalBoolean(context.desired, "backups") }
						: undefined),
					...(optionalBoolean(context.desired, "monitoring") !== undefined
						? { monitoring: optionalBoolean(context.desired, "monitoring") }
						: undefined),
					...(optionalBoolean(context.desired, "ipv6") !== undefined
						? { ipv6: optionalBoolean(context.desired, "ipv6") }
						: undefined),
					...(optionalString(context.desired, "vpcUuid") !== undefined
						? { vpc_uuid: optionalString(context.desired, "vpcUuid") }
						: undefined),
				},
			}),
			label,
		);
		const record = nestedRecord(created, DROPLET_COLLECTION.itemKey);
		return outcome(
			"create",
			identityOf(record, label),
			dropletOutputs(record),
			dropletDiagnostics(context, record),
		);
	},
	async remove(context) {
		const observed = await findByName(context, DROPLET_COLLECTION);
		if (observed === undefined) return;
		const label = `digitalocean delete droplet ${context.name}`;
		const id = identityOf(observed, label);
		const response = await send(context, {
			method: "DELETE",
			authority: claimTagged(context, "Droplet", observed),
			path: `${DROPLET_COLLECTION.path}/${encodeURIComponent(id)}`,
		});
		if (isNotFound(response)) return;
		expectOk(response, label);
	},
};

// ---------------------------------------------------------------------------
// Load balancers — /v2/load_balancers
// ---------------------------------------------------------------------------

const LOAD_BALANCER_COLLECTION: Collection = Object.freeze({
	path: "/v2/load_balancers",
	listKey: "load_balancers",
	itemKey: "load_balancer",
	nameOf: (record: JsonObject) => optionalString(record, "name"),
});

/**
 * The default forwarding rule. A load balancer with no rule forwards nothing,
 * and DigitalOcean rejects the create — so an unstated rule set becomes plain
 * HTTP 80→80, which is stated here rather than left as a surprise inside the
 * request body.
 */
const DEFAULT_FORWARDING_RULES = Object.freeze([
	Object.freeze({
		entry_protocol: "http",
		entry_port: 80,
		target_protocol: "http",
		target_port: 80,
	}),
]);

function loadBalancerOutputs(record: JsonObject) {
	const region = nestedRecord(record, "region");
	return {
		ready:
			optionalString(record, "status") === "active" &&
			optionalString(record, "ip") !== undefined,
		...(optionalString(record, "name") !== undefined
			? { name: optionalString(record, "name") }
			: undefined),
		...(optionalString(record, "ip") !== undefined
			? { ip: optionalString(record, "ip") }
			: undefined),
		...(optionalString(record, "status") !== undefined
			? { status: optionalString(record, "status") }
			: undefined),
		...(optionalString(record, "algorithm") !== undefined
			? { algorithm: optionalString(record, "algorithm") }
			: undefined),
		...(optionalString(region, "slug") !== undefined
			? { region: optionalString(region, "slug") }
			: undefined),
	};
}

function loadBalancerDiagnostics(record: JsonObject): readonly string[] {
	const status = optionalString(record, "status");
	return status !== undefined && status !== "active"
		? [
				`load balancer is ${status}, not active: DigitalOcean provisions asynchronously and this resolver does not poll, so the create is accepted, not confirmed`,
			]
		: [];
}

function loadBalancerBody(context: DigitalOceanResolverContext) {
	const rules = context.desired.forwardingRules;
	return {
		name: context.name,
		region: requiredRegion(context, DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID),
		forwarding_rules: Array.isArray(rules) ? rules : DEFAULT_FORWARDING_RULES,
		...(optionalString(context.desired, "algorithm") !== undefined
			? { algorithm: optionalString(context.desired, "algorithm") }
			: undefined),
		...(optionalInteger(context.desired, "sizeUnit") !== undefined
			? { size_unit: optionalInteger(context.desired, "sizeUnit") }
			: undefined),
		...(optionalBoolean(context.desired, "redirectHttpToHttps") !== undefined
			? {
					redirect_http_to_https: optionalBoolean(
						context.desired,
						"redirectHttpToHttps",
					),
				}
			: undefined),
		...(optionalString(context.desired, "vpcUuid") !== undefined
			? { vpc_uuid: optionalString(context.desired, "vpcUuid") }
			: undefined),
	};
}

function claimLoadBalancer(
	context: DigitalOceanResolverContext,
	record: JsonObject,
): OwnedResource {
	return claimOwnership(context.request, {
		label: "Load balancer",
		name: optionalString(record, "name") ?? context.name,
		physicalId: identityOf(
			record,
			`digitalocean read load balancer ${context.name}`,
		),
		evidence: { kind: "recorded-id" },
	});
}

const LOAD_BALANCER_SPEC: Omit<DigitalOceanResolverSpec, "productId"> = {
	async read(context) {
		const observed = await findByName(context, LOAD_BALANCER_COLLECTION);
		if (observed === undefined) return undefined;
		refuseForeign(context, () => claimLoadBalancer(context, observed));
		return outcome(
			settledAction(context),
			identityOf(observed, `digitalocean read load balancer ${context.name}`),
			loadBalancerOutputs(observed),
			loadBalancerDiagnostics(observed),
		);
	},
	async reconcile(context) {
		const observed = await findByName(context, LOAD_BALANCER_COLLECTION);
		if (observed === undefined) {
			const label = `digitalocean create load balancer ${context.name}`;
			const created = expectOk(
				await send(context, {
					method: "POST",
					authority: "create",
					path: LOAD_BALANCER_COLLECTION.path,
					json: loadBalancerBody(context),
				}),
				label,
			);
			const record = nestedRecord(created, LOAD_BALANCER_COLLECTION.itemKey);
			return outcome(
				"create",
				identityOf(record, label),
				loadBalancerOutputs(record),
				loadBalancerDiagnostics(record),
			);
		}
		const owned = claimLoadBalancer(context, observed);
		const id = owned.physicalId;
		const wantedAlgorithm = optionalString(context.desired, "algorithm");
		const wantedRedirect = optionalBoolean(
			context.desired,
			"redirectHttpToHttps",
		);
		const algorithmDrift =
			wantedAlgorithm !== undefined &&
			wantedAlgorithm !== optionalString(observed, "algorithm");
		const redirectDrift =
			wantedRedirect !== undefined &&
			wantedRedirect !== optionalBoolean(observed, "redirect_http_to_https");
		if (!algorithmDrift && !redirectDrift) {
			return outcome(
				settledAction(context),
				id,
				loadBalancerOutputs(observed),
				loadBalancerDiagnostics(observed),
			);
		}
		// DigitalOcean's load-balancer PUT is a full replace, not a patch: a
		// partial body silently clears the fields it omits. The body is
		// therefore rebuilt from `desired` in full rather than from the delta.
		const label = `digitalocean update load balancer ${context.name}`;
		const updated = expectOk(
			await send(context, {
				method: "PUT",
				authority: owned,
				path: `${LOAD_BALANCER_COLLECTION.path}/${encodeURIComponent(id)}`,
				json: loadBalancerBody(context),
			}),
			label,
		);
		const record = nestedRecord(updated, LOAD_BALANCER_COLLECTION.itemKey);
		return outcome(
			"update",
			id,
			loadBalancerOutputs(record),
			loadBalancerDiagnostics(record),
		);
	},
	async remove(context) {
		const observed = await findByName(context, LOAD_BALANCER_COLLECTION);
		if (observed === undefined) return;
		const label = `digitalocean delete load balancer ${context.name}`;
		const id = identityOf(observed, label);
		const response = await send(context, {
			method: "DELETE",
			authority: claimLoadBalancer(context, observed),
			path: `${LOAD_BALANCER_COLLECTION.path}/${encodeURIComponent(id)}`,
		});
		if (isNotFound(response)) return;
		expectOk(response, label);
	},
};

// ---------------------------------------------------------------------------
// App Platform — /v2/apps
// ---------------------------------------------------------------------------

const APP_COLLECTION: Collection = Object.freeze({
	path: "/v2/apps",
	listKey: "apps",
	itemKey: "app",
	// An app's name lives inside its spec, not at the record root.
	nameOf: (record: JsonObject) =>
		optionalString(nestedRecord(record, "spec"), "name"),
});

function appOutputs(record: JsonObject) {
	const spec = nestedRecord(record, "spec");
	const liveUrl = optionalString(record, "live_url");
	const ingress = optionalString(record, "default_ingress");
	const phase = optionalString(
		nestedRecord(record, "active_deployment"),
		"phase",
	);
	return {
		...observedArtifactEnv(
			nestedRecord(nestedRecord(record, "active_deployment"), "spec"),
		),
		ready:
			phase === "ACTIVE" &&
			liveUrl !== undefined &&
			(record.in_progress_deployment === undefined ||
				record.in_progress_deployment === null),
		...(optionalString(spec, "name") !== undefined
			? { name: optionalString(spec, "name") }
			: undefined),
		...(optionalString(spec, "region") !== undefined
			? { region: optionalString(spec, "region") }
			: undefined),
		...(liveUrl !== undefined ? { url: liveUrl } : undefined),
		...(ingress !== undefined ? { defaultIngress: ingress } : undefined),
		...(phase !== undefined ? { phase } : undefined),
	};
}

function appDiagnostics(record: JsonObject): readonly string[] {
	const diagnostics: string[] = [];
	if (optionalString(record, "live_url") === undefined) {
		diagnostics.push(
			"the app has no live_url yet: App Platform builds and deploys asynchronously and this resolver does not poll, so the create is accepted, not confirmed",
		);
	}
	const phase = optionalString(
		nestedRecord(record, "active_deployment"),
		"phase",
	);
	if (phase !== undefined && phase !== "ACTIVE") {
		diagnostics.push(
			`the active deployment is in phase ${phase}, not ACTIVE; the app spec was accepted but the rollout it triggered has not finished`,
		);
	}
	return diagnostics;
}

/**
 * The app spec the caller authored, with the name forced to the resolver's
 * deterministic name.
 *
 * `desired.spec` is passed through rather than assembled field by field: an App
 * Platform spec carries services, static sites, workers, jobs, databases,
 * domains, ingress rules and env var *references*, and a resolver that rebuilt
 * a subset of that would silently drop everything it did not know about on the
 * next reconcile. The one field this resolver owns is `name`, because the name
 * is what makes the lookup convergent.
 */
function appSpec(
	context: DigitalOceanResolverContext,
	productId: string,
	owner: string | undefined,
) {
	const spec = context.desired.spec;
	if (!isJsonObject(spec)) {
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`${productId}: the request carries no desired.spec. An App Platform app is defined by its spec (services, static sites, env var references, ingress); this resolver forwards the spec you authored and owns only its name, because inventing a spec would deploy something nobody wrote`,
		);
	}
	refuseAuthoredOwnerMarks(spec, productId);
	return withMarkerEnvs(
		{ ...spec, name: context.name },
		{
			[ARTIFACT_ENV]: requestedArtifactDigest(context),
			[OWNER_ENV]: owner,
		},
	);
}

function refuseAuthoredOwnerMarks(spec: JsonObject, productId: string): void {
	for (const kind of APP_COMPONENT_KINDS)
		for (const { name, envs } of componentsOf(spec, kind)) {
			if (!Array.isArray(envs)) continue;
			if (!envs.filter(isJsonObject).some(({ key }) => key === OWNER_ENV))
				continue;
			throw new ResolverError(
				"RESOLVER_PRODUCT_UNSUPPORTED",
				`${productId}: the ${OWNER_ENV} environment variable is written by HoBo and cannot be set on ${componentNoun(kind)} ${JSON.stringify(name)} in desired.spec`,
				productId,
			);
		}
}

function appOwnerMark(app: JsonObject): string | undefined {
	return keyedMark(nestedRecord(app, "spec"), "envs", OWNER_ENV);
}

function claimApp(
	context: DigitalOceanResolverContext,
	app: JsonObject,
): OwnedResource {
	return claimOwnership(context.request, {
		label: "App Platform app",
		name: APP_COLLECTION.nameOf(app) ?? context.name,
		physicalId: identityOf(app, `digitalocean read app ${context.name}`),
		evidence: {
			kind: "mark",
			field: `${OWNER_ENV} app environment variable`,
			value: appOwnerMark(app),
		},
	});
}

function appSpecEqual(left: JsonObject, right: JsonObject): boolean {
	return stableJson(left) === stableJson(right);
}

/** Key-sorted JSON, so a spec compare does not depend on key order. */
function stableJson(value: JsonValue | undefined): string {
	if (value === undefined) return "null";
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableJson(item)).join(",")}]`;
	}
	if (isJsonObject(value)) {
		return `{${Object.keys(value)
			.sort(compareCodeUnits)
			.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function appPlatformSpec(
	productId: string,
): Omit<DigitalOceanResolverSpec, "productId"> {
	return {
		async read(context) {
			const observed = await findByName(context, APP_COLLECTION);
			if (observed === undefined) return undefined;
			refuseForeign(context, () => claimApp(context, observed));
			return outcome(
				settledAction(context),
				identityOf(observed, `digitalocean read app ${context.name}`),
				appOutputs(observed),
				appDiagnostics(observed),
			);
		},
		async reconcile(context) {
			const requested = appSpec(context, productId, context.request.owner);
			const observed = await findByName(context, APP_COLLECTION);
			if (observed === undefined) {
				const label = `digitalocean create app ${context.name}`;
				const created = expectOk(
					await send(context, {
						method: "POST",
						authority: "create",
						path: APP_COLLECTION.path,
						json: { spec: requested },
					}),
					label,
				);
				const record = nestedRecord(created, APP_COLLECTION.itemKey);
				return outcome(
					"create",
					identityOf(record, label),
					appOutputs(record),
					appDiagnostics(record),
				);
			}
			const owned = claimApp(context, observed);
			const id = owned.physicalId;
			const spec = withAttachedComponents(
				context,
				context.request.owner === undefined
					? appSpec(context, productId, appOwnerMark(observed))
					: requested,
				observed,
			);
			if (appSpecEqual(spec, nestedRecord(observed, "spec"))) {
				return outcome(
					settledAction(context),
					id,
					appOutputs(observed),
					appDiagnostics(observed),
				);
			}
			const label = `digitalocean update app ${context.name}`;
			const updated = expectOk(
				await send(context, {
					method: "PUT",
					authority: owned,
					path: `${APP_COLLECTION.path}/${encodeURIComponent(id)}`,
					json: { spec },
				}),
				label,
			);
			const record = nestedRecord(updated, APP_COLLECTION.itemKey);
			return outcome("update", id, appOutputs(record), [
				...appDiagnostics(record),
				"the updated spec triggers a new App Platform deployment; this resolver does not poll it, so the rollout is requested, not confirmed",
			]);
		},
		async remove(context) {
			const observed = await findByName(context, APP_COLLECTION);
			if (observed === undefined) return;
			const label = `digitalocean delete app ${context.name}`;
			const id = identityOf(observed, label);
			const owned = claimApp(context, observed);
			refuseForeignComponents(context, observed);
			const response = await send(context, {
				method: "DELETE",
				authority: owned,
				path: `${APP_COLLECTION.path}/${encodeURIComponent(id)}`,
			});
			if (isNotFound(response)) return;
			expectOk(response, label);
		},
	};
}

// ---------------------------------------------------------------------------
// Functions — an OpenWhisk action inside a namespace, on the namespace's host
// ---------------------------------------------------------------------------

/**
 * DigitalOcean Functions has two layers, and only the outer one is on the v2
 * control plane.
 *
 * `/v2/functions/namespaces` manages *namespaces*, and a namespace record
 * carries an `api_host` plus a `key`. That host serves an OpenWhisk-compatible
 * API where an individual function is an addressable resource:
 *
 *   GET    /api/v1/namespaces/{namespace}/actions/{name}?code=true
 *   PUT    /api/v1/namespaces/{namespace}/actions/{name}?overwrite=true
 *   DELETE /api/v1/namespaces/{namespace}/actions/{name}
 *
 * This resolver deploys an action that is *already built*. Producing the code
 * or the archive is a build concern and stays outside: `desired.action.exec`
 * carries what the provider stores, the same way the App Platform resolvers
 * forward a spec rather than assembling one.
 */
interface FunctionsNamespace {
	readonly apiHost: string;
	/** The `fn-…` namespace string the action paths are scoped to. */
	readonly namespace: string;
	/** `uuid:key`, for OpenWhisk's HTTP Basic. Material — never published. */
	readonly basic: string;
}

/** The namespace this function lives in. Required: it is not derivable. */
function namespaceIdOf(context: DigitalOceanResolverContext): string {
	const namespaceId = optionalString(context.desired, "namespaceId");
	if (namespaceId === undefined) {
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`${DIGITALOCEAN_FUNCTIONS_PRODUCT_ID}: the request names no namespaceId — set desired.namespaceId to the Functions namespace UUID this function belongs to (GET /v2/functions/namespaces lists them). A namespace is a billed, region-pinned container and this resolver will neither create one nor pick one, because picking would place the workload in a region nobody asked for`,
			DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
		);
	}
	return namespaceId;
}

/**
 * Read the namespace from the *control plane* to learn where its functions
 * live and how to authenticate to them.
 *
 * The host comes from DigitalOcean rather than from `desired` deliberately: a
 * host in a property bag is a host an author could point anywhere, and the
 * namespace credential would go with it. `functionsUrl` still refuses anything
 * not shaped like a Functions host, so a compromised or surprising control-plane
 * answer is refused rather than dialled.
 */
async function functionsNamespace(
	context: DigitalOceanResolverContext,
): Promise<FunctionsNamespace> {
	const namespaceId = namespaceIdOf(context);
	const label = `digitalocean read functions namespace ${namespaceId}`;
	const response = await send(context, {
		method: "GET",
		path: `/v2/functions/namespaces/${encodeURIComponent(namespaceId)}`,
	});
	if (isNotFound(response)) {
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`${DIGITALOCEAN_FUNCTIONS_PRODUCT_ID}: no Functions namespace ${JSON.stringify(namespaceId)} exists. Create the namespace deliberately — it is billed and region-pinned — and reconcile this function afterwards`,
			DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
		);
	}
	const record = nestedRecord(expectOk(response, label), "namespace");
	const apiHost = optionalString(record, "api_host");
	const namespace = optionalString(record, "namespace");
	const uuid = optionalString(record, "uuid");
	const key = optionalString(record, "key");
	if (
		apiHost === undefined ||
		namespace === undefined ||
		uuid === undefined ||
		key === undefined
	) {
		throw new ResolverError(
			"RESOLVER_OUTPUT_UNPARSEABLE",
			// Deliberately does not echo the record: it carries the key.
			`${label}: the namespace record is missing one of api_host, namespace, uuid or key, so this resolver cannot address or authenticate to the namespace's function API`,
			DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
		);
	}
	return { apiHost, namespace, basic: `${uuid}:${key}` };
}

/**
 * Send one call to a namespace's function API.
 *
 * A separate send path from the control plane's, for the same reason Spaces has
 * one: a different origin and a different credential. The personal access token
 * never reaches `doserverless.co`, and the namespace key never reaches
 * `api.digitalocean.com`.
 */
async function sendFunctions(
	context: DigitalOceanResolverContext,
	ns: FunctionsNamespace,
	call: DigitalOceanCall,
): Promise<TransportResponse> {
	const body = call.json === undefined ? undefined : JSON.stringify(call.json);
	const guarded = guardedFunctionsTransport(context.transport, ns.apiHost);
	return guarded({
		method: call.method,
		...forwardedAuthority(context, call),
		url: functionsUrl(ns.apiHost, call.path),
		headers: {
			accept: "application/json",
			// OpenWhisk authenticates with HTTP Basic over uuid:key.
			authorization: `Basic ${base64Utf8(ns.basic)}`,
			...(body !== undefined
				? { "content-type": "application/json" }
				: undefined),
		},
		...(body !== undefined ? { body } : undefined),
		timeoutMs: DIGITALOCEAN_MAX_TIMEOUT_MS,
		maxResponseBytes: DIGITALOCEAN_MAX_RESPONSE_BYTES,
	});
}

/**
 * Base64 of the UTF-8 bytes. `btoa` alone is latin1 and would corrupt a
 * non-ASCII credential; built on globals rather than `node:buffer` so this
 * package keeps working outside Node.
 */
function base64Utf8(value: string): string {
	const bytes = new TextEncoder().encode(value);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/** `/api/v1/namespaces/{ns}/actions/{name}`, every segment encoded. */
function actionPath(ns: FunctionsNamespace, name: string): string {
	return `/api/v1/namespaces/${encodeURIComponent(ns.namespace)}/actions/${name
		.split("/")
		.map((segment) => encodeURIComponent(segment))
		.join("/")}`;
}

/** The action body the caller authored, with the name forced to ours. */
function actionBody(
	context: DigitalOceanResolverContext,
	owner: string | undefined,
): JsonObject {
	const action = context.desired.action;
	if (!isJsonObject(action)) {
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`${DIGITALOCEAN_FUNCTIONS_PRODUCT_ID}: the request carries no desired.action. A function is defined by its exec block (runtime kind plus code, or a base64 archive), its limits and its parameters; this resolver forwards the action you authored and owns only its name. Building the code or the archive is a build step and stays outside this resolver, the same way the App Platform resolvers forward a spec rather than assembling one`,
			DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
		);
	}
	if (!isJsonObject(action.exec)) {
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`${DIGITALOCEAN_FUNCTIONS_PRODUCT_ID}: desired.action carries no exec block. OpenWhisk needs at least { kind, code } — for example { kind: "nodejs:default", code: "…" } — and a function deployed without one would be accepted and fail at invoke time instead`,
			DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
		);
	}
	const authored = { ...action, name: context.name };
	if (owner === undefined) return authored;
	const annotations = Array.isArray(action.annotations)
		? action.annotations
		: [];
	if (annotations.some((item) => annotationKey(item) === OWNER_ANNOTATION))
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`the ${OWNER_ANNOTATION} annotation is written by HoBo and cannot be set in desired.action`,
			DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
		);
	return {
		...authored,
		annotations: [...annotations, { key: OWNER_ANNOTATION, value: owner }],
	};
}

function annotationKey(item: JsonValue | undefined): string {
	return isJsonObject(item) ? (optionalString(item, "key") ?? "") : "";
}

/**
 * The parts of an action this resolver authored, for the drift compare.
 *
 * OpenWhisk answers with fields it owns — `version`, `publish`, `updated`, and
 * platform annotations such as `exec` provenance — so comparing whole records
 * would report drift on every read and re-PUT forever. Comparing only what was
 * sent is what makes the second reconcile a no-op.
 */
function authoredAction(action: JsonObject): JsonObject {
	const exec = isJsonObject(action.exec) ? action.exec : {};
	return {
		exec: {
			kind: exec.kind ?? null,
			code: exec.code ?? null,
			binary: exec.binary ?? false,
			main: exec.main ?? null,
			image: exec.image ?? null,
		},
		limits: isJsonObject(action.limits) ? action.limits : {},
		parameters: Array.isArray(action.parameters) ? action.parameters : [],
		annotations: Array.isArray(action.annotations) ? action.annotations : [],
	};
}

/**
 * Annotations the platform adds on its own. They are not drift, and treating
 * them as drift would mean a re-PUT on every reconcile.
 */
const PLATFORM_ANNOTATION_KEYS = Object.freeze([
	"exec",
	"provide-api-key",
	"binary",
]);

function withoutPlatformAnnotations(action: JsonObject): JsonObject {
	const raw = action.annotations;
	const annotations = Array.isArray(raw)
		? raw
				.filter(
					(item) => !PLATFORM_ANNOTATION_KEYS.includes(annotationKey(item)),
				)
				.sort((left, right) =>
					compareCodeUnits(annotationKey(left), annotationKey(right)),
				)
		: [];
	return { ...action, annotations };
}

function matchesAuthored(observed: JsonObject, wanted: JsonObject): boolean {
	const authored = authoredAction(wanted);
	const authoredLimits = new Set(
		Object.keys(isJsonObject(authored.limits) ? authored.limits : {}),
	);
	const answered = authoredAction(observed);
	const limits = Object.fromEntries(
		Object.entries(isJsonObject(answered.limits) ? answered.limits : {}).filter(
			([limit]) => authoredLimits.has(limit),
		),
	);
	return (
		stableJson(withoutPlatformAnnotations({ ...answered, limits })) ===
		stableJson(withoutPlatformAnnotations(authored))
	);
}

function functionOutputs(
	context: DigitalOceanResolverContext,
	ns: FunctionsNamespace,
	observed: JsonObject,
) {
	const exec = isJsonObject(observed.exec) ? observed.exec : undefined;
	const web = (
		Array.isArray(observed.annotations) ? observed.annotations : []
	).some(
		(item) =>
			isJsonObject(item) &&
			optionalString(item, "key") === "web-export" &&
			item.value === true,
	);
	return {
		ready:
			exec !== undefined &&
			optionalString(exec, "kind") !== undefined &&
			optionalString(observed, "version") !== undefined,
		functionName: context.name,
		namespace: ns.namespace,
		// The host, not the key. `basic` never leaves this module.
		apiHost: ns.apiHost,
		...(exec !== undefined && isJsonString(exec.kind)
			? { runtime: exec.kind }
			: undefined),
		...(isJsonString(observed.version)
			? { version: observed.version }
			: undefined),
		...(web
			? {
					url: `https://${ns.apiHost.replace(/^https:\/\//u, "")}/api/v1/web/${ns.namespace}/default/${context.name}`,
				}
			: undefined),
	};
}

async function findFunction(
	context: DigitalOceanResolverContext,
	ns: FunctionsNamespace,
): Promise<JsonObject | undefined> {
	const response = await sendFunctions(context, ns, {
		method: "GET",
		path: `${actionPath(ns, context.name)}?code=true`,
	});
	return isNotFound(response)
		? undefined
		: expectOk(response, `digitalocean read function ${context.name}`);
}

function functionOwnerMark(action: JsonObject): string | undefined {
	return keyedMark(action, "annotations", OWNER_ANNOTATION);
}

function functionId(
	context: DigitalOceanResolverContext,
	ns: FunctionsNamespace,
): string {
	return `${ns.namespace}/${context.name}`;
}

async function pinnedNamespace(
	context: DigitalOceanResolverContext,
): Promise<FunctionsNamespace> {
	const ns = await functionsNamespace(context);
	refuseMovedResource(
		context,
		"function",
		functionId(context, ns),
		"desired.namespaceId",
	);
	return ns;
}

function claimFunction(
	context: DigitalOceanResolverContext,
	ns: FunctionsNamespace,
	action: JsonObject,
): OwnedResource {
	return claimOwnership(context.request, {
		label: "Function",
		name: context.name,
		physicalId: functionId(context, ns),
		evidence: {
			kind: "mark",
			field: `${OWNER_ANNOTATION} annotation`,
			value: functionOwnerMark(action),
		},
	});
}

const FUNCTION_WRITTEN_DIAGNOSTICS = Object.freeze([
	"the action was accepted by the namespace; OpenWhisk warms a container on first invoke, so the function exists but has not been proven to run",
	"the code or archive in desired.action.exec is deployed as authored: building it from a source tree is a build step this resolver does not perform, which is what keeps the same request producing the same function twice",
]);

const HTTP_CONFLICT = 409;

const FUNCTIONS_SPEC: Omit<DigitalOceanResolverSpec, "productId"> = {
	async read(context) {
		const ns = await pinnedNamespace(context);
		const observed = await findFunction(context, ns);
		if (observed === undefined) return undefined;
		refuseForeign(context, () => claimFunction(context, ns, observed));
		return outcome(
			settledAction(context),
			functionId(context, ns),
			functionOutputs(context, ns, observed),
			[],
		);
	},
	async reconcile(context) {
		const ns = await pinnedNamespace(context);
		const requested = actionBody(context, context.request.owner);
		const label = `digitalocean put function ${context.name}`;
		let observed = await findFunction(context, ns);
		if (observed === undefined) {
			const response = await sendFunctions(context, ns, {
				method: "PUT",
				authority: "create",
				path: `${actionPath(ns, context.name)}?overwrite=false`,
				json: requested,
			});
			if (response.status !== HTTP_CONFLICT) {
				return outcome(
					"create",
					functionId(context, ns),
					functionOutputs(context, ns, expectOk(response, label)),
					FUNCTION_WRITTEN_DIAGNOSTICS,
				);
			}
			observed = await findFunction(context, ns);
			if (observed === undefined) throw providerRejection(response, label);
		}
		const owned = claimFunction(context, ns, observed);
		const wanted =
			context.request.owner === undefined
				? actionBody(context, functionOwnerMark(observed))
				: requested;
		if (matchesAuthored(observed, wanted)) {
			return outcome(
				settledAction(context),
				owned.physicalId,
				functionOutputs(context, ns, observed),
				[],
			);
		}
		const written = expectOk(
			await sendFunctions(context, ns, {
				method: "PUT",
				authority: owned,
				path: `${actionPath(ns, context.name)}?overwrite=true`,
				json: wanted,
			}),
			label,
		);
		return outcome(
			"update",
			owned.physicalId,
			functionOutputs(context, ns, written),
			FUNCTION_WRITTEN_DIAGNOSTICS,
		);
	},
	async remove(context) {
		const ns = await pinnedNamespace(context);
		const observed = await findFunction(context, ns);
		if (observed === undefined) return;
		const response = await sendFunctions(context, ns, {
			method: "DELETE",
			authority: claimFunction(context, ns, observed),
			path: actionPath(ns, context.name),
		});
		if (isNotFound(response)) return;
		expectOk(response, `digitalocean delete function ${context.name}`);
	},
};

// ---------------------------------------------------------------------------
// App Platform components — read-modify-write on the app that owns them
// ---------------------------------------------------------------------------

/**
 * A worker and a job are components *inside* an app spec, not standalone
 * resources with their own ids.
 *
 * That is a fact about the API, and the wrong conclusion to draw from it is
 * that they cannot converge. `PUT /v2/apps/{id}` replaces the whole spec, so a
 * component converges by read-modify-write: read the app, replace the one
 * component this request owns, put the spec back. That is idempotent — the
 * second run finds the component already equal and writes nothing — which is
 * the only property `reconcile` actually has to have.
 *
 * Two rules keep it from being dangerous:
 *
 *   - **It never creates the app.** An app is `digitalocean.app-platform-*`'s
 *     own resource with its own resolver; a component resolver that created one
 *     would race it. A missing app is refused with the name of the resolver
 *     that should have made it.
 *   - **It only ever touches its own component.** Every other key of the spec —
 *     other services, databases, domains, ingress rules — is carried through
 *     from what was read, so a component resolver cannot drop somebody else's
 *     work as a side effect of running.
 *
 * The remaining hazard is honest and documented: two component resolvers
 * writing to one app in the same instant would have one overwrite the other's
 * read. It is the same read-modify-write race any shared-parent resource has,
 * and the diagnostic says so rather than pretending otherwise.
 */
const APP_COMPONENT_KINDS = Object.freeze(["workers", "jobs"] as const);

type AppComponentKind = (typeof APP_COMPONENT_KINDS)[number];

function byComponentName(left: JsonObject, right: JsonObject): number {
	return compareCodeUnits(
		optionalString(left, "name") ?? "",
		optionalString(right, "name") ?? "",
	);
}

interface MarkedComponent {
	readonly kind: AppComponentKind;
	readonly noun: string;
	readonly name: string;
	readonly mark: string;
	readonly component: JsonObject;
}

function componentNoun(kind: AppComponentKind): string {
	return kind === "workers" ? "worker" : "job";
}

function markedComponents(spec: JsonObject): readonly MarkedComponent[] {
	return APP_COMPONENT_KINDS.flatMap((kind) =>
		answeredList(spec, kind)
			.filter(isJsonObject)
			.flatMap((component) => {
				const mark = keyedMark(component, "envs", OWNER_ENV);
				return mark === undefined
					? []
					: [
							{
								kind,
								noun: componentNoun(kind),
								name: optionalString(component, "name") ?? "",
								mark,
								component,
							},
						];
			}),
	);
}

function belongsToRequest(
	context: DigitalOceanResolverContext,
	app: JsonObject,
	{ mark }: MarkedComponent,
): boolean {
	const { owner } = context.request;
	return owner === undefined
		? mark === appOwnerMark(app)
		: mark === owner || mark === resourceOwnerMark(owner);
}

function foreignComponentRefusal(
	context: DigitalOceanResolverContext,
	app: JsonObject,
	{ noun, name }: MarkedComponent,
	consequence: string,
	remedy: string,
): ResolverError {
	return new ResolverError(
		"RESOLVER_OWNERSHIP_UNPROVEN",
		`App Platform app ${JSON.stringify(context.name)} (${identityOf(app, `digitalocean read app ${context.name}`)}) holds ${noun} ${JSON.stringify(name)}, whose ${OWNER_ENV} environment variable belongs to a different deployment. HoBo did not change or delete the app, because that would ${consequence} the ${noun}. ${remedy}`,
		context.request.ref.productId,
	);
}

function refuseForeignComponents(
	context: DigitalOceanResolverContext,
	app: JsonObject,
): void {
	const foreign = markedComponents(nestedRecord(app, "spec")).find(
		(component) => !belongsToRequest(context, app, component),
	);
	if (foreign === undefined) return;
	throw foreignComponentRefusal(
		context,
		app,
		foreign,
		"delete",
		`Remove the ${foreign.noun} with the deployment that added it, or remove it from the app spec yourself, then delete the app again.`,
	);
}

function withAttachedComponents(
	context: DigitalOceanResolverContext,
	authored: JsonObject,
	app: JsonObject,
): JsonObject {
	const marked = markedComponents(nestedRecord(app, "spec"));
	const merged = APP_COMPONENT_KINDS.flatMap((kind) => {
		const attached = marked.filter((component) => component.kind === kind);
		if (attached.length === 0) return [];
		const own = componentsOf(authored, kind).map((component) => {
			const same = attached.find(({ name }) => name === component.name);
			if (same === undefined) return component;
			if (!belongsToRequest(context, app, same))
				throw foreignComponentRefusal(
					context,
					app,
					same,
					"overwrite",
					`Give the ${same.noun} in desired.spec another name, or remove the existing one with the deployment that added it.`,
				);
			return withMarkerEnvs(component, { [OWNER_ENV]: same.mark });
		});
		const others = attached
			.filter(({ name }) => !own.some((component) => component.name === name))
			.map(({ component }) => component);
		return [[kind, [...own, ...others].sort(byComponentName)] as const];
	});
	return { ...authored, ...Object.fromEntries(merged) };
}

/** The app this component belongs to. Required: it is not derivable. */
function ownerAppName(
	context: DigitalOceanResolverContext,
	productId: string,
): string {
	const appName = optionalString(context.desired, "appName");
	if (appName === undefined) {
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`${productId}: the request names no appName — set desired.appName to the App Platform app this component belongs to. A component lives inside one app's spec and the app is not derivable from the component's name, so it is required rather than guessed; guessing would put the workload in somebody else's app`,
			productId,
		);
	}
	return appName;
}

/** The component body the caller authored, with its name forced to ours. */
function componentSpec(
	context: DigitalOceanResolverContext,
	productId: string,
	owner: string | undefined,
) {
	const component = context.desired.component;
	if (!isJsonObject(component)) {
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`${productId}: the request carries no desired.component. A worker or job component is defined by its image or source, run command, instance size and count; this resolver forwards the component you authored and owns only its name, because inventing one would deploy something nobody wrote`,
			productId,
		);
	}
	return withMarkerEnvs(
		{ ...component, name: context.name },
		{ [OWNER_ENV]: owner },
	);
}

function pinnedParentAppId(
	context: DigitalOceanResolverContext,
): string | undefined {
	const { knownPhysicalId: pinned } = context;
	if (pinned === undefined) return undefined;
	const kind =
		context.request.ref.productId === DIGITALOCEAN_APP_WORKER_PRODUCT_ID
			? "workers"
			: "jobs";
	const suffix = `/${kind}/${context.name}`;
	if (!pinned.endsWith(suffix))
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			"the pinned physical component identity differs from its requested app component",
		);
	const appId = pinned.slice(0, -suffix.length);
	if (!appId)
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			"the pinned component has no physical app identity",
		);
	return appId;
}

async function findAppNamed(
	context: DigitalOceanResolverContext,
	appName: string,
): Promise<JsonObject | undefined> {
	return findByName(
		{
			...context,
			name: appName,
			knownPhysicalId: pinnedParentAppId(context),
		},
		APP_COLLECTION,
	);
}

function componentsOf(
	spec: JsonObject,
	kind: AppComponentKind,
): readonly JsonObject[] {
	const list = Object.hasOwn(spec, kind) ? spec[kind] : undefined;
	return Array.isArray(list) ? list.filter(isJsonObject) : [];
}

function componentOutputs(
	context: DigitalOceanResolverContext,
	kind: AppComponentKind,
	app: JsonObject,
	component: JsonObject,
) {
	const appId = optionalString(app, "id");
	const instanceSize = optionalString(component, "instance_size_slug");
	const instanceCount = optionalInteger(component, "instance_count");
	return {
		ready: appOutputs(app).ready,
		componentName: context.name,
		componentKind: kind === "workers" ? "worker" : "job",
		appName: optionalString(nestedRecord(app, "spec"), "name") ?? "",
		...(appId === undefined ? undefined : { appId }),
		...(instanceSize === undefined ? undefined : { instanceSize }),
		...(instanceCount === undefined ? undefined : { instanceCount }),
		...(kind === "jobs"
			? { runsOn: optionalString(component, "kind") ?? "UNSPECIFIED" }
			: undefined),
	};
}

/**
 * Put the app spec back with one component replaced, added, or dropped.
 *
 * Everything except the one component is carried through from what was read.
 */
function specWithComponent(
	app: JsonObject,
	kind: AppComponentKind,
	name: string,
	replacement: JsonObject | undefined,
) {
	const spec = nestedRecord(app, "spec");
	const others = componentsOf(spec, kind).filter(
		(item) => optionalString(item, "name") !== name,
	);
	const next =
		replacement === undefined
			? others
			: [...others, replacement].sort(byComponentName);
	return {
		...spec,
		...(next.length > 0 ? { [kind]: next } : undefined),
		...(next.length === 0 && kind in spec ? { [kind]: [] } : undefined),
	};
}

const COMPONENT_RACE_DIAGNOSTIC =
	"a component converges by read-modify-write on the whole app spec; two component resolvers writing to one app at the same instant would have one overwrite the other's read, so reconcile one app's components in sequence rather than concurrently";

function appComponentSpec(
	kind: AppComponentKind,
	productId: string,
): Omit<DigitalOceanResolverSpec, "productId"> {
	const noun = componentNoun(kind);

	function physicalId(
		app: JsonObject,
		context: DigitalOceanResolverContext,
	): string {
		const appId = identityOf(app, `digitalocean read app for ${context.name}`);
		return `${appId}/${kind}/${context.name}`;
	}

	function findComponent(
		app: JsonObject,
		name: string,
	): JsonObject | undefined {
		return componentsOf(nestedRecord(app, "spec"), kind).find(
			(item) => optionalString(item, "name") === name,
		);
	}

	function claimComponent(
		context: DigitalOceanResolverContext,
		app: JsonObject,
		component: JsonObject,
	): OwnedResource {
		return claimOwnership(context.request, {
			label: `App Platform ${noun}`,
			name: context.name,
			physicalId: physicalId(app, context),
			evidence: {
				kind: "mark",
				field: `${OWNER_ENV} ${noun} environment variable`,
				value: keyedMark(component, "envs", OWNER_ENV),
			},
		});
	}

	function claimParentApp(
		context: DigitalOceanResolverContext,
		app: JsonObject,
		appName: string,
	): OwnedResource {
		const { ref } = context.request;
		const pinnedAppId = pinnedParentAppId(context);
		return claimApp(
			{
				...context,
				name: appName,
				request: {
					...context.request,
					ref: {
						slot: ref.slot,
						productId: ref.productId,
						logicalId: appName,
						...(pinnedAppId !== undefined && { physicalId: pinnedAppId }),
					},
				},
			},
			app,
		);
	}

	async function putSpec(
		context: DigitalOceanResolverContext,
		parent: OwnedResource,
		spec: JsonObject,
		label: string,
	): Promise<JsonObject> {
		const updated = expectOk(
			await send(context, {
				method: "PUT",
				authority: parent,
				path: `${APP_COLLECTION.path}/${encodeURIComponent(parent.physicalId)}`,
				json: { spec },
			}),
			label,
		);
		return nestedRecord(updated, APP_COLLECTION.itemKey);
	}

	return {
		async read(context) {
			const app = await findAppNamed(context, ownerAppName(context, productId));
			if (app === undefined) return undefined;
			const component = findComponent(app, context.name);
			if (component === undefined) return undefined;
			refuseForeign(context, () => claimComponent(context, app, component));
			return outcome(
				settledAction(context),
				physicalId(app, context),
				componentOutputs(context, kind, app, component),
				[],
			);
		},
		async reconcile(context) {
			const appName = ownerAppName(context, productId);
			const requested = componentSpec(
				context,
				productId,
				context.request.owner,
			);
			const app = await findAppNamed(context, appName);
			if (app === undefined) {
				throw new ResolverError(
					"RESOLVER_PRODUCT_UNSUPPORTED",
					`${productId}: no App Platform app named ${JSON.stringify(appName)} exists. A ${noun} is a component inside an app's spec, so the app has to exist first — reconcile a ${DIGITALOCEAN_APP_SERVICE_PRODUCT_ID} (or ${DIGITALOCEAN_APP_STATIC_SITE_PRODUCT_ID}) binding for it before this one. This resolver will not create the app itself, because that would race the resolver that owns it`,
					productId,
				);
			}
			const observed = findComponent(app, context.name);
			if (observed === undefined && context.knownPhysicalId !== undefined)
				throw missingPinnedResource();
			const parent = claimParentApp(context, app, appName);
			if (observed !== undefined) claimComponent(context, app, observed);
			const wanted =
				observed !== undefined && context.request.owner === undefined
					? componentSpec(
							context,
							productId,
							keyedMark(observed, "envs", OWNER_ENV),
						)
					: requested;
			if (observed !== undefined && appSpecEqual(observed, wanted)) {
				return outcome(
					settledAction(context),
					physicalId(app, context),
					componentOutputs(context, kind, app, observed),
					[],
				);
			}
			const label =
				observed === undefined
					? `digitalocean add ${noun} ${context.name} to app ${appName}`
					: `digitalocean update ${noun} ${context.name} in app ${appName}`;
			const record = await putSpec(
				context,
				parent,
				specWithComponent(app, kind, context.name, wanted),
				label,
			);
			const component = findComponent(record, context.name) ?? wanted;
			return outcome(
				observed === undefined ? "create" : "update",
				physicalId(record, context),
				componentOutputs(context, kind, record, component),
				[
					...appDiagnostics(record),
					`the ${noun} was written into app ${appName}'s spec, which triggers a new App Platform deployment; this resolver does not poll it, so the rollout is requested, not confirmed`,
					COMPONENT_RACE_DIAGNOSTIC,
					...(kind === "jobs"
						? [
								"a job component runs on the schedule its kind names (PRE_DEPLOY, POST_DEPLOY, FAILED_DEPLOY); this resolver defines the job, it does not invoke it",
							]
						: []),
				],
			);
		},
		async remove(context) {
			const appName = ownerAppName(context, productId);
			const app = await findAppNamed(context, appName);
			// An app that is gone took its components with it, and an app that
			// never had this component is already in the wanted state.
			if (app === undefined) return;
			const component = findComponent(app, context.name);
			if (component === undefined) return;
			claimComponent(context, app, component);
			await putSpec(
				context,
				claimParentApp(context, app, appName),
				specWithComponent(app, kind, context.name, undefined),
				`digitalocean remove ${noun} ${context.name} from app ${appName}`,
			);
		},
	};
}

// ---------------------------------------------------------------------------
// Spaces — S3 on <region>.digitaloceanspaces.com, signed with SigV4
// ---------------------------------------------------------------------------

/**
 * Spaces is the one product here that does not speak to the v2 control plane.
 * It is an S3 surface on its own host, authenticated with its own key pair and
 * signed with SigV4 rather than carrying a bearer token — so it gets its own
 * guard policy, its own credential, and its own send path. Folding it into the
 * control-plane path would mean one bad config value could send a personal
 * access token to a Spaces origin, or a Spaces key to the API.
 */
async function sendSpaces(
	context: DigitalOceanResolverContext,
	call: { readonly path: string; readonly body?: string } & AuthorizedCall,
): Promise<TransportResponse> {
	const region = requiredRegion(context, DIGITALOCEAN_SPACES_PRODUCT_ID);
	const keys = context.spacesKeys;
	if (keys === undefined) {
		throw new ResolverError(
			"RESOLVER_CREDENTIAL_MISSING",
			`${DIGITALOCEAN_SPACES_PRODUCT_ID}: no Spaces credential was resolved. Construct the resolvers with resolveSpacesCredential(ref) — Spaces uses an access key pair, not the control-plane personal access token, and this package will not send one where the other belongs`,
		);
	}
	const url = spacesUrl(region, call.path);
	const credentials: AwsCredentials = {
		accessKeyId: keys.accessKeyId,
		secretAccessKey: keys.secretAccessKey,
	};
	const signed = signAwsRequest({
		method: call.method,
		url,
		...(call.body === undefined ? undefined : { body: call.body }),
		region,
		// Spaces presents itself as S3; the signing service name is what makes
		// the signature verify on their side.
		service: "s3",
		credentials,
		now: new Date(context.nowMs()),
	});
	const guarded = guardedSpacesTransport(context.transport, region);
	return guarded({
		method: call.method,
		...forwardedAuthority(context, call),
		url,
		headers: lowerCaseHeaders(signed.headers),
		...(call.body === undefined ? undefined : { body: call.body }),
		timeoutMs: DIGITALOCEAN_MAX_TIMEOUT_MS,
		maxResponseBytes: DIGITALOCEAN_MAX_RESPONSE_BYTES,
	});
}

/**
 * Fold signed header names to lower case.
 *
 * `signAwsRequest` returns `Authorization` with its conventional casing and
 * everything else lower; HTTP header names are case-insensitive, so both reach
 * the provider identically. Folding here means every request this repo composes
 * carries one convention, which is what lets a guard, a test, or a log line
 * look for `authorization` without knowing which signer produced it.
 */
function lowerCaseHeaders(headers: Readonly<Record<string, string>>) {
	const out = {};
	for (const [name, value] of Object.entries(headers)) {
		Object.assign(out, { [name.toLowerCase()]: value });
	}
	return out;
}

/** The bucket path, path-style so one host serves every bucket in a region. */
function bucketPath(context: DigitalOceanResolverContext): string {
	return `/${encodeURIComponent(context.name)}`;
}

function spacesOutputs(context: DigitalOceanResolverContext, region: string) {
	return {
		ready: true,
		bucketName: context.name,
		region,
		endpoint: `https://${context.name}.${region}.digitaloceanspaces.com`,
		s3Endpoint: `https://${region}.digitaloceanspaces.com`,
	};
}

async function bucketExists(
	context: DigitalOceanResolverContext,
): Promise<boolean> {
	const response = await sendSpaces(context, {
		method: "HEAD",
		path: bucketPath(context),
	});
	if (isNotFound(response)) return false;
	if (response.status >= 400) {
		throw providerRejection(response, `spaces read bucket ${context.name}`);
	}
	return true;
}

function bucketId(context: DigitalOceanResolverContext): string {
	return `${requiredRegion(context, DIGITALOCEAN_SPACES_PRODUCT_ID)}/${context.name}`;
}

function claimBucket(context: DigitalOceanResolverContext): OwnedResource {
	return claimOwnership(context.request, {
		label: "Spaces bucket",
		name: context.name,
		physicalId: bucketId(context),
		evidence: { kind: "recorded-id" },
	});
}

const SPACES_SPEC: Omit<DigitalOceanResolverSpec, "productId"> = {
	async read(context) {
		const region = requiredRegion(context, DIGITALOCEAN_SPACES_PRODUCT_ID);
		if (!(await bucketExists(context))) return undefined;
		refuseForeign(context, () => claimBucket(context));
		return outcome(
			settledAction(context),
			bucketId(context),
			spacesOutputs(context, region),
			[],
		);
	},
	async reconcile(context) {
		const region = requiredRegion(context, DIGITALOCEAN_SPACES_PRODUCT_ID);
		if (await bucketExists(context)) {
			return outcome(
				settledAction(context),
				claimBucket(context).physicalId,
				spacesOutputs(context, region),
				[],
			);
		}
		const label = `spaces create bucket ${context.name}`;
		const created = await sendSpaces(context, {
			method: "PUT",
			authority: "create",
			path: bucketPath(context),
		});
		if (created.status === 409) {
			throw new ResolverError(
				"RESOLVER_PROVIDER_REJECTED",
				`${label}: the bucket name is already taken. Spaces bucket names are global within a region, so this is somebody else's bucket — it is reported rather than adopted, because adopting a bucket you do not own is worse than failing`,
			);
		}
		if (created.status >= 400) throw providerRejection(created, label);
		return outcome(
			"create",
			bucketId(context),
			spacesOutputs(context, region),
			[
				"the bucket was created with Spaces' default private ACL; this resolver does not set an ACL, so a bucket meant to be public still needs one applied deliberately",
			],
		);
	},
	async remove(context) {
		if (!(await bucketExists(context))) return;
		const label = `spaces delete bucket ${context.name}`;
		const response = await sendSpaces(context, {
			method: "DELETE",
			authority: claimBucket(context),
			path: bucketPath(context),
		});
		if (response.status === 404) return;
		if (response.status === 409) {
			throw new ResolverError(
				"RESOLVER_PROVIDER_REJECTED",
				`${label}: the bucket is not empty. This resolver will not enumerate and delete objects to make a delete succeed — that is unbounded data loss dressed as cleanup. Empty the bucket deliberately, then reconcile`,
			);
		}
		if (response.status >= 400) throw providerRejection(response, label);
	},
};

// ---------------------------------------------------------------------------
// Block Storage volumes — /v2/volumes
// ---------------------------------------------------------------------------

const VOLUME_COLLECTION: Collection = Object.freeze({
	path: "/v2/volumes",
	listKey: "volumes",
	itemKey: "volume",
	nameOf: (record: JsonObject) => optionalString(record, "name"),
});

function volumeOutputs(record: JsonObject) {
	const size = optionalInteger(record, "size_gigabytes");
	const region = optionalString(nestedRecord(record, "region"), "slug");
	return {
		ready: size !== undefined && size > 0 && region !== undefined,
		...(optionalString(record, "name") !== undefined
			? { name: optionalString(record, "name") }
			: undefined),
		...(size !== undefined ? { sizeGigabytes: size } : undefined),
		...(region !== undefined ? { region } : undefined),
		...(optionalString(record, "filesystem_type") !== undefined
			? { filesystemType: optionalString(record, "filesystem_type") }
			: undefined),
	};
}

const BLOCK_STORAGE_SPEC: Omit<DigitalOceanResolverSpec, "productId"> = {
	async read(context) {
		const observed = await findByName(context, VOLUME_COLLECTION);
		if (observed === undefined) return undefined;
		refuseForeign(context, () => claimTagged(context, "Volume", observed));
		return outcome(
			settledAction(context),
			identityOf(observed, `digitalocean read volume ${context.name}`),
			volumeOutputs(observed),
			[],
		);
	},
	async reconcile(context) {
		const productId = DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID;
		const observed = await findByName(context, VOLUME_COLLECTION);
		if (observed === undefined) {
			const size = optionalInteger(context.desired, "sizeGigabytes");
			if (size === undefined) {
				throw new ResolverError(
					"RESOLVER_PRODUCT_UNSUPPORTED",
					`${productId}: the request names no sizeGigabytes — set desired.sizeGigabytes, for example 10. A volume billed at a size nobody asked for is a cost incident, so no size is invented here`,
				);
			}
			const label = `digitalocean create volume ${context.name}`;
			const created = expectOk(
				await send(context, {
					method: "POST",
					authority: "create",
					path: VOLUME_COLLECTION.path,
					json: {
						name: context.name,
						size_gigabytes: size,
						region: requiredRegion(context, productId),
						tags: ownerTags(context),
						...(optionalString(context.desired, "filesystemType") !== undefined
							? {
									filesystem_type: optionalString(
										context.desired,
										"filesystemType",
									),
								}
							: undefined),
					},
				}),
				label,
			);
			const record = nestedRecord(created, VOLUME_COLLECTION.itemKey);
			return outcome(
				"create",
				identityOf(record, label),
				volumeOutputs(record),
				[],
			);
		}
		const owned = claimTagged(context, "Volume", observed);
		const id = owned.physicalId;
		const wanted = optionalInteger(context.desired, "sizeGigabytes");
		const actual = optionalInteger(observed, "size_gigabytes");
		if (wanted === undefined || actual === undefined || wanted <= actual) {
			const diagnostics =
				wanted !== undefined && actual !== undefined && wanted < actual
					? [
							`volume is ${actual} GB but the request asks for ${wanted} GB; DigitalOcean volumes only grow, so shrinking is reported for a human rather than "fixed" by replacing the volume and destroying the data on it`,
						]
					: [];
			return outcome(
				settledAction(context),
				id,
				volumeOutputs(observed),
				diagnostics,
			);
		}
		const label = `digitalocean resize volume ${context.name}`;
		expectOk(
			await send(context, {
				method: "POST",
				authority: owned,
				path: `${VOLUME_COLLECTION.path}/${encodeURIComponent(id)}/actions`,
				json: {
					type: "resize",
					size_gigabytes: wanted,
					region: requiredRegion(context, productId),
				},
			}),
			label,
		);
		const refreshed =
			(await findByName(context, VOLUME_COLLECTION)) ?? observed;
		return outcome("update", id, volumeOutputs(refreshed), [
			"resize accepted; DigitalOcean applies it asynchronously and this resolver does not poll, and a grown volume still needs its filesystem extended inside the guest",
		]);
	},
	async remove(context) {
		const observed = await findByName(context, VOLUME_COLLECTION);
		if (observed === undefined) return;
		const label = `digitalocean delete volume ${context.name}`;
		const id = identityOf(observed, label);
		const response = await send(context, {
			method: "DELETE",
			authority: claimTagged(context, "Volume", observed),
			path: `${VOLUME_COLLECTION.path}/${encodeURIComponent(id)}`,
		});
		if (isNotFound(response)) return;
		expectOk(response, label);
	},
};

const VPC_COLLECTION: Collection = Object.freeze({
	path: "/v2/vpcs",
	listKey: "vpcs",
	itemKey: "vpc",
	nameOf: (record: JsonObject) => optionalString(record, "name"),
});

function vpcOwnerMark(record: JsonObject): string | undefined {
	const description = optionalString(record, "description");
	return description?.startsWith(OWNER_TAG_PREFIX)
		? description.slice(OWNER_TAG_PREFIX.length)
		: undefined;
}

function claimVpc(
	context: DigitalOceanResolverContext,
	record: JsonObject,
): OwnedResource {
	return claimOwnership(context.request, {
		label: "VPC network",
		name: optionalString(record, "name") ?? context.name,
		physicalId: identityOf(record, `digitalocean read vpc ${context.name}`),
		evidence: {
			kind: "mark",
			field: `${JSON.stringify(OWNER_TAG_PREFIX)} description value`,
			value: vpcOwnerMark(record),
		},
	});
}

function vpcOutcome(
	context: DigitalOceanResolverContext,
	action: ResolverAction,
	record: JsonObject,
): ResolveOutcome {
	const region = optionalString(record, "region");
	const ipRange = optionalString(record, "ip_range");
	const diagnostics: string[] = [];
	for (const [label, wanted, actual] of [
		["region", desiredRegion(context), region],
		["address range", optionalString(context.desired, "ipRange"), ipRange],
	] as const) {
		if (wanted !== undefined && actual !== undefined && wanted !== actual) {
			diagnostics.push(
				`network has ${label} ${actual} but the request asks for ${wanted}; a network is never replaced, so the drift is reported for a human`,
			);
		}
	}
	return outcome(
		action,
		identityOf(record, `digitalocean vpc ${context.name}`),
		{
			ready: region !== undefined && ipRange !== undefined,
			name: optionalString(record, "name"),
			region,
			ipRange,
			regionDefault: optionalBoolean(record, "default"),
		},
		diagnostics,
	);
}

const VPC_SPEC: Omit<DigitalOceanResolverSpec, "productId"> = {
	async read(context) {
		const observed = await findByName(context, VPC_COLLECTION);
		if (observed === undefined) return undefined;
		refuseForeign(context, () => claimVpc(context, observed));
		return vpcOutcome(context, settledAction(context), observed);
	},
	async reconcile(context) {
		const region = requiredRegion(context, DIGITALOCEAN_VPC_PRODUCT_ID);
		const observed = await findByName(context, VPC_COLLECTION);
		if (observed !== undefined) {
			claimVpc(context, observed);
			return vpcOutcome(context, settledAction(context), observed);
		}
		const { owner } = context.request;
		const created = expectOk(
			await send(context, {
				method: "POST",
				authority: "create",
				path: VPC_COLLECTION.path,
				json: {
					name: context.name,
					region,
					ip_range: optionalString(context.desired, "ipRange"),
					...(owner !== undefined && {
						description: `${OWNER_TAG_PREFIX}${owner}`,
					}),
				},
			}),
			`digitalocean create vpc ${context.name}`,
		);
		return vpcOutcome(
			context,
			"create",
			nestedRecord(created, VPC_COLLECTION.itemKey),
		);
	},
	remove: (context) => removeNamed(context, VPC_COLLECTION, claimVpc),
};

const FIREWALL_COLLECTION: Collection = Object.freeze({
	path: "/v2/firewalls",
	listKey: "firewalls",
	itemKey: "firewall",
	nameOf: (record: JsonObject) => optionalString(record, "name"),
});

const FIREWALL_PROTOCOLS = Object.freeze(["tcp", "udp", "icmp"]);
const FIREWALL_RULE_FIELDS = Object.freeze(["protocol", "ports", "addresses"]);
const FIREWALL_PORTS_PATTERN = /^(?:0|[1-9]\d{0,4}(?:-[1-9]\d{0,4})?)$/u;
const TAG_NAME_PATTERN = /^[A-Za-z0-9:_-]{1,255}$/u;

function claimFirewall(
	context: DigitalOceanResolverContext,
	record: JsonObject,
): OwnedResource {
	return claimOwnership(context.request, {
		label: "Cloud Firewall",
		name: optionalString(record, "name") ?? context.name,
		physicalId: identityOf(
			record,
			`digitalocean read firewall ${context.name}`,
		),
		evidence: { kind: "recorded-id" },
	});
}

function firewallRefusal(detail: string): ResolverError {
	return new ResolverError(
		"RESOLVER_PRODUCT_UNSUPPORTED",
		`${DIGITALOCEAN_FIREWALL_PRODUCT_ID}: ${detail}`,
	);
}

function desiredFirewallRules(
	context: DigitalOceanResolverContext,
	direction: "inbound" | "outbound",
): JsonObject[] | undefined {
	const rules = context.desired[direction];
	if (rules === undefined) return undefined;
	if (!Array.isArray(rules))
		throw firewallRefusal(`desired.${direction} must be a list of rules`);
	return rules.map((rule) => {
		const addresses =
			isJsonObject(rule) && Array.isArray(rule.addresses) ? rule.addresses : [];
		if (
			!isJsonObject(rule) ||
			!isJsonString(rule.protocol) ||
			!FIREWALL_PROTOCOLS.includes(rule.protocol) ||
			!isJsonString(rule.ports) ||
			!FIREWALL_PORTS_PATTERN.test(rule.ports) ||
			(rule.protocol === "icmp" && rule.ports !== "0") ||
			!Object.keys(rule).every((key) => FIREWALL_RULE_FIELDS.includes(key)) ||
			addresses.length === 0 ||
			!addresses.every((address) => isJsonString(address) && address !== "")
		)
			throw firewallRefusal(
				`every desired.${direction} rule needs a protocol (tcp, udp or icmp), ports ("443", "8000-9000", or "0" for all, which icmp requires), at least one address range and no other field; every rule allows traffic`,
			);
		return {
			protocol: rule.protocol,
			ports: rule.ports,
			action: "allow",
			[direction === "inbound" ? "sources" : "destinations"]: { addresses },
		};
	});
}

function requiredTargetTag(context: DigitalOceanResolverContext): string {
	const tag = optionalString(context.desired, "targetTag");
	if (tag === undefined || !TAG_NAME_PATTERN.test(tag))
		throw firewallRefusal(
			"set desired.targetTag to the tag the protected servers carry; it may contain only letters, numbers, colons, dashes and underscores, up to 255 characters",
		);
	return tag;
}

function firewallGrants(
	raw: JsonValue | undefined,
	peerKey: "sources" | "destinations",
): readonly string[] | undefined {
	if (raw === null) return [];
	const grants = new Set<string>();
	if (!Array.isArray(raw)) return undefined;
	for (const rule of raw) {
		if (!isJsonObject(rule)) return undefined;
		const protocol = optionalString(rule, "protocol");
		const statedPorts = optionalString(rule, "ports");
		const ports = statedPorts === "all" ? "0" : statedPorts;
		const peers = rule[peerKey];
		if (protocol === undefined || ports === undefined || !isJsonObject(peers))
			return undefined;
		const action = optionalString(rule, "action") ?? "allow";
		if (Object.values(peers).every((v) => !Array.isArray(v) || v.length === 0))
			grants.add(`${action} ${protocol} ${ports} without peers`);
		for (const [kind, values] of Object.entries(peers)) {
			if (values === null) continue;
			if (!Array.isArray(values)) return undefined;
			for (const value of values)
				grants.add(
					`${action} ${protocol} ${ports} ${kind} ${stableJson(value)}`,
				);
		}
	}
	return [...grants].sort(compareCodeUnits);
}

function firewallOutcome(
	context: DigitalOceanResolverContext,
	action: ResolverAction,
	record: JsonObject,
): ResolveOutcome {
	const diagnostics: string[] = [];
	for (const { direction, peerKey, actualRules } of [
		{
			direction: "inbound",
			peerKey: "sources",
			actualRules: record.inbound_rules,
		},
		{
			direction: "outbound",
			peerKey: "destinations",
			actualRules: record.outbound_rules,
		},
	] as const) {
		const wanted = desiredFirewallRules(context, direction);
		const actual = firewallGrants(actualRules, peerKey);
		if (actual === undefined) {
			diagnostics.push(
				`firewall ${direction} rules cannot be read, so what the firewall allows is unknown`,
			);
			continue;
		}
		if (wanted === undefined && direction === "outbound") continue;
		const asked = firewallGrants(wanted ?? [], peerKey) ?? [];
		if (stableJson([...asked]) !== stableJson([...actual]))
			diagnostics.push(
				`firewall ${direction} rules differ from the request; they are never rewritten here, so the drift is reported for a human`,
			);
	}
	const tags = Array.isArray(record.tags)
		? record.tags.filter(isJsonString).sort(compareCodeUnits)
		: [];
	const targetTag = optionalString(context.desired, "targetTag");
	if (targetTag !== undefined && !tags.includes(targetTag))
		diagnostics.push(
			`firewall does not cover the tag ${targetTag}, so servers carrying it are not protected by it`,
		);
	const status = optionalString(record, "status");
	if (status === "failed")
		diagnostics.push("DigitalOcean reports that applying the firewall failed");
	const pending = record.pending_changes;
	return outcome(
		action,
		identityOf(record, `digitalocean firewall ${context.name}`),
		{
			ready:
				status === "succeeded" &&
				(!Array.isArray(pending) || pending.length === 0),
			name: optionalString(record, "name"),
			status,
			tags,
		},
		diagnostics,
	);
}

async function ensureTag(
	context: DigitalOceanResolverContext,
	tag: string,
): Promise<void> {
	const label = `digitalocean ensure tag ${tag}`;
	const found = await send(context, {
		method: "GET",
		path: `/v2/tags/${encodeURIComponent(tag)}`,
	});
	const response = isNotFound(found)
		? await send(context, {
				method: "POST",
				authority: "create",
				path: "/v2/tags",
				json: { name: tag },
			})
		: found;
	const record = nestedRecord(expectOk(response, label), "tag");
	if (optionalString(record, "name") !== tag)
		throw new ResolverError(
			"RESOLVER_OUTPUT_UNPARSEABLE",
			`${label}: DigitalOcean answered with a different tag name, so the firewall would not cover the requested tag`,
		);
}

const FIREWALL_SPEC: Omit<DigitalOceanResolverSpec, "productId"> = {
	async read(context) {
		const observed = await findByName(context, FIREWALL_COLLECTION);
		if (observed === undefined) return undefined;
		refuseForeign(context, () => claimFirewall(context, observed));
		return firewallOutcome(context, settledAction(context), observed);
	},
	async reconcile(context) {
		const targetTag = requiredTargetTag(context);
		const inbound = desiredFirewallRules(context, "inbound") ?? [];
		const outbound = desiredFirewallRules(context, "outbound");
		if (outbound === undefined || outbound.length === 0)
			throw firewallRefusal(
				"the request states no outbound rule — set desired.outbound to the traffic the server may send; none is assumed",
			);
		const observed = await findByName(context, FIREWALL_COLLECTION);
		if (observed !== undefined) {
			claimFirewall(context, observed);
			return firewallOutcome(context, settledAction(context), observed);
		}
		await ensureTag(context, targetTag);
		const created = expectOk(
			await send(context, {
				method: "POST",
				authority: "create",
				path: FIREWALL_COLLECTION.path,
				json: {
					name: context.name,
					inbound_rules: inbound,
					outbound_rules: outbound,
					tags: [targetTag],
				},
			}),
			`digitalocean create firewall ${context.name}`,
		);
		return firewallOutcome(
			context,
			"create",
			nestedRecord(created, FIREWALL_COLLECTION.itemKey),
		);
	},
	remove: (context) => removeNamed(context, FIREWALL_COLLECTION, claimFirewall),
};

async function removeNamed(
	context: DigitalOceanResolverContext,
	collection: Collection,
	claim: (
		context: DigitalOceanResolverContext,
		record: JsonObject,
	) => OwnedResource,
): Promise<void> {
	const observed = await findByName(context, collection);
	if (observed === undefined) return;
	const label = `digitalocean delete ${collection.itemKey} ${context.name}`;
	const owned = claim(context, observed);
	const response = await send(context, {
		method: "DELETE",
		authority: owned,
		path: `${collection.path}/${encodeURIComponent(owned.physicalId)}`,
	});
	if (!isNotFound(response)) expectOk(response, label);
}

// ---------------------------------------------------------------------------
// DOKS clusters — /v2/kubernetes/clusters
// ---------------------------------------------------------------------------

const CLUSTER_COLLECTION: Collection = Object.freeze({
	path: "/v2/kubernetes/clusters",
	listKey: "kubernetes_clusters",
	itemKey: "kubernetes_cluster",
	nameOf: (record: JsonObject) => optionalString(record, "name"),
});

function clusterOutputs(record: JsonObject) {
	const status = optionalString(nestedRecord(record, "status"), "state");
	return {
		ready:
			status === "running" && optionalString(record, "endpoint") !== undefined,
		...(optionalString(record, "name") !== undefined
			? { name: optionalString(record, "name") }
			: undefined),
		...(optionalString(record, "region") !== undefined
			? { region: optionalString(record, "region") }
			: undefined),
		...(optionalString(record, "version") !== undefined
			? { version: optionalString(record, "version") }
			: undefined),
		...(optionalString(record, "endpoint") !== undefined
			? { endpoint: optionalString(record, "endpoint") }
			: undefined),
		...(status !== undefined ? { status } : undefined),
	};
}

/**
 * The cluster resolver allocates the *substrate*: a cluster and its node pool.
 * It deliberately does not touch workload objects — those are
 * `@hobo/provider-kubernetes`' business, resolved against this cluster's own
 * apiserver, and the `endpoint` output is the handoff between the two.
 */
const KUBERNETES_CLUSTER_SPEC: Omit<DigitalOceanResolverSpec, "productId"> = {
	async read(context) {
		const observed = await findByName(context, CLUSTER_COLLECTION);
		if (observed === undefined) return undefined;
		refuseForeign(context, () =>
			claimTagged(context, "Kubernetes cluster", observed),
		);
		return outcome(
			settledAction(context),
			identityOf(observed, `digitalocean read cluster ${context.name}`),
			clusterOutputs(observed),
			clusterDiagnostics(observed),
		);
	},
	async reconcile(context) {
		const productId = DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID;
		const observed = await findByName(context, CLUSTER_COLLECTION);
		if (observed === undefined) {
			const label = `digitalocean create cluster ${context.name}`;
			const created = expectOk(
				await send(context, {
					method: "POST",
					authority: "create",
					path: CLUSTER_COLLECTION.path,
					json: {
						name: context.name,
						region: requiredRegion(context, productId),
						version: requiredString(
							context,
							"version",
							productId,
							"1.31.1-do.0",
						),
						tags: ownerTags(context),
						node_pools: [
							{
								name: `${context.name}-pool`,
								size: requiredString(context, "size", productId, "s-2vcpu-4gb"),
								count: optionalInteger(context.desired, "nodeCount") ?? 1,
								...(optionalBoolean(context.desired, "autoScale") !== undefined
									? {
											auto_scale: optionalBoolean(context.desired, "autoScale"),
										}
									: undefined),
							},
						],
					},
				}),
				label,
			);
			const record = nestedRecord(created, CLUSTER_COLLECTION.itemKey);
			return outcome(
				"create",
				identityOf(record, label),
				clusterOutputs(record),
				clusterDiagnostics(record),
			);
		}
		// A cluster's region and Kubernetes version upgrade path are not things
		// to converge silently: an upgrade restarts every node. Drift is
		// reported and left for a human, as everywhere else here.
		return outcome(
			settledAction(context),
			claimTagged(context, "Kubernetes cluster", observed).physicalId,
			clusterOutputs(observed),
			[
				...clusterDiagnostics(observed),
				...clusterDriftDiagnostics(context, observed),
			],
		);
	},
	async remove(context) {
		const observed = await findByName(context, CLUSTER_COLLECTION);
		if (observed === undefined) return;
		const label = `digitalocean delete cluster ${context.name}`;
		const id = identityOf(observed, label);
		const response = await send(context, {
			method: "DELETE",
			authority: claimTagged(context, "Kubernetes cluster", observed),
			path: `${CLUSTER_COLLECTION.path}/${encodeURIComponent(id)}`,
		});
		if (isNotFound(response)) return;
		expectOk(response, label);
	},
};

function clusterDiagnostics(record: JsonObject): readonly string[] {
	const state = optionalString(nestedRecord(record, "status"), "state");
	return state !== undefined && state !== "running"
		? [
				`cluster is ${state}, not running: DigitalOcean provisions asynchronously and this resolver does not poll, so the create is accepted, not confirmed`,
			]
		: [];
}

function clusterDriftDiagnostics(
	context: DigitalOceanResolverContext,
	record: JsonObject,
): readonly string[] {
	const diagnostics: string[] = [];
	const wantedVersion = optionalString(context.desired, "version");
	const actualVersion = optionalString(record, "version");
	if (
		wantedVersion !== undefined &&
		actualVersion !== undefined &&
		wantedVersion !== actualVersion
	) {
		diagnostics.push(
			`cluster runs ${actualVersion} but the request asks for ${wantedVersion}; a version upgrade restarts every node, so this resolver reports it rather than triggering one`,
		);
	}
	const wantedRegion = optionalString(context.desired, "region");
	const actualRegion = optionalString(record, "region");
	if (
		wantedRegion !== undefined &&
		actualRegion !== undefined &&
		wantedRegion !== actualRegion
	) {
		diagnostics.push(
			`cluster is in ${actualRegion} but the request asks for ${wantedRegion}; a cluster's region is immutable and this resolver never replaces one`,
		);
	}
	return diagnostics;
}

// ---------------------------------------------------------------------------
// Wrapper and registry
// ---------------------------------------------------------------------------

/** Per-product behaviour; the wrapper owns credentials, naming, and refusals. */
interface DigitalOceanResolverSpec {
	readonly productId: string;
	reconcile(context: DigitalOceanResolverContext): Promise<ResolveOutcome>;
	read(
		context: DigitalOceanResolverContext,
	): Promise<ResolveOutcome | undefined>;
	remove(context: DigitalOceanResolverContext): Promise<void>;
}

/**
 * The SigV4 clock, refused rather than defaulted. A signer that reads the
 * ambient clock cannot be pinned by a test, which is the same reason the AWS
 * provider takes one.
 */
function clockOf(nowMs: DigitalOceanResolverOptions["nowMs"]): () => number {
	if (nowMs === undefined) {
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			"the digitalocean spaces resolver needs an injected nowMs (a number or a () => number). SigV4 signs a timestamp, and reading the clock inside the resolver would make a signed request untestable",
		);
	}
	if (nowMs instanceof Function) return nowMs;
	if (Number.isFinite(nowMs)) return () => nowMs;
	throw new ResolverError(
		"RESOLVER_PRODUCT_UNSUPPORTED",
		"the digitalocean spaces resolver needs an injected nowMs (a number or a () => number). SigV4 signs a timestamp, and reading the clock inside the resolver would make a signed request untestable",
	);
}

function createResolver(
	spec: DigitalOceanResolverSpec,
	options: DigitalOceanResolverOptions,
): ResourceResolver {
	const maxListPages = assertListPages(options.maxListPages);
	const signsRequests = spec.productId === DIGITALOCEAN_SPACES_PRODUCT_ID;
	if (!(options.resolveCredential instanceof Function)) {
		throw new ResolverError(
			"RESOLVER_CREDENTIAL_MISSING",
			"digitalocean resolvers need an injected resolveCredential(ref): the resolver never reads an environment variable or a credential file itself",
		);
	}

	async function contextFor(
		request: ResolveRequest,
		transport: HttpTransport,
	): Promise<DigitalOceanResolverContext> {
		if (request.ref.productId !== spec.productId) {
			throw new ResolverError(
				"RESOLVER_PRODUCT_UNSUPPORTED",
				`digitalocean resolver for ${spec.productId} was handed a request for ${JSON.stringify(request.ref.productId)}; route the request through the registry rather than picking a resolver by hand`,
				spec.productId,
			);
		}
		// The Spaces path never resolves the control-plane token, and the
		// control-plane path never resolves the Spaces keys. Keeping the two
		// exclusive is what makes "the wrong secret cannot reach this origin" a
		// property of construction rather than of care.
		// The Spaces prerequisites are demanded when the Spaces resolver is
		// actually used, not when the registry is built. A registry is a
		// catalog: building one to reconcile a Postgres cluster must not fail
		// for want of an object-storage key pair that will never be sent.
		const nowMs = signsRequests ? clockOf(options.nowMs) : () => 0;
		const token = signsRequests
			? ""
			: await resolveToken(request, options.resolveCredential);
		const spacesKeys = signsRequests
			? await resolveSpacesKeys(request, options.resolveSpacesCredential)
			: undefined;
		const context: DigitalOceanResolverContext = {
			request,
			transport,
			token,
			name: resourceName(request, spec.productId),
			desired: desiredOf(request),
			knownPhysicalId: knownPhysicalId(request),
			maxListPages,
			spacesKeys,
			nowMs,
		};
		if (signsRequests)
			refuseMovedResource(
				context,
				"Spaces bucket",
				bucketId(context),
				"desired.region and the bucket name",
			);
		return context;
	}

	return {
		providerId: DIGITALOCEAN_PROVIDER_TARGET,
		productId: spec.productId,
		async reconcile(request, transport) {
			const context = await contextFor(request, transport);
			if (context.knownPhysicalId !== undefined) {
				const observed = await spec.read(context);
				assertPinnedIdentity(context, observed);
				if (!observed) throw missingPinnedResource();
			}
			const result = await spec.reconcile(context);
			assertPinnedIdentity(context, result);
			return lifecycleOutcome(
				result,
				result.action === "noop" || result.action === "adopt",
			);
		},
		async read(request, transport) {
			const context = await contextFor(request, transport);
			const result = await spec.read(context);
			assertPinnedIdentity(context, result);
			return result === undefined ? undefined : lifecycleOutcome(result, true);
		},
		async delete(request, transport) {
			const context = await contextFor(request, transport);
			if (context.knownPhysicalId !== undefined) {
				const observed = await spec.read(context);
				assertPinnedIdentity(context, observed);
				if (!observed) return;
			}
			await spec.remove(context);
		},
	};
}

function assertPinnedIdentity(
	context: DigitalOceanResolverContext,
	result: ResolveOutcome | undefined,
): void {
	if (
		result &&
		context.knownPhysicalId !== undefined &&
		result.physicalId !== context.knownPhysicalId
	)
		throw new ResolverError(
			"RESOLVER_OUTPUT_UNPARSEABLE",
			"provider observation differs from the pinned physical resource identity",
		);
}

function lifecycleOutcome(
	result: ResolveOutcome,
	observed: boolean,
): ResolveOutcome {
	const ready =
		result.outputs.ready === true && result.diagnostics.length === 0;
	return outcome(
		result.action,
		result.physicalId,
		{ ...result.outputs, ready, operationConfirmed: observed && ready },
		result.diagnostics,
	);
}

/**
 * Every DigitalOcean resolver, id-sorted so the list is a function of the code
 * rather than of construction order. The five catalogued products that are
 * absent are named in {@link DIGITALOCEAN_UNRESOLVED_PRODUCT_IDS}, with the
 * reason.
 */
export function digitaloceanResolvers(
	options: DigitalOceanResolverOptions,
): readonly ResourceResolver[] {
	const specs: readonly DigitalOceanResolverSpec[] = [
		{
			productId: DIGITALOCEAN_APP_SERVICE_PRODUCT_ID,
			...appPlatformSpec(DIGITALOCEAN_APP_SERVICE_PRODUCT_ID),
		},
		{
			productId: DIGITALOCEAN_APP_STATIC_SITE_PRODUCT_ID,
			...appPlatformSpec(DIGITALOCEAN_APP_STATIC_SITE_PRODUCT_ID),
		},
		{
			productId: DIGITALOCEAN_APP_WORKER_PRODUCT_ID,
			...appComponentSpec("workers", DIGITALOCEAN_APP_WORKER_PRODUCT_ID),
		},
		{ productId: DIGITALOCEAN_FUNCTIONS_PRODUCT_ID, ...FUNCTIONS_SPEC },
		{
			productId: DIGITALOCEAN_APP_JOB_PRODUCT_ID,
			...appComponentSpec("jobs", DIGITALOCEAN_APP_JOB_PRODUCT_ID),
		},
		{ productId: DIGITALOCEAN_DROPLET_PRODUCT_ID, ...DROPLET_SPEC },
		{
			productId: DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID,
			...LOAD_BALANCER_SPEC,
		},
		{
			productId: DIGITALOCEAN_MANAGED_MONGODB_PRODUCT_ID,
			...databaseSpec(DIGITALOCEAN_MANAGED_MONGODB_PRODUCT_ID),
		},
		{
			productId: DIGITALOCEAN_MANAGED_MYSQL_PRODUCT_ID,
			...databaseSpec(DIGITALOCEAN_MANAGED_MYSQL_PRODUCT_ID),
		},
		{
			productId: DIGITALOCEAN_MANAGED_OPENSEARCH_PRODUCT_ID,
			...databaseSpec(DIGITALOCEAN_MANAGED_OPENSEARCH_PRODUCT_ID),
		},
		{
			productId: DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID,
			...databaseSpec(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID),
		},
		{
			productId: DIGITALOCEAN_MANAGED_VALKEY_PRODUCT_ID,
			...databaseSpec(DIGITALOCEAN_MANAGED_VALKEY_PRODUCT_ID),
		},
		{ productId: DIGITALOCEAN_SPACES_PRODUCT_ID, ...SPACES_SPEC },
		{
			productId: DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
			...BLOCK_STORAGE_SPEC,
		},
		{
			productId: DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
			...KUBERNETES_CLUSTER_SPEC,
		},
		{ productId: DIGITALOCEAN_VPC_PRODUCT_ID, ...VPC_SPEC },
		{ productId: DIGITALOCEAN_FIREWALL_PRODUCT_ID, ...FIREWALL_SPEC },
	];
	return Object.freeze(
		[...specs]
			.sort((left, right) => compareCodeUnits(left.productId, right.productId))
			.map((spec) => createResolver(spec, options)),
	);
}

/** The same resolvers, behind core's product-id lookup. */
export function digitaloceanResolverRegistry(
	options: DigitalOceanResolverOptions,
): ReturnType<typeof createResolverRegistry> {
	return createResolverRegistry(digitaloceanResolvers(options));
}
