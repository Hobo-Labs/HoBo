import { setTimeout } from "node:timers/promises";
import {
	type AuthorizedCall,
	claimOwnership,
	createResolverRegistry,
	type FoundResource,
	guardTransport,
	type HttpTransport,
	type OwnedResource,
	parseResolveRequest,
	RESOLVER_CONTRACT,
	type ResolveOutcome,
	type ResolveRequest,
	type ResolverAction,
	ResolverError,
	type ResourceResolver,
	resourceOwnerMark,
	TransportGuardError,
	type TransportMethod,
	type TransportResponse,
} from "@hobo/core";
import type { JsonObject, JsonValue } from "@hobo/core/json";
import {
	isJsonArray,
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";
import {
	GITHUB_API_VERSION,
	GITHUB_MAX_RESPONSE_BYTES,
	GITHUB_TIMEOUT_MS,
	type GithubApiBinding,
	parseGithubApiBinding,
} from "./api.js";
import {
	fail,
	GITHUB_PAGES_SITE_PRODUCT_ID,
	GITHUB_PROVIDER_ID,
	githubProductRefusal,
	refuse,
	refuseHttpStatus,
	reject,
	unparseable,
	unsupported,
} from "./errors.js";
import {
	GITHUB_BLOB_UPLOAD_MAX_BYTES,
	loadSiteContent,
	parseSha256Digest,
	parseStaticSiteTree,
	readSiteBlob,
	type SiteContent,
} from "./site-tree.js";

export const GITHUB_PAGES_PUBLISH_MODES = Object.freeze([
	"branch",
	"pages-deployment",
] as const);
export type GithubPagesPublishMode =
	(typeof GITHUB_PAGES_PUBLISH_MODES)[number];

export const GITHUB_PAGES_DIRECTIVES = Object.freeze([
	"commitMessage",
	"onDelete",
] as const);

export const GITHUB_PAGES_DELETE_ACTIONS = Object.freeze([
	"unpublish",
	"retain",
] as const);

const DEPLOYMENT_ENDED: ReadonlySet<JsonValue | undefined> = new Set([
	"inactive",
	"failure",
	"error",
]);
const DEPLOYMENT_TERMINAL_FAILURE = new Set(["deployment_content_failed"]);
// Statuses after which a fresh deployment of the same artifact is the remedy.
const DEPLOYMENT_RETRYABLE_FAILURE = new Set([
	"deployment_failed",
	"deployment_cancelled",
	"deployment_attempt_error",
	"deployment_lost",
]);

/**
 * The artifact store blob reader. Structurally the `get` of `@hobo/cd`'s
 * `ArtifactStore`; declared here so a provider package does not depend on the
 * delivery service.
 */
export interface GithubArtifactBlobReader {
	get(digest: string): Promise<Uint8Array | undefined>;
}

/** API, credentials and artifact access are bound by the host, never read from a plan. */
export interface GithubPagesResolverOptions {
	readonly api: GithubApiBinding;
	/** Resolves `credentialRef` to a GitHub token (contents: write, pages: write). */
	readonly resolveCredential: (ref: string) => Promise<string>;
	readonly artifacts: GithubArtifactBlobReader;
	/**
	 * Deployment mode only: the Actions OIDC token the Pages deployments API
	 * requires (`oidc_token`). Absent means deployment mode is unavailable.
	 */
	readonly resolveDeploymentOidcToken?: (ref: string) => Promise<string>;
	readonly retryDelaysMs?: readonly number[];
}

const DESIRED_KEYS = new Set([
	"owner",
	"repo",
	"publishMode",
	"artifactDigest",
	"artifactCoordinate",
	"branch",
	"path",
	"actionsArtifactId",
	"actionsArtifactDigest",
	"commitMessage",
	"onDelete",
]);
export const GITHUB_PAGES_OWNER_TRAILER = "HoBo-Owner";
const OWNER_TRAILER = new RegExp(
	`(?:^|\\n)${GITHUB_PAGES_OWNER_TRAILER}: ([0-9a-f]{40})\\s*$`,
	"u",
);
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u;
const REPO = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/u;
// A branch name git and GitHub both accept, kept to a conservative alphabet.
const BRANCH =
	/^(?![-/.])(?!.*(?:\.\.|\/\/|@\{|\/\.|\.lock(?:\/|$)))[A-Za-z0-9._/-]{1,200}(?<![/.])$/u;
const SHA1 = /^[0-9a-f]{40}$/u;
const TOKEN = /^[!-~]{1,8192}$/u;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/u;
const DEPLOYMENT_ID = /^[A-Za-z0-9_-]{1,128}$/u;
/** Environment deployments listed per observation; the live one is the newest `success`. */
const ENVIRONMENT_PAGE = 30;
const CONTENT_CACHE_ENTRIES = 32;
const RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000, 20_000];

interface BranchTarget {
	readonly publishMode: "branch";
	readonly branch: string;
	readonly path: "/" | "/docs";
}
interface DeploymentTarget {
	readonly publishMode: "pages-deployment";
	readonly actionsArtifactId: number;
	readonly actionsArtifactDigest: string;
}
type Target = (BranchTarget | DeploymentTarget) & {
	readonly request: ResolveRequest;
	readonly owner: string;
	readonly repo: string;
	readonly artifactDigest: string;
	readonly commitMessage: string;
	readonly onDelete: "unpublish" | "retain";
	readonly physicalId: string;
};

interface Read {
	readonly status: number;
	readonly body?: JsonObject;
}

type GithubCall = AuthorizedCall & {
	readonly path: string;
	readonly body?: JsonObject;
	readonly query?: string;
};
type GithubMutation = Exclude<GithubCall, { readonly method: "GET" | "HEAD" }>;

interface Session {
	/** A side-effect-free GET; refusals for auth, permission and rate limit are raised here. */
	get(path: string, query?: string): Promise<Read>;
	stores(blobSha: string): Promise<boolean>;
	/** A side-effect-free GET of a JSON array; 404 reads as empty. */
	list(path: string, query?: string): Promise<readonly JsonValue[]>;
	/** A mutation; `undefined` means the outcome is ambiguous (no reply). */
	send(mutation: GithubMutation): Promise<TransportResponse | undefined>;
}

interface PagesView {
	readonly buildType: "legacy" | "workflow";
	readonly sourceBranch: string | null;
	readonly sourcePath: string | null;
	readonly htmlUrl: string | null;
}

interface BranchView {
	readonly headSha: string | null;
	readonly rootTree: string | null;
	readonly publishedTree: string | null;
	readonly publishedBy: string | null;
}

interface BuildView {
	readonly status: string;
	readonly commit: string | null;
}

/** The live github-pages environment deployment: the newest whose latest status is success. */
interface LiveView {
	readonly version: string | null;
	readonly occupants: readonly (string | null)[];
}

interface Judged {
	readonly ready: boolean;
	readonly outputs: JsonObject;
	readonly diagnostics: readonly string[];
	/** Set when GitHub reports a failure the realizer must refuse with. */
	readonly failure?: "build-errored" | "deployment-failed";
}

interface Sent {
	readonly method: TransportMethod;
	readonly response: TransportResponse | undefined;
}

function mayPassLater({ response }: Sent): boolean {
	return (
		response === undefined || response.status === 422 || response.status >= 500
	);
}

function created({ response }: Sent): boolean {
	return response?.status === 201;
}

function unobserved(sent: Sent, message: string, remediation: string): never {
	if (sent.response === undefined)
		refuse("github-reply-lost", `${message} (the reply was lost)`, remediation);
	return refuseHttpStatus(
		sent.method,
		sent.response.status,
		`${message} (GitHub answered HTTP ${sent.response.status})`,
		remediation,
	);
}

/** Build the resolver for the bound GitHub API. */
export function createGithubPagesResolvers(
	options: GithubPagesResolverOptions,
): readonly ResourceResolver[] {
	const api = parseGithubApiBinding(options.api);
	const retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;

	async function untilSettled(
		issue: () => Promise<Sent>,
		landed: (sent: Sent) => boolean | Promise<boolean>,
	): Promise<{ readonly sent: Sent; readonly landed: boolean }> {
		let sent = await issue();
		let done = await landed(sent);
		for (const delay of retryDelaysMs) {
			if (done || !mayPassLater(sent)) break;
			await setTimeout(delay);
			sent = await issue();
			done = await landed(sent);
		}
		return { sent, landed: done };
	}

	function target(raw: ResolveRequest): Target {
		const request = parseResolveRequest(JSON.parse(JSON.stringify(raw)));
		if (request.ref.productId !== GITHUB_PAGES_SITE_PRODUCT_ID)
			throw githubProductRefusal(request.ref.productId);
		const desired = request.desired;
		for (const key of Object.keys(desired))
			if (!DESIRED_KEYS.has(key))
				reject(`GitHub Pages site does not implement desired.${key}`);
		const owner = desired.owner;
		if (!isJsonString(owner) || !OWNER.test(owner))
			reject(
				"GitHub Pages desired.owner must be a GitHub user or organization login",
			);
		const repo = desired.repo;
		if (!isJsonString(repo) || !REPO.test(repo))
			reject("GitHub Pages desired.repo must be a GitHub repository name");
		const artifactDigest = parseSha256Digest(
			desired.artifactDigest,
			"artifactDigest",
		);
		if (
			desired.artifactCoordinate !== undefined &&
			(!isJsonString(desired.artifactCoordinate) ||
				!desired.artifactCoordinate.startsWith("store://") ||
				!desired.artifactCoordinate.endsWith(`/${artifactDigest}`))
		)
			reject(
				"GitHub Pages desired.artifactCoordinate must be the store:// coordinate of desired.artifactDigest",
			);
		const commitSubject =
			desired.commitMessage ?? `Publish ${artifactDigest} (HoBo.CD)`;
		if (
			!isJsonString(commitSubject) ||
			commitSubject.trim() === "" ||
			commitSubject.length > 4096
		)
			reject("GitHub Pages desired.commitMessage must be 1-4096 characters");
		const commitMessage =
			request.owner === undefined
				? commitSubject
				: `${commitSubject}\n\n${GITHUB_PAGES_OWNER_TRAILER}: ${resourceOwnerMark(request.owner)}`;
		const onDelete: "unpublish" | "retain" =
			desired.onDelete === "retain"
				? "retain"
				: desired.onDelete === undefined || desired.onDelete === "unpublish"
					? "unpublish"
					: reject(
							`GitHub Pages desired.onDelete must be one of ${GITHUB_PAGES_DELETE_ACTIONS.join(", ")}`,
						);
		const physicalId = `${owner}/${repo}`;
		if (
			request.ref.physicalId !== undefined &&
			request.ref.physicalId !== physicalId
		)
			reject(
				`GitHub Pages site ${physicalId} conflicts with its pinned physical identity`,
			);
		const common = {
			request,
			owner,
			repo,
			artifactDigest,
			commitMessage,
			onDelete,
			physicalId,
		};
		const mode = desired.publishMode;
		if (mode === "branch") {
			const branch = desired.branch;
			if (!isJsonString(branch) || !BRANCH.test(branch))
				reject(
					"GitHub Pages desired.branch must be a branch name (branch mode)",
				);
			const path = desired.path ?? "/";
			if (path !== "/" && path !== "/docs")
				reject(
					'GitHub Pages desired.path must be "/" or "/docs", the two folders Pages publishes from',
				);
			for (const key of ["actionsArtifactId", "actionsArtifactDigest"])
				if (desired[key] !== undefined)
					reject(
						`GitHub Pages desired.${key} applies only to pages-deployment mode`,
					);
			return { ...common, publishMode: "branch", branch, path };
		}
		if (mode === "pages-deployment") {
			for (const key of ["branch", "path"])
				if (desired[key] !== undefined)
					reject(`GitHub Pages desired.${key} applies only to branch mode`);
			const id = desired.actionsArtifactId;
			if (id === undefined)
				refuse(
					"github-pages-artifact-unavailable",
					"pages-deployment mode needs a Pages artifact uploaded by the workflow run; the GitHub REST API has no artifact upload",
					"upload the site with actions/upload-pages-artifact in the build workflow and record its artifact id and digest on the build, or use publishMode branch",
				);
			if (!isJsonNumber(id) || !Number.isSafeInteger(id) || id <= 0)
				reject(
					"GitHub Pages desired.actionsArtifactId must be a positive integer",
				);
			const actionsArtifactDigest = parseSha256Digest(
				desired.actionsArtifactDigest,
				"actionsArtifactDigest",
			);
			return {
				...common,
				publishMode: "pages-deployment",
				actionsArtifactId: id,
				actionsArtifactDigest,
			};
		}
		return unsupported(
			`GitHub Pages desired.publishMode ${JSON.stringify(mode)} is not one of ${GITHUB_PAGES_PUBLISH_MODES.join(", ")}`,
			"declare publishMode branch or pages-deployment",
		);
	}

	const contentCache = new Map<string, SiteContent>();

	async function content(t: Target): Promise<SiteContent> {
		const cached = contentCache.get(t.artifactDigest);
		if (cached !== undefined) return cached;
		const index = await options.artifacts.get(t.artifactDigest);
		if (index === undefined)
			reject(
				`static-site tree index ${t.artifactDigest} is not in the artifact store`,
				"re-put the build output into the artifact store and re-record the build",
			);
		const site = await loadSiteContent(
			parseStaticSiteTree(index, t.artifactDigest),
			(digest) => options.artifacts.get(digest),
		);
		if (contentCache.size >= CONTENT_CACHE_ENTRIES) {
			const oldest = contentCache.keys().next().value;
			if (oldest !== undefined) contentCache.delete(oldest);
		}
		contentCache.set(t.artifactDigest, site);
		return site;
	}

	async function session(t: Target, supplied: HttpTransport): Promise<Session> {
		const transport = guardTransport(supplied, api.policy);
		const credential = await options.resolveCredential(t.request.credentialRef);
		if (!isJsonString(credential) || !TOKEN.test(credential))
			fail(
				"RESOLVER_CREDENTIAL_MISSING",
				"GitHub credential is missing or malformed",
			);
		const prefix = `${api.base}/repos/${t.owner}/${t.repo}`;

		function call({ method, path, body, query, authority }: GithubCall) {
			return transport({
				method,
				url: `${prefix}${path}${query ? `?${query}` : ""}`,
				headers: {
					accept: "application/vnd.github+json",
					authorization: `Bearer ${credential}`,
					"user-agent": "hobo-provider-github",
					"x-github-api-version": GITHUB_API_VERSION,
					...(body === undefined
						? undefined
						: { "content-type": "application/json" }),
				},
				...(body === undefined ? undefined : { body: JSON.stringify(body) }),
				...(authority === undefined ? undefined : { authority }),
				timeoutMs: GITHUB_TIMEOUT_MS,
				maxResponseBytes: GITHUB_MAX_RESPONSE_BYTES,
			});
		}

		function screen(response: TransportResponse, what: string): void {
			if (response.status === 401)
				refuse(
					"github-credential-rejected",
					`GitHub rejected the credential for ${what} with HTTP 401`,
					"re-issue the GitHub token behind credentialRef",
				);
			if (
				response.status === 429 ||
				(response.status === 403 && rateLimited(response))
			)
				refuse(
					"github-rate-limited",
					`GitHub rate-limited ${what} (HTTP ${response.status})`,
					"reconcile again after the rate-limit window resets; nothing was changed by the refused call",
				);
			if (response.status === 403)
				refuse(
					"github-permission-missing",
					`GitHub refused ${what} with HTTP 403`,
					"grant the token behind credentialRef contents: write and pages: write on the repository (and lift any branch protection that blocks it)",
				);
		}

		async function readWithinCap(
			path: string,
			query: string | undefined,
		): Promise<TransportResponse | "over-cap" | undefined> {
			let response: TransportResponse;
			try {
				response = await call({
					method: "GET",
					path,
					...(query === undefined ? undefined : { query }),
				});
			} catch (error) {
				if (error instanceof ResolverError) throw error;
				if (
					error instanceof TransportGuardError &&
					error.code === "TRANSPORT_BODY_TOO_LARGE"
				)
					return "over-cap";
				return refuse(
					"github-reply-lost",
					"GitHub read failed in transport",
					"retry the reconcile; reads are side-effect free",
				);
			}
			screen(response, `GET ${path}`);
			if (response.status === 404) return undefined;
			if (response.status < 200 || response.status >= 300)
				refuseHttpStatus(
					"GET",
					response.status,
					`GitHub GET ${path} returned HTTP ${response.status}`,
					"retry the reconcile; reads are side-effect free",
				);
			return response;
		}

		async function read(
			path: string,
			query: string | undefined,
		): Promise<TransportResponse | undefined> {
			const response = await readWithinCap(path, query);
			if (response === "over-cap")
				return refuse(
					"github-reply-lost",
					`GitHub GET ${path} returned more than ${GITHUB_MAX_RESPONSE_BYTES} bytes`,
					"reduce what the read returns; repeating it gives the same reply",
				);
			return response;
		}

		return {
			async stores(blobSha) {
				const found = await readWithinCap(`/git/blobs/${blobSha}`, undefined);
				return found !== undefined;
			},
			async get(path, query) {
				const response = await read(path, query);
				return response === undefined
					? { status: 404 }
					: { status: response.status, body: json(response.body) };
			},
			async list(path, query) {
				const response = await read(path, query);
				if (response === undefined) return [];
				const value = parse(response.body);
				if (!isJsonArray(value))
					unparseable(`GitHub GET ${path} did not return a list`);
				return value;
			},
			async send(mutation) {
				let response: TransportResponse;
				try {
					response = await call(mutation);
				} catch (error) {
					if (error instanceof ResolverError) throw error;
					// The request may have reached GitHub: ambiguous, so the caller
					// resolves it by observation.
					return undefined;
				}
				screen(response, `${mutation.method} ${mutation.path}`);
				return response;
			},
		};
	}

	async function observeRepo(
		s: Session,
		t: Target,
	): Promise<{ readonly push: boolean | undefined }> {
		const read = await s.get("");
		if (read.body === undefined)
			refuse(
				"github-permission-missing",
				`repository ${t.physicalId} is not visible to the credential (HTTP 404)`,
				"check the owner and repository names and grant the token access to the repository",
			);
		const permissions = read.body.permissions;
		const push =
			isJsonObject(permissions) && isJsonBoolean(permissions.push)
				? permissions.push
				: undefined;
		return { push };
	}

	async function observePages(s: Session): Promise<PagesView | undefined> {
		const read = await s.get("/pages");
		if (read.body === undefined) return undefined;
		const body = read.body;
		// GHES releases before build_type existed only build from branches.
		const buildType = body.build_type === "workflow" ? "workflow" : "legacy";
		const source = isJsonObject(body.source) ? body.source : {};
		return {
			buildType,
			sourceBranch: isJsonString(source.branch) ? source.branch : null,
			sourcePath: isJsonString(source.path) ? source.path : null,
			htmlUrl: isJsonString(body.html_url) ? body.html_url : null,
		};
	}

	/** Pages must be enabled and configured for the declared mode; the realizer never reconfigures it. */
	function requirePages(t: Target, pages: PagesView | undefined): PagesView {
		if (pages === undefined)
			refuse(
				"github-pages-disabled",
				`GitHub Pages is not enabled for ${t.physicalId}`,
				t.publishMode === "branch"
					? `enable Pages in the repository settings with source "Deploy from a branch" ${t.branch} ${t.path}`
					: 'enable Pages in the repository settings with source "GitHub Actions"',
			);
		if (t.publishMode === "branch") {
			if (
				pages.buildType !== "legacy" ||
				pages.sourceBranch !== t.branch ||
				pages.sourcePath !== t.path
			)
				refuse(
					"github-pages-source-mismatch",
					`${t.physicalId} Pages publishes from ${pages.buildType === "workflow" ? "GitHub Actions" : `${pages.sourceBranch ?? "?"} ${pages.sourcePath ?? "?"}`}, not branch ${t.branch} ${t.path}`,
					`set the Pages source to "Deploy from a branch" ${t.branch} ${t.path}, or declare the matching publishMode, branch and path`,
				);
		} else if (pages.buildType !== "workflow")
			refuse(
				"github-pages-source-mismatch",
				`${t.physicalId} Pages builds from a branch, so the Pages deployments API cannot publish to it`,
				'set the Pages source to "GitHub Actions", or declare publishMode branch',
			);
		return pages;
	}

	async function observeBranch(
		s: Session,
		t: Target & BranchTarget,
	): Promise<BranchView> {
		const ref = await s.get(`/git/ref/heads/${t.branch}`);
		if (ref.body === undefined)
			return {
				headSha: null,
				rootTree: null,
				publishedTree: null,
				publishedBy: null,
			};
		const object = isJsonObject(ref.body.object) ? ref.body.object : {};
		const headSha = object.sha;
		if (
			object.type !== "commit" ||
			!isJsonString(headSha) ||
			!SHA1.test(headSha)
		)
			unparseable(`GitHub ref heads/${t.branch} does not point at a commit`);
		const commit = await s.get(`/git/commits/${headSha}`);
		const tree =
			commit.body && isJsonObject(commit.body.tree)
				? commit.body.tree.sha
				: undefined;
		if (!isJsonString(tree) || !SHA1.test(tree))
			return unparseable(`GitHub commit ${headSha} has no tree`);
		if (t.path === "/")
			return {
				headSha,
				rootTree: tree,
				publishedTree: tree,
				publishedBy: ownerTrailer(commit.body?.message),
			};
		const listing = await s.get(`/git/trees/${tree}`);
		const entries =
			listing.body && isJsonArray(listing.body.tree) ? listing.body.tree : [];
		const docs = entries.find(
			(entry) => isJsonObject(entry) && entry.path === "docs",
		);
		if (docs === undefined && listing.body?.truncated !== false)
			unparseable(`GitHub did not list all of tree ${tree}`);
		if (docs === undefined)
			return {
				headSha,
				rootTree: tree,
				publishedTree: null,
				publishedBy: null,
			};
		if (!isJsonObject(docs) || docs.type !== "tree")
			reject(
				`docs on branch ${t.branch} of ${t.physicalId} is not a folder, so a site cannot be published into it`,
				"rename that file, or publish from another branch or folder",
			);
		if (!isJsonString(docs.sha) || !SHA1.test(docs.sha))
			unparseable(`GitHub tree ${tree} lists docs without an object id`);
		const [latest] = await s.list(
			"/commits",
			`sha=${headSha}&path=docs&per_page=1`,
		);
		const published =
			isJsonObject(latest) && isJsonObject(latest.commit) ? latest.commit : {};
		return {
			headSha,
			rootTree: tree,
			publishedTree: docs.sha,
			publishedBy: ownerTrailer(published.message),
		};
	}

	function claimNamed(
		t: Target,
		found: Omit<FoundResource, "physicalId"> & { readonly physicalId?: string },
	): OwnedResource {
		const name =
			t.request.imports?.find((entry) => sameGithubName(entry, found.name)) ??
			found.name;
		return claimOwnership(t.request, {
			...found,
			name,
			physicalId: found.physicalId ?? t.physicalId,
		});
	}

	function claimBranch(
		t: Target & BranchTarget,
		branch: BranchView,
	): OwnedResource | undefined {
		if (branch.headSha === null) return undefined;
		const name = `${t.physicalId}#${t.branch}`;
		if (branch.publishedTree === null)
			return claimNamed(t, {
				label: "GitHub branch without a docs folder",
				name,
				evidence: { kind: "recorded-id" },
			});
		return claimNamed(t, {
			label:
				t.path === "/"
					? "GitHub Pages branch"
					: "GitHub Pages folder /docs on branch",
			name,
			evidence: {
				kind: "mark",
				field: `${GITHUB_PAGES_OWNER_TRAILER} trailer on its latest commit`,
				value: branch.publishedBy ?? undefined,
			},
		});
	}

	function claimDeployed(
		t: Target,
		live: LiveView,
		status: string | null,
	): OwnedResource | undefined {
		const deployed = status !== null && !deploymentFailed(status);
		return live.occupants.length > 0 || deployed ? claimLive(t) : undefined;
	}

	function claimLive(t: Target, physicalId = t.physicalId): OwnedResource {
		return claimNamed(t, {
			label: "GitHub Pages site",
			name: t.physicalId,
			physicalId,
			evidence: { kind: "recorded-id" },
		});
	}

	async function observeBuild(s: Session): Promise<BuildView | undefined> {
		const read = await s.get("/pages/builds/latest");
		if (read.body === undefined) return undefined;
		const status = read.body.status;
		if (!isJsonString(status))
			return unparseable("GitHub Pages build has no status");
		const commit = read.body.commit;
		return {
			status,
			commit: isJsonString(commit) && SHA1.test(commit) ? commit : null,
		};
	}

	function judgeBranch(
		t: Target & BranchTarget,
		site: SiteContent,
		pages: PagesView,
		branch: BranchView,
		build: BuildView | undefined,
	): Judged {
		const contentMatches = branch.publishedTree === site.treeSha;
		const buildForHead =
			build !== undefined &&
			branch.headSha !== null &&
			build.commit === branch.headSha;
		const ready = contentMatches && buildForHead && build?.status === "built";
		const errored =
			contentMatches && buildForHead && build?.status === "errored";
		const diagnostics: string[] = [];
		if (contentMatches && !buildForHead)
			diagnostics.push(
				`no Pages build has been observed for head ${branch.headSha ?? "?"} yet`,
			);
		return {
			ready,
			diagnostics,
			...(errored ? { failure: "build-errored" as const } : undefined),
			outputs: {
				...identity(t, site, pages),
				branch: t.branch,
				path: t.path,
				publishedTreeSha: branch.publishedTree,
				headCommitSha: branch.headSha,
				pagesBuildStatus: build?.status ?? null,
				pagesBuildCommitSha: build?.commit ?? null,
				contentMatches,
				...lifecycle(ready, contentMatches),
			},
		};
	}

	function identity(
		t: Target,
		site: SiteContent,
		pages: PagesView,
	): JsonObject {
		return {
			owner: t.owner,
			repo: t.repo,
			publishMode: t.publishMode,
			artifactDigest: t.artifactDigest,
			treeSha: site.treeSha,
			fileCount: site.blobs.length,
			htmlUrl: pages.htmlUrl,
		};
	}

	function outcome(
		action: ResolverAction,
		t: Target,
		judged: Judged,
		owned: OwnedResource | undefined,
	): ResolveOutcome {
		return {
			contract: RESOLVER_CONTRACT,
			action,
			...(action === "adopt" && owned === undefined
				? { unproven: true }
				: undefined),
			physicalId: t.physicalId,
			outputs: judged.outputs,
			diagnostics: [...judged.diagnostics],
		};
	}

	function steady(t: Target): ResolverAction {
		return t.request.ref.physicalId === t.physicalId ? "noop" : "adopt";
	}

	/** Issue a mutation and require one of `ok`; a lost reply or other status is reported, not thrown. */
	async function mutate(s: Session, mutation: GithubMutation): Promise<Sent> {
		return { method: mutation.method, response: await s.send(mutation) };
	}

	async function uploadBlobs(
		s: Session,
		site: SiteContent,
		published: string | null,
	): Promise<void> {
		const read = (digest: string) => options.artifacts.get(digest);
		const known = new Set<string>();
		if (published !== null) {
			const listing = await s.get(`/git/trees/${published}`, "recursive=1");
			// A truncated listing proves nothing about absence: upload everything.
			if (
				listing.body &&
				listing.body.truncated !== true &&
				isJsonArray(listing.body.tree)
			)
				for (const entry of listing.body.tree)
					if (
						isJsonObject(entry) &&
						entry.type === "blob" &&
						isJsonString(entry.sha)
					)
						known.add(entry.sha);
		}
		const pending = new Map<string, SiteContent["blobs"][number]>();
		for (const blob of site.blobs)
			if (!known.has(blob.sha)) pending.set(blob.sha, blob);
		for (const blob of pending.values())
			if (blob.size > GITHUB_BLOB_UPLOAD_MAX_BYTES)
				refuse(
					"github-file-too-large",
					`${JSON.stringify(blob.path)} is ${blob.size} bytes and GitHub accepts at most ${GITHUB_BLOB_UPLOAD_MAX_BYTES} in one blob upload`,
					"split the file or serve it from elsewhere, then record a new build",
				);
		for (const blob of pending.values()) {
			const bytes = await readSiteBlob(blob, read);
			const { sent, landed } = await untilSettled(
				() =>
					mutate(s, {
						method: "POST",
						path: "/git/blobs",
						authority: "create",
						body: {
							content: Buffer.from(bytes).toString("base64"),
							encoding: "base64",
						},
					}),
				(reply) => created(reply) || s.stores(blob.sha),
			);
			if (
				sent.response?.status === 201 &&
				json(sent.response.body).sha !== blob.sha
			)
				unparseable(
					`GitHub stored ${JSON.stringify(blob.path)} under a blob id other than its git blob id ${blob.sha}`,
				);
			if (!landed)
				unobserved(
					sent,
					`upload of ${JSON.stringify(blob.path)} is not observable on GitHub`,
					"reconcile again; blob uploads are content-addressed and safe to repeat",
				);
		}
	}

	async function createTree(
		s: Session,
		body: JsonObject,
		expected: string | undefined,
	): Promise<string> {
		const { sent } = await untilSettled(
			() =>
				mutate(s, {
					method: "POST",
					path: "/git/trees",
					authority: "create",
					body,
				}),
			created,
		);
		const sha =
			sent.response?.status === 201 ? json(sent.response.body).sha : undefined;
		if (!isJsonString(sha) || !SHA1.test(sha))
			return unobserved(
				sent,
				"GitHub tree creation failed",
				"reconcile again; tree creation is content-addressed and safe to repeat",
			);
		if (expected !== undefined && sha !== expected)
			unparseable(
				`GitHub built tree ${sha}, not the locally computed build tree ${expected}`,
			);
		return sha;
	}

	async function push(
		s: Session,
		t: Target & BranchTarget,
		site: SiteContent,
		before: BranchView,
		owned: OwnedResource | undefined,
	): Promise<BranchView> {
		await uploadBlobs(s, site, before.publishedTree);
		const siteTree = await createTree(
			s,
			{
				tree: site.blobs.map((blob) => ({
					path: blob.path,
					mode: blob.mode,
					type: "blob",
					sha: blob.sha,
				})),
			},
			site.treeSha,
		);
		const root =
			t.path === "/"
				? siteTree
				: await createTree(
						s,
						{
							...(before.rootTree === null
								? undefined
								: { base_tree: before.rootTree }),
							tree: [
								{ path: "docs", mode: "040000", type: "tree", sha: siteTree },
							],
						},
						undefined,
					);
		const { sent: committed } = await untilSettled(
			() =>
				mutate(s, {
					method: "POST",
					path: "/git/commits",
					authority: "create",
					body: {
						message: t.commitMessage,
						tree: root,
						parents: before.headSha === null ? [] : [before.headSha],
					},
				}),
			created,
		);
		const commit =
			committed.response?.status === 201
				? json(committed.response.body)
				: undefined;
		const commitSha = commit?.sha;
		if (!isJsonString(commitSha) || !SHA1.test(commitSha))
			return unobserved(
				committed,
				"GitHub commit creation failed",
				"reconcile again; an unreferenced commit is harmless",
			);
		if (!isJsonObject(commit?.tree) || commit.tree.sha !== root)
			unparseable(`GitHub commit ${commitSha} does not carry tree ${root}`);
		// Compare-and-swap, as close as GitHub allows: the REST API has no
		// update-if-old-sha, and `force: false` only refuses non-fast-forwards.
		// A writer that rewinds the branch to an ancestor of the observed head
		// would let our commit (parent: the observed head) fast-forward and
		// silently restore what it dropped. So re-read the head immediately
		// before moving the ref and refuse if it changed. The residual window is
		// that re-read to the PATCH; GitHub offers nothing narrower.
		let after = before;
		const { sent: moved, landed } = await untilSettled(
			async () => {
				if (before.headSha !== null) {
					const current = await observeBranch(s, t);
					if (current.headSha === commitSha)
						return { method: "PATCH", response: undefined };
					if (current.headSha !== before.headSha)
						notFastForward(t, before.headSha, current.headSha);
				}
				return owned === undefined
					? mutate(s, {
							method: "POST",
							path: "/git/refs",
							authority: "create",
							body: { ref: `refs/heads/${t.branch}`, sha: commitSha },
						})
					: mutate(s, {
							method: "PATCH",
							path: `/git/refs/heads/${t.branch}`,
							authority: owned,
							body: { sha: commitSha, force: false },
						});
			},
			async ({ response }) => {
				if (response?.status === 422 && nonFastForward(response.body))
					notFastForward(t, before.headSha, null);
				after = await observeBranch(s, t);
				if (after.headSha === commitSha) return true;
				if (after.headSha !== before.headSha)
					notFastForward(t, before.headSha, after.headSha);
				return false;
			},
		);
		if (landed) return after;
		return unobserved(
			moved,
			`update of heads/${t.branch} to ${commitSha} is not observable on GitHub`,
			"check branch protection and the token's contents: write; otherwise reconcile again, the next pass republishes",
		);
	}

	function notFastForward(
		t: Target & BranchTarget,
		from: string | null,
		to: string | null,
	): never {
		return refuse(
			"github-ref-not-fast-forward",
			`heads/${t.branch} moved from ${from ?? "(absent)"}${to === null ? "" : ` to ${to}`} while publishing; the update is not a fast-forward of the observed head and was not forced`,
			"reconcile again to publish on top of the new head, and stop other writers to the Pages branch",
		);
	}

	async function reconcileBranch(
		t: Target & BranchTarget,
		s: Session,
		site: SiteContent,
	): Promise<ResolveOutcome> {
		await observeRepo(s, t);
		const pages = requirePages(t, await observePages(s));
		let branch = await observeBranch(s, t);
		const owned = claimBranch(t, branch);
		let action: ResolverAction | undefined;
		if (branch.publishedTree !== site.treeSha) {
			action = branch.headSha === null ? "create" : "update";
			branch = await push(s, t, site, branch, owned);
		}
		let build = await observeBuild(s);
		const inFlight = build?.status === "queued" || build?.status === "building";
		if (
			action === undefined &&
			owned !== undefined &&
			build?.commit !== branch.headSha &&
			!inFlight
		) {
			// The content is published but no build of it was observed: ask for
			// one. Not done right after a push, where GitHub builds on its own.
			const requested = await s.send({
				method: "POST",
				path: "/pages/builds",
				authority: owned,
			});
			if (
				requested !== undefined &&
				requested.status >= 300 &&
				requested.status !== 409
			)
				refuseHttpStatus(
					"POST",
					requested.status,
					`GitHub refused the Pages build request with HTTP ${requested.status}`,
					"reconcile again",
				);
			build = await observeBuild(s);
		}
		const judged = judgeBranch(t, site, pages, branch, build);
		if (judged.failure === "build-errored")
			refuse(
				"github-pages-build-errored",
				`the Pages build of ${t.physicalId} at ${branch.headSha ?? "?"} errored`,
				"read the build error under the repository's Pages settings or Actions tab, fix the site and record a new build",
			);
		return outcome(action ?? steady(t), t, judged, owned);
	}

	async function observeActionsArtifact(
		s: Session,
		t: Target & DeploymentTarget,
		site: SiteContent,
	): Promise<void> {
		if (site.tree.pagesArtifactDigest !== t.actionsArtifactDigest)
			refuse(
				"github-pages-artifact-unavailable",
				`the build tree index ${t.artifactDigest} does not bind Actions artifact digest ${t.actionsArtifactDigest}`,
				"record pagesArtifactDigest (the digest actions/upload-pages-artifact reported) in the tree index the build workflow writes, and re-record the build",
			);
		const read = await s.get(`/actions/artifacts/${t.actionsArtifactId}`);
		const body = read.body;
		if (body === undefined || body.expired === true)
			refuse(
				"github-pages-artifact-unavailable",
				`Actions artifact ${t.actionsArtifactId} of ${t.physicalId} is ${body === undefined ? "absent" : "expired"}`,
				"re-run the build workflow to upload the Pages artifact again and record the new artifact id on the build",
			);
		if (body.digest !== t.actionsArtifactDigest)
			refuse(
				"github-pages-artifact-unavailable",
				`Actions artifact ${t.actionsArtifactId} does not carry digest ${t.actionsArtifactDigest}`,
				"record the artifact id and digest the build workflow actually uploaded",
			);
	}

	/** Status of the newest Pages deployment of a build version (GitHub accepts the version as the id). */
	async function deploymentStatus(
		s: Session,
		version: string,
	): Promise<string | null> {
		const read = await s.get(`/pages/deployments/${version}`);
		if (read.body === undefined) return null;
		const status = read.body.status;
		if (!isJsonString(status))
			return unparseable(`GitHub Pages deployment ${version} has no status`);
		return status;
	}

	/** Which build version the site serves: the newest github-pages deployment whose latest status is success. */
	async function observeLive(s: Session): Promise<LiveView> {
		const listed = await s.list(
			"/deployments",
			`environment=github-pages&per_page=${ENVIRONMENT_PAGE}`,
		);
		const occupants: (string | null)[] = [];
		for (const entry of listed) {
			if (!isJsonObject(entry)) continue;
			const id = entry.id;
			if (!isJsonNumber(id) || !Number.isSafeInteger(id) || id <= 0)
				return unparseable("GitHub environment deployment has no id");
			const statuses = await s.list(
				`/deployments/${id}/statuses`,
				"per_page=1",
			);
			const latest = statuses[0];
			const state = isJsonObject(latest) ? latest.state : undefined;
			if (DEPLOYMENT_ENDED.has(state)) continue;
			const version = isJsonString(entry.sha) ? entry.sha : null;
			occupants.push(version);
			if (state === "success") return { version, occupants };
		}
		if (listed.length >= ENVIRONMENT_PAGE) occupants.push(null);
		return { version: null, occupants };
	}

	function judgeDeployment(
		t: Target & DeploymentTarget,
		site: SiteContent,
		pages: PagesView,
		live: LiveView,
		id: string | null,
		status: string | null,
	): Judged {
		const ready = live.version === site.treeSha && status === "succeed";
		const failed = status !== null && DEPLOYMENT_TERMINAL_FAILURE.has(status);
		const diagnostics: string[] = [];
		if (status === null)
			diagnostics.push(
				`GitHub shows no Pages deployment of build version ${site.treeSha}`,
			);
		else if (live.version !== site.treeSha)
			diagnostics.push(
				`the live github-pages deployment is ${live.version ?? "none"}, not ${site.treeSha}`,
			);
		return {
			ready,
			diagnostics,
			...(failed ? { failure: "deployment-failed" as const } : undefined),
			outputs: {
				...identity(t, site, pages),
				actionsArtifactId: t.actionsArtifactId,
				pagesBuildVersion: site.treeSha,
				pagesDeploymentId: id,
				pagesDeploymentStatus: status,
				pagesLiveBuildVersion: live.version,
				...lifecycle(ready, id !== null),
			},
		};
	}

	async function observeDeployment(
		s: Session,
		t: Target & DeploymentTarget,
		site: SiteContent,
	) {
		await observeRepo(s, t);
		const pages = requirePages(t, await observePages(s));
		const live = await observeLive(s);
		const status = await deploymentStatus(s, site.treeSha);
		return { pages, live, status };
	}

	async function reconcileDeployment(
		t: Target & DeploymentTarget,
		s: Session,
		site: SiteContent,
	): Promise<ResolveOutcome> {
		const { pages, live, status: prior } = await observeDeployment(s, t, site);
		const owned = claimDeployed(t, live, prior);
		await observeActionsArtifact(s, t, site);
		let status = prior;
		let id: string | null = prior === null ? null : site.treeSha;
		let action: ResolverAction = steady(t);
		const isLive = live.version === site.treeSha && prior === "succeed";
		const inFlight =
			prior !== null && prior !== "succeed" && !deploymentFailed(prior);
		if (prior !== null && DEPLOYMENT_TERMINAL_FAILURE.has(prior))
			refuse(
				"github-pages-deployment-failed",
				`Pages deployment ${site.treeSha} of ${t.physicalId} failed on its content (${prior})`,
				"fix the site content and record a new build",
			);
		// Deploy when GitHub shows no deployment of this tree, it failed
		// retryably, or it succeeded but another deployment has since gone live.
		if (!isLive && !inFlight) {
			const oidc = await options.resolveDeploymentOidcToken?.(
				t.request.credentialRef,
			);
			if (oidc === undefined)
				refuse(
					"github-pages-artifact-unavailable",
					"pages-deployment mode needs the workflow's OIDC token and the host binds no resolveDeploymentOidcToken",
					"run the reconcile inside the Pages workflow with id-token: write, or use publishMode branch",
				);
			if (!isJsonString(oidc) || !JWT.test(oidc))
				fail(
					"RESOLVER_CREDENTIAL_MISSING",
					"the deployment OIDC token is missing or malformed",
				);
			const sent = await mutate(s, {
				method: "POST",
				path: "/pages/deployments",
				authority: owned ?? "create",
				body: {
					artifact_id: t.actionsArtifactId,
					pages_build_version: site.treeSha,
					oidc_token: oidc,
					environment: "github-pages",
				},
			});
			const created =
				sent.response && sent.response.status < 300
					? json(sent.response.body).id
					: undefined;
			const createdId = isJsonNumber(created) ? String(created) : created;
			if (!isJsonString(createdId) || !DEPLOYMENT_ID.test(createdId))
				unobserved(
					sent,
					`Pages deployment of ${t.physicalId} is not observable`,
					"reconcile again; the next pass finds the deployment by build version or redeploys the same artifact",
				);
			id = createdId;
			// Only what GitHub shows: an unobserved status is unknown, not queued.
			status = await deploymentStatus(s, createdId);
			action = prior === null ? "create" : "update";
		}
		const judged = judgeDeployment(t, site, pages, live, id, status);
		if (judged.failure === "deployment-failed")
			refuse(
				"github-pages-deployment-failed",
				`Pages deployment ${site.treeSha} of ${t.physicalId} failed on its content (${status ?? "?"})`,
				"fix the site content and record a new build",
			);
		return outcome(action, t, judged, owned);
	}

	async function claimPublished(
		s: Session,
		t: Target,
	): Promise<OwnedResource | undefined> {
		if (t.publishMode === "branch") {
			const branch = await observeBranch(s, t);
			return branch.publishedTree === null ? undefined : claimBranch(t, branch);
		}
		const { treeSha } = await content(t);
		const { occupants } = await observeLive(s);
		const status = await deploymentStatus(s, treeSha);
		const foreign = occupants.find((version) => version !== treeSha);
		if (foreign !== undefined)
			return claimLive(t, `${t.physicalId}@${foreign ?? "unknown"}`);
		if (occupants.length > 0) return claimLive(t);
		return status === null || deploymentFailed(status)
			? undefined
			: claimLive(t, `${t.physicalId}@${treeSha}`);
	}

	const resolver: ResourceResolver = {
		providerId: GITHUB_PROVIDER_ID,
		productId: GITHUB_PAGES_SITE_PRODUCT_ID,
		directives: GITHUB_PAGES_DIRECTIVES,
		async read(raw, transport) {
			const t = target(raw);
			const site = await content(t);
			const s = await session(t, transport);
			await observeRepo(s, t);
			const observed = await observePages(s);
			if (observed === undefined) return undefined;
			const pages = requirePages(t, observed);
			if (t.publishMode === "branch") {
				const branch = await observeBranch(s, t);
				const owned =
					t.request.owner === undefined ? undefined : claimBranch(t, branch);
				return outcome(
					steady(t),
					t,
					judgeBranch(t, site, pages, branch, await observeBuild(s)),
					owned,
				);
			}
			const live = await observeLive(s);
			const status = await deploymentStatus(s, site.treeSha);
			const owned =
				t.request.owner === undefined
					? undefined
					: claimDeployed(t, live, status);
			return outcome(
				steady(t),
				t,
				judgeDeployment(
					t,
					site,
					pages,
					live,
					status === null ? null : site.treeSha,
					status,
				),
				owned,
			);
		},
		async reconcile(raw, transport) {
			const t = target(raw);
			const site = await content(t);
			const s = await session(t, transport);
			return t.publishMode === "branch"
				? reconcileBranch(t, s, site)
				: reconcileDeployment(t, s, site);
		},
		async delete(raw, transport) {
			const t = target(raw);
			// Retain: the site stays published; the resource is only released.
			if (t.onDelete === "retain") return;
			const s = await session(t, transport);
			const pages = await observePages(s);
			if (pages === undefined) return;
			requirePages(t, pages);
			const owned = await claimPublished(s, t);
			if (owned === undefined) return;
			const sent = await mutate(s, {
				method: "DELETE",
				path: "/pages",
				authority: owned,
			});
			if ((await observePages(s)) !== undefined)
				unobserved(
					sent,
					`unpublishing ${t.physicalId} is not observable on GitHub`,
					"check the token's pages: write (administration) rights; otherwise delete again",
				);
		},
	};
	return Object.freeze([resolver]);
}

function deploymentFailed(status: string): boolean {
	return (
		DEPLOYMENT_TERMINAL_FAILURE.has(status) ||
		DEPLOYMENT_RETRYABLE_FAILURE.has(status)
	);
}

function sameGithubName(left: string, right: string): boolean {
	const folded = (name: string) =>
		name.replace(/^[^#]*/u, (repository) => repository.toLowerCase());
	return folded(left) === folded(right);
}

function ownerTrailer(message: JsonValue | undefined): string | null {
	if (!isJsonString(message)) return null;
	return OWNER_TRAILER.exec(message)?.[1] ?? null;
}

function lifecycle(ready: boolean, confirmed: boolean): JsonObject {
	return {
		ready,
		operationConfirmed: confirmed,
		operationTerminal: ready,
		absenceConfirmed: false,
		lifecycleStatus: ready ? "ready" : confirmed ? "building" : "pending",
	};
}

function rateLimited(response: TransportResponse): boolean {
	const headers = Object.fromEntries(
		Object.entries(response.headers).map(([name, value]) => [
			name.toLowerCase(),
			value,
		]),
	);
	return (
		headers["x-ratelimit-remaining"] === "0" ||
		headers["retry-after"] !== undefined
	);
}

function parse(body: string): JsonValue {
	try {
		// SAFETY: JSON.parse yields a JSON value at this GitHub API boundary.
		return JSON.parse(body) as JsonValue;
	} catch {
		return unparseable("GitHub returned a non-JSON body");
	}
}

/** GitHub's 422 for a ref update that is not a fast-forward of the current head. */
function nonFastForward(body: string): boolean {
	try {
		const value = parse(body);
		return (
			isJsonObject(value) &&
			isJsonString(value.message) &&
			/not a fast.forward/iu.test(value.message)
		);
	} catch {
		return false;
	}
}

function json(body: string): JsonObject {
	const value = parse(body);
	if (!isJsonObject(value)) unparseable("GitHub returned a non-object body");
	return value;
}

/** Registry of every GitHub product with a shipped resolver. */
export function githubResolverRegistry(options: GithubPagesResolverOptions) {
	return createResolverRegistry(createGithubPagesResolvers(options));
}
