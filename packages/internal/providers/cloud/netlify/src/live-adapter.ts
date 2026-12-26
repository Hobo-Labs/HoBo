import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	attachBundle,
	type ClaimCommand,
	type ClaimCoordinatorState,
	type ClaimItem,
	initialState,
	type OwnedOneTimeActionStore,
	type OwnerPrincipal,
	outstandingObligations,
	type PostClaimAction,
	reduce,
} from "@hobo/claims";
import type { HttpTransport } from "@hobo/core";
import { type JsonObject, parseJsonValue } from "@hobo/core/json";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";
import type {
	CapabilityBindingInput,
	SecretRef,
} from "@hobo/manifest-bindings";
import type { SelectionCandidate } from "@hobo/manifest-profiles";
import { observeNetlifyAnonymousSite } from "./anonymous-health.js";
import {
	type AnonymousSiteRecord,
	anonymousSiteClaimCommands,
	createNetlifyAnonymousSiteDriver,
	type SiteOwnershipVerification,
} from "./anonymous-site.js";
import { NETLIFY_PROVIDER_ID } from "./claim-plan.js";
import {
	createInMemoryIdempotencyStore,
	createNetlifyClient,
	NETLIFY_API_BASE,
} from "./client.js";
import {
	resolveSecret,
	type SecretCustodyPort,
	type SecretResolverPort,
} from "./custody.js";
import {
	createNetlifyAnonymousStaticSiteDefinition,
	NETLIFY_ANONYMOUS_LIFETIME_SOURCE,
	NETLIFY_ANONYMOUS_STATIC_SITE_DEFINITION_ID,
	NETLIFY_SOURCE_REFS,
} from "./definitions.js";
import { NETLIFY_ANONYMOUS_CLAIM_WINDOW_MS } from "./deploy-output.js";
import type { ProcessRunner } from "./process-runner.js";
import type {
	ProviderSourceRef,
	ResourceDefinitionSemanticsData,
} from "./resource-definition.js";
import {
	createGuardedTransport,
	DEFAULT_TRANSPORT_POLICY,
	type NetlifyTransport,
	type TransportMethod,
} from "./transport.js";

export const NETLIFY_LIVE_ADAPTER_VERSION = "1.0.0";

const SITE_KIND = "site";
const MINUTE_MS = 60_000;
const REMOVAL_GRACE_MS = 10 * MINUTE_MS;
const READY_ATTEMPTS = 6;
const READY_WAIT_MS = 5_000;
const DENIED: readonly number[] = [401, 403, 404];
const GONE: readonly number[] = [404, 410];

export type NetlifyLiveOwner = {
	readonly consent: (statement: string) => Promise<boolean>;
	readonly claim: (request: {
		readonly claimUrl: string;
		readonly siteUrl: string;
		readonly deadlineMs: number;
	}) => Promise<string>;
};

export type NetlifyLiveAdapterOptions = {
	readonly productDefinitionDigest: string;
	readonly owner: NetlifyLiveOwner;
	readonly ownerTokenRef: SecretRef;
	readonly runner: ProcessRunner;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly custody: SecretCustodyPort;
	readonly resolver: SecretResolverPort;
	readonly oneTimeActions: OwnedOneTimeActionStore;
	readonly actionOwner: OwnerPrincipal;
	readonly api: NetlifyTransport;
	readonly site: HttpTransport;
	readonly clock: () => number;
	readonly newId: () => string;
	readonly sleep: (ms: number) => Promise<void>;
	readonly unsupported: (detail: string) => Error;
};

type BootstrapRequest = {
	readonly caseId: string;
	readonly consent: "granted" | "withheld";
	readonly requestedResourceKind: string;
	readonly allowedResourceKinds: readonly string[];
};

type ClaimRequest = {
	readonly caseId: string;
	readonly step:
		| "observe-provider-callback"
		| "verify-ownership"
		| "complete-post-claim-actions"
		| "replay-pre-claim-credential";
	readonly requiredPostClaimActions: readonly PostClaimAction[];
};

type BindingRequest = {
	readonly caseId: string;
	readonly step: "produce" | "rotate" | "use-expired";
};

type Handle = {
	readonly id: string;
	readonly kind: string;
	readonly runTag: string;
};

type LiveSite = {
	readonly record: AnonymousSiteRecord;
	readonly marker: string;
	readonly startedAtMs: number;
	readonly dropToken: string;
	readonly claimUrl: string;
	readonly password?: string;
	readonly passwordGate: boolean;
	readonly authorityWasProven: boolean;
};

export type NetlifyLiveAdapter = Readonly<{
	providerId: typeof NETLIFY_PROVIDER_ID;
	productDefinitionId: typeof NETLIFY_ANONYMOUS_STATIC_SITE_DEFINITION_ID;
	productDefinitionDigest: string;
	adapterVersion: string;
	providerClass: SelectionCandidate["providerClass"];
	creatorAuthorityAfterClaim: SelectionCandidate["creatorAuthorityAfterClaim"];
	claimActionCount: number;
	realizations: readonly ["native"];
	sponsorBacked: false;
	sourceRefs: readonly Pick<ProviderSourceRef, "url" | "checkedAt">[];
	inapplicableChecks: NonNullable<SelectionCandidate["inapplicableChecks"]>;
	resourceKinds: readonly string[];
	ports: ReturnType<typeof createLivePorts>;
}>;

export function createNetlifyLiveAdapter(
	options: NetlifyLiveAdapterOptions,
): NetlifyLiveAdapter {
	const { semantics } = createNetlifyAnonymousStaticSiteDefinition();
	return {
		providerId: NETLIFY_PROVIDER_ID,
		productDefinitionId: NETLIFY_ANONYMOUS_STATIC_SITE_DEFINITION_ID,
		productDefinitionDigest: options.productDefinitionDigest,
		adapterVersion: NETLIFY_LIVE_ADAPTER_VERSION,
		providerClass: semantics.providerClass,
		creatorAuthorityAfterClaim: semantics.creatorAuthorityAfterClaim,
		claimActionCount: semantics.claimActionCount,
		realizations: ["native"],
		sponsorBacked: false,
		sourceRefs: NETLIFY_SOURCE_REFS.map(({ url, checkedAt }) => ({
			url,
			checkedAt,
		})),
		inapplicableChecks: semantics.inapplicableChecks ?? {},
		resourceKinds: [SITE_KIND, SITE_KIND],
		ports: createLivePorts(options, semantics),
	};
}

function createLivePorts(
	options: NetlifyLiveAdapterOptions,
	semantics: ResourceDefinitionSemanticsData,
) {
	const api = createGuardedTransport(options.api, {
		...DEFAULT_TRANSPORT_POLICY,
		allowedPathPrefixes: [
			"/api/v1/sites/",
			"/api/v1/deploys/",
			"/api/v1/accounts",
		],
	});
	const sites: LiveSite[] = [];
	let consentAtMs: number | undefined;
	let removal: Promise<RemovalObservation> | undefined;
	let removed: RemovalObservation | undefined;
	let stopped = false;
	let coordinator: ClaimCoordinatorState | undefined;

	const request = async (input: {
		readonly method: TransportMethod;
		readonly path: string;
		readonly token?: string;
		readonly body?: string;
	}) =>
		api.request({
			method: input.method,
			url: `${NETLIFY_API_BASE}/api/v1${input.path}`,
			headers: {
				accept: "application/json",
				...(input.token === undefined
					? undefined
					: { authorization: `Bearer ${input.token}` }),
				...(input.body === undefined
					? undefined
					: { "content-type": "application/octet-stream" }),
			},
			timeoutMs: DEFAULT_TRANSPORT_POLICY.timeoutMs,
			maxResponseBytes: DEFAULT_TRANSPORT_POLICY.maxResponseBytes,
			...(input.body === undefined ? undefined : { body: input.body }),
		});

	const reupload = async (site: LiveSite, token: string) =>
		(
			await request({
				method: "PUT",
				path: `/deploys/${encodeURIComponent(site.record.deployId)}/files/index.html`,
				token,
				body: site.marker,
			})
		).status;

	const visit = (site: LiveSite) =>
		observeNetlifyAnonymousSite({
			stationUrl: site.record.siteUrl,
			claimUrl: site.claimUrl,
			expectedMarker: site.marker,
			transport: options.site,
			...(site.password === undefined
				? undefined
				: { password: site.password }),
		});

	const authorityProbe = {
		canStillMutate: async ({ siteId }: { readonly siteId: string }) => {
			const site = requireSite(siteId);
			if (!site.authorityWasProven) {
				throw options.unsupported(
					"re-uploading a file did not tell the deploy token from a made-up one before the claim, so a refusal now would prove nothing",
				);
			}
			const status = await reupload(site, site.dropToken);
			return {
				usable: !DENIED.includes(status),
				detail: `re-uploading the same file with the pre-claim deploy token returned ${status}`,
				observedAtMs: options.clock(),
			};
		},
	};

	const driver = createNetlifyAnonymousSiteDriver({
		runner: options.runner,
		custody: options.custody,
		oneTimeActions: options.oneTimeActions,
		idempotency: createInMemoryIdempotencyStore(),
		clock: options.clock,
		client: createNetlifyClient({
			transport: options.api,
			resolver: options.resolver,
		}),
		authorityProbe,
		actionOwner: options.actionOwner,
		actionAudience: "human-owner",
		env: options.env,
	});

	function requireSite(siteId?: string): LiveSite {
		const site =
			siteId === undefined
				? sites[0]
				: sites.find(({ record }) => record.siteId === siteId);
		if (site === undefined)
			throw new Error("no site was deployed for this run");
		return site;
	}

	const ownerToken = async () =>
		(await resolveSecret(options.resolver, options.ownerTokenRef)).expose();

	async function ownedSite(siteId: string): Promise<JsonObject | undefined> {
		const response = await request({
			method: "GET",
			path: `/sites/${encodeURIComponent(siteId)}`,
			token: await ownerToken(),
		});
		if (DENIED.includes(response.status)) return undefined;
		const body = parseJsonValue(response.body);
		if (response.status !== 200 || !isJsonObject(body) || body.id !== siteId) {
			throw new Error(`reading the site returned ${response.status}`);
		}
		const accounts = await request({
			method: "GET",
			path: "/accounts",
			token: await ownerToken(),
		});
		const listed = parseJsonValue(accounts.body);
		if (accounts.status !== 200 || !isJsonArray(listed)) {
			throw new Error(`listing the owner's teams returned ${accounts.status}`);
		}
		return listed.some(
			(account) => isJsonObject(account) && account.id === body.account_id,
		)
			? body
			: undefined;
	}

	const admit = (input: BootstrapRequest) => {
		if (
			input.requestedResourceKind !== SITE_KIND ||
			!input.allowedResourceKinds.includes(input.requestedResourceKind)
		) {
			return "RESOURCE_NOT_ALLOWLISTED";
		}
		return input.consent === "granted" ? undefined : "CONSENT_REQUIRED";
	};

	async function deploySite(
		runTag: string,
		sequence: number,
	): Promise<LiveSite> {
		const marker = options.newId();
		const workDir = await mkdtemp(path.join(tmpdir(), "hobo-netlify-live-"));
		try {
			await mkdir(path.join(workDir, "dist"));
			await writeFile(path.join(workDir, "dist", "index.html"), marker);
			const startedAtMs = options.clock();
			const record = await driver.deploy({
				deploymentRef: `${runTag}-${sequence}`,
				workDir,
				publishDir: "dist",
				idempotencyKey: `${runTag}-${sequence}`,
				fencingToken: runTag,
			});
			const claimUrl = (
				await options.oneTimeActions.redeem({
					id: record.claimActionId,
					principal: options.actionOwner,
					audience: "human-owner",
					now: options.clock(),
				})
			).value;
			const dropToken =
				new URLSearchParams(new URL(claimUrl).hash.slice(1)).get(
					"drop_token",
				) ?? "";
			const password =
				record.visitorPasswordRef === undefined
					? undefined
					: (
							await resolveSecret(options.resolver, record.visitorPasswordRef)
						).expose();
			const site: LiveSite = {
				record,
				marker,
				startedAtMs,
				dropToken,
				claimUrl,
				...(password === undefined ? undefined : { password }),
				passwordGate: false,
				authorityWasProven: false,
			};
			sites.push(site);
			return site;
		} finally {
			await rm(workDir, { recursive: true, force: true });
		}
	}

	async function awaitServing(site: LiveSite) {
		for (let attempt = 1; ; attempt += 1) {
			const seen = await visit(site);
			if (seen.markerObserved) return seen;
			if (attempt === READY_ATTEMPTS) {
				throw new Error(
					`the deployed page was not served; the site returned ${seen.httpStatus}`,
				);
			}
			await options.sleep(READY_WAIT_MS);
		}
	}

	async function provision(input: {
		readonly kind: string;
		readonly runTag: string;
		readonly sequence: number;
	}): Promise<Handle> {
		if (input.kind !== SITE_KIND) {
			throw new Error(
				`Netlify's anonymous deploy makes sites, not ${input.kind}`,
			);
		}
		if (consentAtMs === undefined) {
			if (!(await options.owner.consent(NETLIFY_LIVE_CONSENT))) {
				throw new Error("the owner did not agree, so nothing was created");
			}
			consentAtMs = options.clock();
		}
		const site = await deploySite(input.runTag, input.sequence);
		const handle = {
			id: site.record.siteId,
			kind: input.kind,
			runTag: input.runTag,
		};
		if (input.sequence > 0) {
			removal = watchRemoval(site);
			removal.catch(() => undefined);
		}
		return handle;
	}

	async function recordBaseline(site: LiveSite): Promise<LiveSite> {
		const seen = await awaitServing(site);
		const forged = await reupload(site, options.newId());
		const real =
			site.dropToken === "" ? forged : await reupload(site, site.dropToken);
		const known = {
			...site,
			passwordGate: seen.passwordGateObserved,
			authorityWasProven: DENIED.includes(forged) && !DENIED.includes(real),
		};
		sites[sites.indexOf(site)] = known;
		return known;
	}

	async function watchRemoval(site: LiveSite): Promise<RemovalObservation> {
		const { record, startedAtMs } = site;
		const publicDeploy = `/sites/${encodeURIComponent(record.siteId)}/deploys/${encodeURIComponent(record.deployId)}`;
		const giveUpAtMs =
			startedAtMs + NETLIFY_ANONYMOUS_CLAIM_WINDOW_MS + REMOVAL_GRACE_MS;
		let lastSeenAtMs: number | undefined;
		while (!stopped) {
			const askedAtMs = options.clock();
			const [page, deploy] = await Promise.all([
				readStatus(() =>
					options.site({
						method: "GET",
						url: record.siteUrl,
						headers: {},
						timeoutMs: DEFAULT_TRANSPORT_POLICY.timeoutMs,
						maxResponseBytes: DEFAULT_TRANSPORT_POLICY.maxResponseBytes,
					}),
				),
				readStatus(() => request({ method: "GET", path: publicDeploy })),
			]);
			if (deploy === 200 && (page === 200 || page === 401)) {
				lastSeenAtMs = askedAtMs;
			}
			if (
				page !== undefined &&
				deploy !== undefined &&
				GONE.includes(page) &&
				GONE.includes(deploy)
			) {
				if (lastSeenAtMs === undefined) {
					throw new Error("the unclaimed site was never seen online");
				}
				const goneAtMs = options.clock();
				if (goneAtMs < startedAtMs + NETLIFY_ANONYMOUS_CLAIM_WINDOW_MS) {
					throw new Error(
						"Netlify removed the unclaimed site before its documented hour ended",
					);
				}
				removed = { site, lastSeenAtMs, goneAtMs, status: page };
				return removed;
			}
			if (options.clock() >= giveUpAtMs) {
				throw new Error(
					"the unclaimed site was still there ten minutes after its documented hour",
				);
			}
			await options.sleep(MINUTE_MS);
		}
		throw new Error("the run ended before the unclaimed site was removed");
	}

	const bootstrap = async (input: BootstrapRequest) => {
		if (
			input.caseId === "bootstrap/proof-of-work-bounded" ||
			input.caseId === "bootstrap/expiry-comes-from-provider"
		) {
			throw options.unsupported(
				"Netlify's anonymous deploy has no proof of work, and its response has no expiry",
			);
		}
		const refusal = admit(input);
		if (refusal !== undefined) {
			return {
				caseId: input.caseId,
				effectAttempted: false,
				refusal: { code: refusal, detail: "refused before any deploy" },
			};
		}
		const site = requireSite();
		return {
			caseId: input.caseId,
			effectAttempted: true,
			...(consentAtMs === undefined
				? undefined
				: { consentRecordedAtMs: consentAtMs }),
			effectStartedAtMs: site.startedAtMs,
			observedClass: "anonymous-claimable",
		};
	};

	const claimed = once(async () => {
		const site = await recordBaseline(requireSite());
		const landing = await options.owner.claim({
			claimUrl: site.claimUrl,
			siteUrl: site.record.siteUrl,
			deadlineMs: site.record.claimDeadlineMs,
		});
		return { site, reported: isClaimLanding(landing, site.record.siteName) };
	});

	const apply = (command: ClaimCommand) => {
		if (coordinator === undefined) throw new Error("no claim is in progress");
		coordinator = reduce(coordinator, command, {
			fencingToken: coordinator.fencingToken,
		}).state;
	};
	const claimItem = (): ClaimItem => {
		const item = coordinator?.bundle?.items[0];
		if (item === undefined) throw new Error("no claim is in progress");
		return item;
	};

	const observeCallback = once(async (required: readonly PostClaimAction[]) => {
		const { site, reported } = await claimed();
		const { bundle, lease } = site.record.plan;
		coordinator = attachBundle(
			{
				...initialState(site.record.deploymentRef, lease.fencingToken),
				lifecycle: "UnclaimedActive",
				lease,
			},
			{
				...bundle,
				items: bundle.items.map((item) => ({
					...item,
					postClaimActions: [
						...new Set([...item.postClaimActions, ...required]),
					],
				})),
			},
		);
		apply({
			kind: "BeginClaimItem",
			itemId: claimItem().id,
			at: options.clock(),
		});
		if (reported) {
			apply({
				kind: "ObserveClaimItem",
				itemId: claimItem().id,
				observedStatus: "claimed",
				at: options.clock(),
			});
		}
		return { reported, item: claimItem() };
	});

	const verifyOwnership = once(
		async (
			required: readonly PostClaimAction[],
		): Promise<{
			readonly verification: SiteOwnershipVerification;
			readonly item: ClaimItem;
		}> => {
			await observeCallback(required);
			const { site } = await claimed();
			const owned = await ownedSite(site.record.siteId);
			const verification = await driver.verifyOwnership({
				record: site.record,
				tokenRef: options.ownerTokenRef,
				expectedAccountId:
					owned !== undefined && isJsonString(owned.account_id)
						? owned.account_id
						: "no-team-of-the-owner",
			});
			for (const command of anonymousSiteClaimCommands({
				record: site.record,
				verification,
				at: options.clock(),
			})) {
				apply(command);
			}
			return { verification, item: claimItem() };
		},
	);

	const passwordOpensSite = async (site: LiveSite) => {
		if (!site.passwordGate) return false;
		const seen = await visit(site);
		if (seen.httpStatus >= 500 || GONE.includes(seen.httpStatus)) {
			throw new Error(`the claimed site returned ${seen.httpStatus}`);
		}
		return seen.passwordGateObserved && seen.markerObserved;
	};

	const settle = once(async (required: readonly PostClaimAction[]) => {
		await verifyOwnership(required);
		const { site } = await claimed();
		const itemId = claimItem().id;
		const { evidenceRef } = await driver.revokeAnonymousAuthority(site.record);
		apply({ kind: "RevokeBootstrapAuthority", itemId, evidenceRef });
		if (!(await passwordOpensSite(site))) {
			apply({
				kind: "RotateCapabilityBinding",
				itemId,
				bindingId: bindingFor(site).id,
			});
		}
		apply({ kind: "CompleteClaimItem", itemId, at: options.clock() });
		return claimItem();
	});

	const claim = async (input: ClaimRequest) => {
		const required = input.requiredPostClaimActions;
		const outcome = (
			item: ClaimItem,
			independentlyVerified: boolean,
			extra: JsonObject = {},
		) => ({
			caseId: input.caseId,
			itemStatus: item.status,
			providerReportedClaimed: item.providerReportedClaim === true,
			independentlyVerified,
			creatorAuthorityAfterClaim: item.creatorAuthorityAfterClaim,
			outstandingPostClaimActions: [...outstandingObligations(item)],
			...(item.evidenceRef === undefined
				? undefined
				: { evidenceRef: item.evidenceRef }),
			...extra,
		});
		switch (input.step) {
			case "observe-provider-callback":
				return outcome((await observeCallback(required)).item, false);
			case "verify-ownership": {
				const { verification, item } = await verifyOwnership(required);
				return outcome(item, verification.verified, {
					verificationRef: item.verificationRef,
				});
			}
			case "complete-post-claim-actions":
				return outcome(await settle(required), true);
			case "replay-pre-claim-credential": {
				const { verification, item } = await verifyOwnership(required);
				const { site } = await claimed();
				const probe = await authorityProbe.canStillMutate({
					siteId: site.record.siteId,
				});
				return outcome(item, verification.verified, {
					preClaimCredentialAccepted:
						probe.usable || (await passwordOpensSite(site)),
				});
			}
		}
	};

	const bindingFor = (site: LiveSite): CapabilityBindingInput => ({
		schemaVersion: "hobo.capability-binding/v1",
		id: `${site.record.deploymentRef}#http`,
		resourceRef: `netlify:site:${site.record.siteId}`,
		capabilityProfileRef: "web.static/v1",
		bindingProfileRef: "binding.http/v1",
		type: "http",
		provider: NETLIFY_PROVIDER_ID,
		endpoints: [
			{
				protocol: "https",
				addressRef: {
					host: new URL(site.record.siteUrl).hostname,
					port: 443,
					tls: true,
				},
			},
		],
		...(site.record.visitorPasswordRef === undefined
			? undefined
			: { credentialRef: site.record.visitorPasswordRef }),
		expiresAtMs: site.record.claimDeadlineMs,
		renewable: false,
		rotationSupported: semantics.supportsRotation,
		revocationSupported: semantics.supportsRevocation,
		producerEvidenceRef: semantics.trustEvidenceRef,
	});

	const bindingRecord = (site: LiveSite) =>
		parseJsonValue(JSON.stringify(bindingFor(site)));

	const binding = async (input: BindingRequest) => {
		if (input.step === "rotate") {
			throw options.unsupported("no credential of the site survives a claim");
		}
		if (input.step === "produce") {
			return { caseId: input.caseId, binding: bindingRecord(requireSite()) };
		}
		const { site, status } = await unclaimedRemoval();
		return {
			caseId: input.caseId,
			binding: bindingRecord(site),
			expiredUse: {
				declared: "refuse",
				observed: GONE.includes(status) ? "refused" : "accepted",
			},
		};
	};

	const unclaimedRemoval = () => {
		if (removal === undefined) {
			throw new Error("no second site was left unclaimed");
		}
		return removal;
	};

	async function observeDocumentedLifetime() {
		const { site, lastSeenAtMs, goneAtMs } = await unclaimedRemoval();
		return {
			source: "provider-documentation" as const,
			url: NETLIFY_ANONYMOUS_LIFETIME_SOURCE.url,
			checkedAt: NETLIFY_ANONYMOUS_LIFETIME_SOURCE.checkedAt,
			windowMs: NETLIFY_ANONYMOUS_CLAIM_WINDOW_MS,
			createdAtMs: site.startedAtMs,
			lastSeenAtMs,
			goneAtMs,
		};
	}

	async function removeOwned(siteId: string) {
		if ((await ownedSite(siteId)) === undefined) return false;
		const response = await request({
			method: "DELETE",
			path: `/sites/${encodeURIComponent(siteId)}`,
			token: await ownerToken(),
		});
		if (response.status < 200 || response.status >= 300) return false;
		const after = await request({
			method: "GET",
			path: `/sites/${encodeURIComponent(siteId)}`,
			token: await ownerToken(),
		});
		return GONE.includes(after.status);
	}

	async function cleanup(handles: readonly Handle[]) {
		stopped = true;
		const destroyed: string[] = [];
		for (const { id } of handles) {
			const gone =
				removed?.site.record.siteId === id ||
				(await removeOwned(id).catch(() => false));
			if (gone) destroyed.push(id);
		}
		const leaked = handles
			.map(({ id }) => id)
			.filter((id) => !destroyed.includes(id));
		return {
			attempted: handles.map(({ id }) => id),
			destroyed,
			leaked,
			detail:
				leaked.length === 0
					? "the claimed site was deleted and the unclaimed one was seen removed"
					: "HoBo could not confirm that every site is gone. Netlify documents that it removes an unclaimed site after one hour; delete a claimed one in the Netlify dashboard",
		};
	}

	return {
		bootstrap,
		claim,
		binding,
		migration: async (): Promise<never> => {
			throw options.unsupported("the product has no export path");
		},
		provision,
		cleanup,
		observeDocumentedLifetime,
	};
}

type RemovalObservation = {
	readonly site: LiveSite;
	readonly lastSeenAtMs: number;
	readonly goneAtMs: number;
	readonly status: number;
};

export const NETLIFY_LIVE_CONSENT =
	"HoBo will publish two small test pages on Netlify without an account. You claim the first into your own Netlify team, and HoBo deletes it at the end. Nobody claims the second, so HoBo can see whether Netlify removes it after its documented hour.";

function isClaimLanding(address: string, siteName: string): boolean {
	let url: URL;
	try {
		url = new URL(address.trim());
	} catch {
		return false;
	}
	const [, section, name] = url.pathname.split("/");
	return (
		url.protocol === "https:" &&
		url.host === "app.netlify.com" &&
		(section === "projects" || section === "sites") &&
		name === siteName
	);
}

async function readStatus(
	read: () => Promise<{ readonly status: number }>,
): Promise<number | undefined> {
	try {
		return (await read()).status;
	} catch {
		return undefined;
	}
}

function once<TArgs extends readonly unknown[], TResult>(
	run: (...args: TArgs) => Promise<TResult>,
): (...args: TArgs) => Promise<TResult> {
	let result: Promise<TResult> | undefined;
	return (...args) => {
		result ??= run(...args);
		return result;
	};
}
