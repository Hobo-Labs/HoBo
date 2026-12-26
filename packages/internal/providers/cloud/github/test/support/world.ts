import { readFileSync } from "node:fs";
import {
	type HttpTransport,
	type JsonValue,
	parseResolveRequest,
	type ResolveRequest,
	type TransportRequest,
	type TransportResponse,
} from "@hobo/core";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
} from "@hobo/core/json";
import { compareCodeUnits } from "@hobo/core/order";
import {
	type PactDocument,
	type PactInteraction,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { expect } from "vitest";
import {
	GITHUB_MAX_RESPONSE_BYTES,
	GITHUB_PAGES_OWNER_TRAILER,
	GITHUB_PAGES_SITE_PRODUCT_ID,
	type GithubPagesResolverOptions,
} from "../../src/index.js";
import { digestOf, SITE_V1 } from "../../src/testing.js";

export const OWNER = "hobo-fixtures";
export const REPO = "site";
export const DEPLOYMENT_OWNER = `sha256:${"a1".repeat(32)}`;
export const TOKEN = "ghp_fixtureGithubToken0123456789abcdef";
export const OIDC =
	"eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJodHRwczovL2dpdGh1Yi5jb20vaG9ibyJ9.c2lnbmF0dXJl";
export const API = "https://api.github.com";
export const PHYSICAL = `${OWNER}/${REPO}`;
const PREFIX = `/repos/${OWNER}/${REPO}`;
const TOKEN_PLACEHOLDER = "Bearer <github-token>";
const OIDC_PLACEHOLDER = "<actions-oidc-token>";

export {
	ARTIFACT_DIGEST,
	digestOf,
	RELEASE_COMMIT_MESSAGE,
	RELEASE_SITE,
	SITE_DEPLOY,
	SITE_V1,
	SITE_V2,
	siteBuild,
} from "../../src/testing.js";

export function memoryStore(...blobs: Uint8Array[]) {
	const map = new Map(blobs.map((bytes) => [digestOf(bytes), bytes]));
	const reads: string[] = [];
	return {
		map,
		reads,
		async get(digest: string) {
			reads.push(digest);
			return map.get(digest);
		},
	};
}

const PACT_URL = new URL(
	"../../contracts/provider-github-pages.pact.json",
	import.meta.url,
);

function objectOf(value: JsonValue | undefined): JsonObject | undefined {
	return isJsonObject(value) ? value : undefined;
}

function withQueryInPath(interaction: JsonValue): JsonValue {
	const record = objectOf(interaction);
	const recorded = objectOf(record?.request);
	if (!record || !recorded) return interaction;
	const { query, ...request } = recorded;
	return {
		...record,
		request: isJsonString(query)
			? { ...request, path: `${String(request.path)}?${query}` }
			: request,
	};
}

function loadPagesPact(): PactDocument {
	const raw: JsonValue = JSON.parse(readFileSync(PACT_URL, "utf8"));
	const document = objectOf(raw);
	if (!document || !isJsonArray(document.interactions))
		throw new Error(`world: ${PACT_URL.pathname} is not a pact document`);
	return parsePactDocument(
		{ ...document, interactions: document.interactions.map(withQueryInPath) },
		PACT_URL.pathname,
	);
}

export const PAGES_PACT = loadPagesPact();

function field<T>(value: T, ...keys: string[]): JsonValue | undefined {
	let current: JsonValue | undefined = isJsonObject(value) ? value : undefined;
	for (const key of keys)
		current = isJsonObject(current) ? current[key] : undefined;
	return current;
}

function elements<T>(value: T): readonly JsonValue[] {
	return isJsonArray(value) ? value : [];
}

const selectorOf = (interaction: PactInteraction) =>
	`${interaction.request.method} ${interaction.request.path}`;
const at = (method: string, path: string) => `${method} ${PREFIX}${path}`;

const SLOT = {
	repo: at("GET", ""),
	pages: at("GET", "/pages"),
	build: at("GET", "/pages/builds/latest"),
	blobs: at("POST", "/git/blobs"),
	createRef: at("POST", "/git/refs"),
	deploy: at("POST", "/pages/deployments"),
	deployments: at("GET", "/deployments?environment=github-pages&per_page=30"),
	branch: (name: string) => at("GET", `/git/ref/heads/${name}`),
	update: (name: string) => at("PATCH", `/git/refs/heads/${name}`),
	statuses: (id: JsonValue | undefined) =>
		at("GET", `/deployments/${String(id)}/statuses?per_page=1`),
	pagesDeployment: (id: JsonValue | undefined) =>
		at("GET", `/pages/deployments/${String(id)}`),
};
const BRANCHES = ["gh-pages", "main"] as const;
const BUILD_BUILD_VERSION = "a0c9daf45e98407cb437743cec9e0da25c7744fa";

function interactionsAt(selector: string): readonly PactInteraction[] {
	return PAGES_PACT.interactions.filter(
		(interaction) => selectorOf(interaction) === selector,
	);
}

function describedBy(
	selector: string,
	what: string,
	matches: (interaction: PactInteraction) => boolean,
): string {
	const found = interactionsAt(selector).find(matches);
	if (found === undefined)
		throw new Error(`world: the pact records no ${what} for ${selector}`);
	return found.description;
}

const byStatus = (status: number) => (interaction: PactInteraction) =>
	interaction.response.status === status;

interface Snapshot {
	readonly [selector: string]: string;
}

export function snapshotKey(state: Snapshot): string {
	return JSON.stringify(
		Object.entries(state).sort(([left], [right]) =>
			compareCodeUnits(left, right),
		),
	);
}

function answering(snapshot: Snapshot, selector: string): PactInteraction {
	const description = snapshot[selector];
	const found =
		description === undefined
			? interactionsAt(selector)[0]
			: PAGES_PACT.interactions.find(
					(interaction) => interaction.description === description,
				);
	if (found === undefined)
		throw new Error(`world: the pact records nothing for ${selector}`);
	return found;
}

const bodyAt = (snapshot: Snapshot, selector: string) =>
	answering(snapshot, selector).response.body;

function headOf(snapshot: Snapshot, branch: string): string | undefined {
	const sha = field(bodyAt(snapshot, SLOT.branch(branch)), "object", "sha");
	return isJsonString(sha) ? sha : undefined;
}

function sourceOf(snapshot: Snapshot): string | undefined {
	const pages = bodyAt(snapshot, SLOT.pages);
	const branch = field(pages, "source", "branch");
	return field(pages, "build_type") === "legacy" && isJsonString(branch)
		? branch
		: undefined;
}

function deploymentsOf(snapshot: Snapshot): readonly JsonValue[] {
	return elements(bodyAt(snapshot, SLOT.deployments));
}

interface Commit {
	readonly tree: string;
	readonly parents: readonly string[];
	readonly message: string;
}

function recordedCommits(): ReadonlyMap<string, Commit> {
	const commits = new Map<string, Commit>();
	for (const interaction of PAGES_PACT.interactions) {
		const { body } = interaction.response;
		const sha = field(body, "sha");
		const tree = field(body, "tree", "sha");
		const message = field(body, "message");
		if (
			interaction.request.method === "GET" &&
			interaction.request.path.startsWith(`${PREFIX}/git/commits/`) &&
			isJsonString(sha) &&
			isJsonString(tree) &&
			isJsonString(message)
		)
			commits.set(sha, {
				tree,
				message,
				parents: elements(field(body, "parents")).flatMap((parent) => {
					const id = field(parent, "sha");
					return isJsonString(id) ? [id] : [];
				}),
			});
	}
	return commits;
}

interface Entry {
	readonly mode: string;
	readonly type: string;
	readonly sha: string;
}

function recordedTrees(): ReadonlyMap<string, ReadonlyMap<string, Entry>> {
	const trees = new Map<string, ReadonlyMap<string, Entry>>();
	for (const interaction of PAGES_PACT.interactions) {
		const { body } = interaction.response;
		const sha = field(body, "sha");
		if (
			interaction.request.method !== "GET" ||
			!interaction.request.path.startsWith(`${PREFIX}/git/trees/`) ||
			!isJsonString(sha)
		)
			continue;
		const entries = new Map<string, Entry>();
		for (const entry of elements(field(body, "tree"))) {
			const path = field(entry, "path");
			const mode = field(entry, "mode");
			const type = field(entry, "type");
			const id = field(entry, "sha");
			if (
				isJsonString(path) &&
				!path.includes("/") &&
				isJsonString(mode) &&
				isJsonString(type) &&
				isJsonString(id)
			)
				entries.set(path, { mode, type, sha: id });
		}
		trees.set(sha, entries);
	}
	return trees;
}

const COMMITS = recordedCommits();
const TREES = recordedTrees();

function buildOf(sha: string, status: string): string {
	return describedBy(
		SLOT.build,
		`Pages build ${status} on ${sha}`,
		(interaction) =>
			field(interaction.response.body, "commit") === sha &&
			field(interaction.response.body, "status") === status,
	);
}

function branchAt(branch: string, sha: string): string {
	return describedBy(
		SLOT.branch(branch),
		`${branch} head at ${sha}`,
		(interaction) => field(interaction.response.body, "object", "sha") === sha,
	);
}

function statusOf(id: JsonValue | undefined, state: string): string {
	return describedBy(
		SLOT.statuses(id),
		`${state} status of environment deployment ${String(id)}`,
		(interaction) =>
			field(elements(interaction.response.body)[0], "state") === state,
	);
}

function pagesDeploymentStatus(
	version: JsonValue | undefined,
	status: string,
): Snapshot {
	const selector = SLOT.pagesDeployment(version);
	if (interactionsAt(selector).length === 0) return {};
	return {
		[selector]: describedBy(
			selector,
			`Pages deployment ${status}`,
			(interaction) => field(interaction.response.body, "status") === status,
		),
	};
}

function environmentState(status: string): string {
	if (status === "succeed") return "success";
	return /failed|cancelled|error|lost/u.test(status)
		? "failure"
		: "in_progress";
}

function newestOf(snapshot: Snapshot, version: string): JsonValue | undefined {
	return field(
		deploymentsOf(snapshot).find(
			(deployment) => field(deployment, "sha") === version,
		),
		"id",
	);
}

function settled(
	snapshot: Snapshot,
	version: string,
	status: string,
): Snapshot {
	const id = newestOf(snapshot, version);
	if (id === undefined) throw new Error(`world: no deployment of ${version}`);
	const state = environmentState(status);
	const deactivated: Record<string, string> = {};
	if (state === "success")
		for (const deployment of deploymentsOf(snapshot)) {
			const other = field(deployment, "id");
			const current = field(
				elements(bodyAt(snapshot, SLOT.statuses(other)))[0],
				"state",
			);
			if (other !== id && current === "success")
				deactivated[SLOT.statuses(other)] = statusOf(other, "inactive");
		}
	return {
		...snapshot,
		...pagesDeploymentStatus(version, status),
		[SLOT.statuses(id)]: statusOf(id, state),
		...deactivated,
	};
}

function deployed(snapshot: Snapshot, version: string): Snapshot {
	const before = deploymentsOf(snapshot).map((entry) => field(entry, "id"));
	const listing = interactionsAt(SLOT.deployments).find((interaction) => {
		const listed = elements(interaction.response.body);
		return (
			listed.length === before.length + 1 &&
			field(listed[0], "sha") === version &&
			listed
				.slice(1)
				.every((entry, index) => field(entry, "id") === before[index])
		);
	});
	if (listing === undefined)
		throw new Error(
			`world: the pact lists no deployment of ${version} after ${before.join(", ")}`,
		);
	const id = field(elements(listing.response.body)[0], "id");
	return {
		...snapshot,
		[SLOT.deployments]: listing.description,
		[SLOT.statuses(id)]: statusOf(id, "queued"),
		...pagesDeploymentStatus(version, "deployment_queued"),
	};
}

export interface WorldOptions {
	readonly buildType?: "legacy" | "workflow";
	readonly pages?: boolean;
	readonly sourceBranch?: string;
	readonly sourcePath?: "/" | "/docs";
	readonly push?: boolean;
	readonly writable?: boolean;
	readonly visible?: boolean;
	readonly deploymentIds?: "build-version" | "minted";
}

function initialSnapshot(options: WorldOptions): Snapshot {
	const workflow = options.buildType === "workflow";
	const branch = options.sourceBranch ?? "gh-pages";
	const path = options.sourcePath ?? "/";
	return {
		[SLOT.repo]:
			options.visible === false
				? describedBy(SLOT.repo, "invisible repository", byStatus(404))
				: describedBy(
						SLOT.repo,
						"repository read",
						(interaction) =>
							interaction.response.status === 200 &&
							field(interaction.response.body, "permissions", "push") ===
								(options.push ?? true),
					),
		[SLOT.pages]:
			options.pages === false
				? describedBy(SLOT.pages, "disabled Pages site", byStatus(404))
				: describedBy(SLOT.pages, "Pages site", (interaction) => {
						const { body } = interaction.response;
						return workflow
							? field(body, "build_type") === "workflow"
							: field(body, "build_type") === "legacy" &&
									field(body, "source", "branch") === branch &&
									field(body, "source", "path") === path;
					}),
		...Object.fromEntries(
			BRANCHES.map((name) => [
				SLOT.branch(name),
				describedBy(SLOT.branch(name), "absent branch", byStatus(404)),
			]),
		),
		[SLOT.build]: describedBy(SLOT.build, "absent build", byStatus(404)),
		[SLOT.deployments]: describedBy(
			SLOT.deployments,
			"empty deployment listing",
			(interaction) => elements(interaction.response.body).length === 0,
		),
		[SLOT.pagesDeployment(BUILD_BUILD_VERSION)]: describedBy(
			SLOT.pagesDeployment(BUILD_BUILD_VERSION),
			"absent Pages deployment",
			byStatus(404),
		),
		...(options.writable === false
			? {
					[SLOT.blobs]: describedBy(
						SLOT.blobs,
						"permission refusal",
						byStatus(403),
					),
				}
			: undefined),
		...(options.deploymentIds === "minted"
			? {
					[SLOT.deploy]: describedBy(
						SLOT.deploy,
						"minted deployment id",
						(interaction) =>
							isJsonNumber(field(interaction.response.body, "id")),
					),
				}
			: undefined),
	};
}

const matches = (prefix: string | undefined, path: string) =>
	prefix !== undefined && path.startsWith(prefix);

function refWrite(request: TransportRequest): string | undefined {
	const path = new URL(request.url).pathname.slice(PREFIX.length);
	const writesRef =
		(request.method === "POST" && path === "/git/refs") ||
		(request.method === "PATCH" && path.startsWith("/git/refs/heads/"));
	if (!writesRef || request.body === undefined) return undefined;
	const sha = objectOf(JSON.parse(request.body))?.sha;
	return isJsonString(sha) ? sha : undefined;
}

function bodyWithPlaceholder(body: string | undefined): string | undefined {
	if (body === undefined || body === "") return body;
	const parsed = objectOf(JSON.parse(body));
	if (!parsed || parsed.oidc_token === undefined) return body;
	if (parsed.oidc_token !== OIDC)
		throw new Error("world: the request carries another Actions OIDC token");
	return JSON.stringify({ ...parsed, oidc_token: OIDC_PLACEHOLDER });
}

const TRAILER = new RegExp(
	`\n\n${GITHUB_PAGES_OWNER_TRAILER}: [0-9a-f]{40}$`,
	"u",
);
const RECORDED_TRAILER = `\n\n${GITHUB_PAGES_OWNER_TRAILER}: ${"a1".repeat(20)}`;

interface TrailedCommit {
	readonly body: string;
	readonly trailer: string;
}

function underRecordedTrailer(body: string | undefined): TrailedCommit {
	const commit = objectOf(JSON.parse(body ?? "null"));
	const message = commit?.message;
	if (!isJsonString(message))
		throw new Error("world: a commit was sent without a message");
	const trailer = TRAILER.exec(message)?.[0] ?? "";
	const subject = message.slice(0, message.length - trailer.length);
	return {
		body: JSON.stringify({ ...commit, message: subject + RECORDED_TRAILER }),
		trailer,
	};
}

export interface PagesBuild {
	readonly commit: string;
	status: string;
}

export interface WorldFaults {
	lostBefore: string | undefined;
	dropReply: string | undefined;
	oversizeReads: string | undefined;
	status: { prefix: string; status: number; message?: string } | undefined;
	racingWriter: boolean;
	rewindOnCommit: boolean;
	rateLimitOnce: boolean;
	secondaryRateLimitOnce: boolean;
	hideDeploymentStatusReads: number;
	latestDeploymentStates: readonly string[] | undefined;
	autoBuild: boolean;
}

export function githubWorld(options: WorldOptions = {}) {
	const requests: TransportRequest[] = [];
	const opened: PactWorld[] = [];
	const names = new Map<string, string>();
	const snapshots = new Map<string, Snapshot>();
	let snapshot = initialSnapshot(options);
	const builds: PagesBuild[] = [];
	const trailers = new Map<string, string>();
	let phase:
		| {
				world: PactWorld;
				autoBuild: boolean;
				writing: string | undefined;
				unrecorded: ReadonlyMap<string, Error>;
		  }
		| undefined;
	const faults: WorldFaults = {
		lostBefore: undefined,
		dropReply: undefined,
		oversizeReads: undefined,
		status: undefined,
		racingWriter: false,
		rewindOnCommit: false,
		rateLimitOnce: false,
		secondaryRateLimitOnce: false,
		hideDeploymentStatusReads: 0,
		latestDeploymentStates: undefined,
		autoBuild: true,
	};

	function nameOf(state: Snapshot): string {
		const key = snapshotKey(state);
		const known = names.get(key);
		if (known !== undefined) return known;
		const name = `state-${names.size}`;
		names.set(key, name);
		snapshots.set(name, state);
		return name;
	}

	function moved(state: Snapshot, branch: string, sha: string): Snapshot {
		const builds =
			faults.autoBuild && sourceOf(state) === branch
				? { [SLOT.build]: buildOf(sha, "building") }
				: undefined;
		return {
			...state,
			[SLOT.branch(branch)]: branchAt(branch, sha),
			...builds,
		};
	}

	function transitionsFrom(state: Snapshot, writing: string | undefined) {
		const writes = (interaction: PactInteraction) =>
			writing === undefined ||
			field(interaction.request.body, "sha") === writing;
		const targets: Record<string, Snapshot> = {};
		const unrecorded = new Map<string, Error>();
		const target = (selector: string, next: () => Snapshot) => {
			try {
				targets[selector] = next();
			} catch (error) {
				unrecorded.set(
					selector,
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		};
		const source = sourceOf(state);
		if (source !== undefined) {
			const created = interactionsAt(SLOT.createRef).find(
				(interaction) =>
					interaction.response.status === 201 &&
					field(interaction.request.body, "ref") === `refs/heads/${source}` &&
					writes(interaction),
			);
			const sha = field(created?.response.body, "object", "sha");
			if (isJsonString(sha))
				target(SLOT.createRef, () => moved(state, source, sha));
			const head = headOf(state, source);
			if (head !== undefined)
				target(at("POST", "/pages/builds"), () => ({
					...state,
					[SLOT.build]: buildOf(head, "queued"),
				}));
		}
		for (const branch of BRANCHES) {
			const sha = field(
				interactionsAt(SLOT.update(branch)).find(
					(interaction) => byStatus(200)(interaction) && writes(interaction),
				)?.response.body,
				"object",
				"sha",
			);
			if (isJsonString(sha))
				target(SLOT.update(branch), () => moved(state, branch, sha));
		}
		target(at("DELETE", "/pages"), () => ({
			...state,
			[SLOT.pages]: describedBy(SLOT.pages, "unpublished site", byStatus(404)),
		}));
		if (field(bodyAt(state, SLOT.pages), "build_type") === "workflow")
			target(SLOT.deploy, () => deployed(state, BUILD_BUILD_VERSION));
		return { targets, unrecorded };
	}

	function current(writing: string | undefined) {
		if (
			phase !== undefined &&
			phase.autoBuild === faults.autoBuild &&
			phase.writing === writing
		)
			return phase;
		const { targets, unrecorded } = transitionsFrom(snapshot, writing);
		const lifecycle: PactLifecycle = {
			initial: nameOf(snapshot),
			created: nameOf(targets[SLOT.createRef] ?? snapshot),
			creates: [
				SLOT.createRef,
				SLOT.deploy,
				at("POST", "/pages/builds"),
			].filter((selector) => selector in targets),
			answers: Object.fromEntries(
				[snapshot, ...Object.values(targets)].map((state) => [
					nameOf(state),
					state,
				]),
			),
			transitions: Object.fromEntries(
				Object.entries(targets).map(([selector, state]) => [
					selector,
					nameOf(state),
				]),
			),
		};
		const world = pactBackedTransport(PAGES_PACT, { lifecycle });
		opened.push(world);
		phase = { world, autoBuild: faults.autoBuild, writing, unrecorded };
		return phase;
	}

	function enter(next: Snapshot) {
		if (next[SLOT.build] !== snapshot[SLOT.build]) recordBuild(next);
		snapshot = next;
		phase = undefined;
	}

	function recordBuild(state: Snapshot) {
		const body = bodyAt(state, SLOT.build);
		const status = field(body, "status");
		const commit = field(body, "commit");
		const latest = builds.at(-1);
		if (
			isJsonString(status) &&
			isJsonString(commit) &&
			(latest?.status !== status || latest.commit !== commit)
		)
			builds.push(pagesBuild(commit, status));
	}

	function pagesBuild(commit: string, initial: string): PagesBuild {
		let current = initial;
		return {
			commit,
			get status() {
				return current;
			},
			set status(next: string) {
				current = next;
				enter({ ...snapshot, [SLOT.build]: buildOf(commit, next) });
			},
		};
	}

	function withSentTrailer(value: JsonValue): JsonValue {
		if (isJsonArray(value)) return value.map(withSentTrailer);
		const { sha, message, commit } = objectOf(value) ?? {};
		if (!isJsonString(sha)) return value;
		const trailer = trailers.get(sha);
		if (trailer === undefined) return value;
		const resigned = (text: JsonValue | undefined) =>
			isJsonString(text) ? text.replace(RECORDED_TRAILER, trailer) : null;
		const listed = objectOf(commit);
		return listed === undefined
			? { ...objectOf(value), message: resigned(message) }
			: {
					...objectOf(value),
					commit: { ...listed, message: resigned(listed.message) },
				};
	}

	async function replayCommits(
		request: TransportRequest,
		override?: readonly [string, string],
	): Promise<TransportResponse> {
		const path = new URL(request.url).pathname.slice(PREFIX.length);
		if (request.method === "POST" && path === "/git/commits") {
			const { body, trailer } = underRecordedTrailer(request.body);
			const response = await replay({ ...request, body }, override);
			const sha =
				response.status === 201
					? field(JSON.parse(response.body), "sha")
					: undefined;
			if (isJsonString(sha)) trailers.set(sha, trailer);
			return response;
		}
		const response = await replay(request, override);
		if (
			response.status !== 200 ||
			!(path === "/commits" || path.startsWith("/git/commits/"))
		)
			return response;
		return {
			...response,
			body: JSON.stringify(withSentTrailer(JSON.parse(response.body))),
		};
	}

	async function replay(
		request: TransportRequest,
		override?: readonly [string, string],
	): Promise<TransportResponse> {
		const prior = override ? snapshot[override[0]] : undefined;
		if (override) enter({ ...snapshot, [override[0]]: override[1] });
		const { world, unrecorded } = current(refWrite(request));
		const before = world.state();
		const body = bodyWithPlaceholder(request.body);
		const response = await world.transport({
			...request,
			headers: { ...request.headers, authorization: TOKEN_PLACEHOLDER },
			...(body === undefined ? undefined : { body }),
		});
		const url = new URL(request.url);
		const missing = unrecorded.get(
			`${request.method} ${url.pathname}${url.search}`,
		);
		if (response.status < 300 && missing !== undefined) throw missing;
		const after = snapshots.get(world.state()) ?? snapshot;
		if (world.state() !== before) enter(after);
		if (override) {
			const { [override[0]]: _, ...rest } = after;
			enter(prior === undefined ? rest : { ...rest, [override[0]]: prior });
		}
		return response;
	}

	function refusal(selector: string): readonly [string, string] | undefined {
		if (faults.rateLimitOnce) {
			faults.rateLimitOnce = false;
			return [
				selector,
				describedBy(
					selector,
					"primary rate limit",
					(interaction) =>
						interaction.response.headers?.["x-ratelimit-remaining"] === "0",
				),
			];
		}
		if (faults.secondaryRateLimitOnce) {
			faults.secondaryRateLimitOnce = false;
			return [
				selector,
				describedBy(
					selector,
					"secondary rate limit",
					(interaction) =>
						interaction.response.headers?.["retry-after"] !== undefined,
				),
			];
		}
		return undefined;
	}

	const transport: HttpTransport = async (request) => {
		requests.push(request);
		const url = new URL(request.url);
		if (url.origin !== API || !url.pathname.startsWith(PREFIX))
			throw new Error(`world: unexpected url ${url.origin}${url.pathname}`);
		const path = url.pathname.slice(PREFIX.length);
		const selector = `${request.method} ${url.pathname}${url.search}`;
		const limited = refusal(selector);
		if (limited) return replay(request, limited);
		if (request.headers.authorization !== `Bearer ${TOKEN}`)
			return replay(request, [
				selector,
				describedBy(selector, "credential refusal", byStatus(401)),
			]);
		const mutation = request.method !== "GET";
		if (mutation && matches(faults.lostBefore, path)) {
			faults.lostBefore = undefined;
			throw new Error("socket hang up");
		}
		let override: readonly [string, string] | undefined;
		const injected = faults.status;
		if (mutation && injected && path.startsWith(injected.prefix)) {
			faults.status = undefined;
			override = [
				selector,
				describedBy(
					selector,
					`${injected.status} refusal`,
					(interaction) =>
						interaction.response.status === injected.status &&
						(injected.message === undefined ||
							field(interaction.response.body, "message") === injected.message),
				),
			];
		}
		if (mutation && faults.rewindOnCommit && path === "/git/commits") {
			faults.rewindOnCommit = false;
			let rewound = snapshot;
			for (const branch of BRANCHES) {
				const head = headOf(snapshot, branch);
				const parent = head ? COMMITS.get(head)?.parents[0] : undefined;
				if (parent !== undefined)
					rewound = {
						...rewound,
						[SLOT.branch(branch)]: branchAt(branch, parent),
					};
			}
			enter(rewound);
		}
		if (
			request.method === "PATCH" &&
			faults.racingWriter &&
			path.startsWith("/git/refs/heads/")
		) {
			faults.racingWriter = false;
			const branch = path.slice("/git/refs/heads/".length);
			const head = headOf(snapshot, branch);
			const sent: JsonValue = JSON.parse(request.body ?? "null");
			const target = field(sent, "sha");
			const foreign = [...COMMITS].find(
				([sha, commit]) =>
					sha !== target && head !== undefined && commit.parents.includes(head),
			)?.[0];
			if (foreign === undefined)
				throw new Error(
					`world: the pact records no foreign commit on ${branch}`,
				);
			enter({
				...snapshot,
				[SLOT.branch(branch)]: branchAt(branch, foreign),
				[SLOT.update(branch)]: describedBy(
					SLOT.update(branch),
					"non-fast-forward refusal",
					byStatus(422),
				),
			});
		}
		if (
			request.method === "GET" &&
			faults.hideDeploymentStatusReads > 0 &&
			path.startsWith("/pages/deployments/")
		) {
			faults.hideDeploymentStatusReads -= 1;
			override = [
				selector,
				describedBy(selector, "hidden Pages deployment", byStatus(404)),
			];
		}
		const response = await replayCommits(request, override);
		const states = faults.latestDeploymentStates;
		if (states !== undefined && path.endsWith("/statuses"))
			return {
				...response,
				body: JSON.stringify(states.map((state) => ({ state }))),
			};
		if (mutation && matches(faults.dropReply, path)) {
			faults.dropReply = undefined;
			throw new Error("ETIMEDOUT");
		}
		if (
			!mutation &&
			response.status === 200 &&
			matches(faults.oversizeReads, path)
		)
			return {
				...response,
				body: response.body.padEnd(GITHUB_MAX_RESPONSE_BYTES + 1),
			};
		return response;
	};

	return {
		transport,
		requests,
		faults,
		refs: {
			get: (branch: string): string | undefined => headOf(snapshot, branch),
		},
		builds,
		commits: COMMITS,
		trees: TREES,
		get deployments() {
			return deploymentsOf(snapshot)
				.map((entry) => ({
					version: field(entry, "sha"),
					environmentId: field(entry, "id"),
				}))
				.reverse();
		},
		pages: () => {
			const answer = answering(snapshot, SLOT.pages);
			return answer.response.status === 200 ? answer.response.body : undefined;
		},
		finishBuild(status: "built" | "errored" = "built") {
			const commit = field(bodyAt(snapshot, SLOT.build), "commit");
			if (isJsonString(commit))
				enter({ ...snapshot, [SLOT.build]: buildOf(commit, status) });
		},
		publishedTree(branch = "gh-pages", path: "/" | "/docs" = "/") {
			const head = headOf(snapshot, branch);
			const root = head ? COMMITS.get(head)?.tree : undefined;
			if (!root || path === "/") return root;
			return TREES.get(root)?.get("docs")?.sha;
		},
		mutations: () => requests.filter((request) => request.method !== "GET"),
		head(branch = "gh-pages"): string {
			const sha = headOf(snapshot, branch);
			if (sha === undefined) throw new Error(`world: no branch ${branch}`);
			return sha;
		},
		setDeploymentStatus(version: JsonValue | undefined, status: string) {
			enter(settled(snapshot, String(version), status));
		},
		foreignBranch(branch = "gh-pages", message = "foreign writer") {
			const foreign = [...COMMITS].find(
				([, commit]) => commit.message === message,
			)?.[0];
			if (foreign === undefined)
				throw new Error("world: the pact records no foreign commit");
			enter({ ...snapshot, [SLOT.branch(branch)]: branchAt(branch, foreign) });
		},
		served(): string {
			if (answering(snapshot, SLOT.pages).response.status !== 200)
				return "nothing";
			const deployments = deploymentsOf(snapshot).map((entry) => [
				field(entry, "id"),
				field(entry, "sha"),
			]);
			const heads = BRANCHES.flatMap((branch) => {
				const head = headOf(snapshot, branch);
				return head === undefined
					? []
					: [[branch, head, trailers.get(head) ?? null, builds.length]];
			});
			return deployments.length + heads.length === 0
				? "nothing"
				: JSON.stringify({ deployments, heads });
		},
		foreignDeployment(version: string) {
			enter(settled(deployed(snapshot, version), version, "succeed"));
		},
		assertPactHonoured() {
			for (const world of opened) {
				expect(world.countUnmatched()).toBe(0);
				expect(world.fidelityViolations()).toEqual([]);
			}
		},
	};
}

export function options(
	store: { get(digest: string): Promise<Uint8Array | undefined> },
	overrides: Partial<GithubPagesResolverOptions> = {},
): GithubPagesResolverOptions {
	return {
		api: { kind: "github.com" },
		resolveCredential: async () => TOKEN,
		artifacts: store,
		retryDelaysMs: [],
		...overrides,
	};
}

export type DesiredOverrides = Readonly<Record<string, JsonValue | undefined>>;

export function request(
	overrides: DesiredOverrides = {},
	physicalId?: string,
	observed?: Record<string, JsonValue>,
): ResolveRequest {
	const merged = {
		owner: OWNER,
		repo: REPO,
		publishMode: "branch",
		branch: "gh-pages",
		path: "/",
		artifactDigest: SITE_V1.digest,
		...overrides,
	};
	const desired: Record<string, JsonValue> = Object.fromEntries(
		Object.entries(merged).flatMap(([key, value]) =>
			value === undefined ? [] : [[key, value] as const],
		),
	);
	return parseResolveRequest({
		ref: {
			slot: "web",
			productId: GITHUB_PAGES_SITE_PRODUCT_ID,
			logicalId: "docs-site",
			...(physicalId ? { physicalId } : undefined),
		},
		desired,
		owner: DEPLOYMENT_OWNER,
		...(observed ? { observed } : undefined),
		credentialRef: "vault://cd/github/pages",
	});
}
