import {
	type HttpTransport,
	parseResolveRequest,
	type ResolveRequest,
	ResourceMutationNotSentError,
	type ResourceResolver,
	resourceOwnerMark,
} from "@hobo/core";
import { isJsonObject, type JsonObject } from "@hobo/core/json";
import {
	describeResourceOwnership,
	type OwnershipIdentity,
} from "@hobo/testing-conformance/cloud";
import { describe, expect, it } from "vitest";
import {
	VERCEL_BLOB_PRODUCT_ID,
	VERCEL_CRON_PRODUCT_ID,
	VERCEL_EDGE_CONFIG_PRODUCT_ID,
	VERCEL_GIT_FUNCTION_PRODUCT_ID,
	VERCEL_PROJECT_PRODUCT_ID,
	VERCEL_QUEUE_PRODUCT_ID,
	VERCEL_SANDBOX_HOST_PRODUCT_ID,
	VERCEL_SCHEDULE_PRODUCT_ID,
	VERCEL_STATIC_DEPLOY_PRODUCT_ID,
	vercelResolverRegistry,
} from "../src/index.js";
import {
	createFakeVercel,
	emptyTeam,
	FAKE_TEAM,
	type FakeTeam,
	fakeConnection,
	fakeDeployment,
	fakeProject,
	fakeSchedule,
	fakeStore,
	inventoryOf,
} from "./support/fake-vercel.js";

const NAME = "storefront";
const OWNER = `sha256:${"a1".repeat(32)}`;
const OWNER_NAME = `hobo-${"a1".repeat(13)}`;
const REVISION = "0123456789abcdef0123456789abcdef01234567";
const APPROVED_PROJECT = "prj_approved";
const BUILD = "pnpm build";
const PREVIEW_BRANCH = "hobo-preview";
const SOURCE = {
	project: "hobo-ci",
	organization: "Hobo-Labs",
	repository: "HoBo",
	revision: REVISION,
	rootDirectory: "apps/relay",
	teamId: FAKE_TEAM,
};
const IMPORTED_PROJECT = `${FAKE_TEAM}/${SOURCE.project}`;
const SCHEDULE = {
	name: "repair",
	topic: "hobo-ci",
	cron: "*/15 * * * *",
};
const COMPONENT = {
	...SOURCE,
	deploymentId: "dpl_theirs",
	environment: "production",
	entry: "api/queue.ts",
};

type SeedForeign = (team: FakeTeam) => void | Promise<void>;

interface OwnedProduct {
	readonly slot: string;
	readonly proof: "recorded-id" | "never-mutates";
	readonly desired: JsonObject;
	readonly imports?: readonly string[];
	readonly prepare?: (team: FakeTeam, owner: string | undefined) => void;
	readonly approved?: (team: FakeTeam) => void;
	readonly foreign: SeedForeign;
}

const approveProject = ({ projects }: FakeTeam) =>
	projects.set(
		APPROVED_PROJECT,
		fakeProject(APPROVED_PROJECT, SOURCE.project, {
			rootDirectory: SOURCE.rootDirectory,
			buildCommand: BUILD,
		}),
	);

const buildOfAnotherRepository: SeedForeign = (team) => {
	approveProject(team);
	team.deployments.set(
		"dpl_theirs",
		fakeDeployment("dpl_theirs", APPROVED_PROJECT, {
			target: "production",
			meta: {
				githubCommitSha: REVISION,
				githubOrg: "Someone",
				githubRepo: "Else",
			},
		}),
	);
};

const deployPreview = (team: FakeTeam, owner: string | undefined) =>
	void team.deployments.set(
		COMPONENT.deploymentId,
		fakeDeployment(COMPONENT.deploymentId, APPROVED_PROJECT, {
			url: "storefront-preview.vercel.app",
			meta: {
				githubCommitSha: REVISION,
				githubCommitRef: PREVIEW_BRANCH,
				githubOrg: SOURCE.organization,
				githubRepo: SOURCE.repository,
				...(owner !== undefined && { hoboOwner: resourceOwnerMark(owner) }),
			},
		}),
	);

const unmarkedDeployment =
	(productId: string): SeedForeign =>
	async (team) => {
		await registry
			.get(productId)
			?.reconcile(requestFor(productId, {}), createFakeVercel(team));
	};

const PRODUCTS: ReadonlyMap<string, OwnedProduct> = new Map<
	string,
	OwnedProduct
>([
	[
		VERCEL_PROJECT_PRODUCT_ID,
		{
			slot: "web",
			proof: "recorded-id",
			desired: {
				name: NAME,
				buildCommand: BUILD,
				operationId: "operation-1",
			},
			foreign: ({ projects }) =>
				void projects.set("prj_theirs", fakeProject("prj_theirs", NAME)),
		},
	],
	[
		VERCEL_EDGE_CONFIG_PRODUCT_ID,
		{
			slot: "kv",
			proof: "recorded-id",
			desired: { slug: NAME },
			foreign: ({ globalConfigs }) =>
				void globalConfigs.set("ecfg_theirs", {
					id: "ecfg_theirs",
					slug: NAME,
					ownerId: FAKE_TEAM,
				}),
		},
	],
	[
		VERCEL_BLOB_PRODUCT_ID,
		{
			slot: "bucket",
			proof: "recorded-id",
			desired: {
				name: NAME,
				region: "iad1",
				access: "private",
				projectId: APPROVED_PROJECT,
				environments: ["production"],
				deleteWhenEmpty: true,
				operationId: "operation-1",
			},
			approved: approveProject,
			foreign: ({ stores }) =>
				void stores.set(
					"store_theirs",
					fakeStore("store_theirs", NAME, [
						fakeConnection("conn_theirs", APPROVED_PROJECT),
					]),
				),
		},
	],
	[
		VERCEL_STATIC_DEPLOY_PRODUCT_ID,
		{
			slot: "web",
			proof: "recorded-id",
			desired: {
				name: NAME,
				projectId: APPROVED_PROJECT,
				files: { "/index.html": "approved bytes" },
				operationId: "operation-1",
			},
			imports: [IMPORTED_PROJECT],
			approved: approveStaticProject,
			foreign: unmarkedDeployment(VERCEL_STATIC_DEPLOY_PRODUCT_ID),
		},
	],
	[
		VERCEL_GIT_FUNCTION_PRODUCT_ID,
		{
			slot: "service",
			proof: "recorded-id",
			desired: {
				...SOURCE,
				projectId: APPROVED_PROJECT,
				buildCommand: BUILD,
				operationId: "operation-1",
			},
			imports: [IMPORTED_PROJECT],
			approved: approveProject,
			foreign: unmarkedDeployment(VERCEL_GIT_FUNCTION_PRODUCT_ID),
		},
	],
	[
		VERCEL_QUEUE_PRODUCT_ID,
		{
			slot: "queue",
			proof: "never-mutates",
			desired: { ...COMPONENT, topic: "hobo-ci" },
			foreign: buildOfAnotherRepository,
		},
	],
	[
		VERCEL_CRON_PRODUCT_ID,
		{
			slot: "service",
			proof: "never-mutates",
			desired: {
				...COMPONENT,
				path: "/internal/cd/tick",
				cron: "* * * * *",
				maximumJitterSeconds: 60,
			},
			foreign: buildOfAnotherRepository,
		},
	],
	[
		VERCEL_SCHEDULE_PRODUCT_ID,
		{
			slot: "service",
			proof: "recorded-id",
			desired: {
				...COMPONENT,
				...SCHEDULE,
				environment: "preview",
				previewBranch: PREVIEW_BRANCH,
				maximumJitterSeconds: 900,
			},
			approved: (team) => {
				approveProject(team);
				team.schedules.set(
					SCHEDULE.name,
					fakeSchedule(APPROVED_PROJECT, SCHEDULE),
				);
			},
			prepare: (team, owner) => {
				if (!team.deployments.has(COMPONENT.deploymentId))
					deployPreview(team, owner);
			},
			foreign: (team) => deployPreview(team, undefined),
		},
	],
	[
		VERCEL_SANDBOX_HOST_PRODUCT_ID,
		{
			slot: "service",
			proof: "never-mutates",
			desired: {
				teamId: FAKE_TEAM,
				projectId: "prj_theirs",
				organization: SOURCE.organization,
				repository: SOURCE.repository,
				revision: REVISION,
				environment: "production",
				minimumSlots: 2,
				workload: {
					guestDurationMs: 1,
					proxyDurationMs: 1,
					guestVcpus: 1,
					guestMemoryMb: 1,
					proxyVcpus: 1,
					proxyMemoryMb: 1,
					guestNetworkBytes: 0,
					proxyNetworkBytes: 0,
					maxControlCalls: 0,
				},
			},
			foreign: ({ projects }) =>
				void projects.set(
					"prj_theirs",
					fakeProject("prj_theirs", NAME, {
						link: { type: "github", org: "Someone", repo: "Else" },
					}),
				),
		},
	],
]);

function approveStaticProject({ projects }: FakeTeam) {
	projects.set(APPROVED_PROJECT, fakeProject(APPROVED_PROJECT, SOURCE.project));
}

const claimed = new Set<string>();
const registry = vercelResolverRegistry({
	teamId: FAKE_TEAM,
	resolveCredential: async () => "vercel-token-value",
	mutationJournal: {
		persistence: "durable-cas",
		async claim({ mutationId }) {
			if (claimed.has(mutationId)) return { status: "uncertain" };
			claimed.add(mutationId);
			return { status: "claimed" };
		},
		async acknowledge() {},
		async uncertain() {},
	},
	mutationScope: {
		persistence: "durable-cas",
		async run(_scope, action) {
			try {
				return await action();
			} catch (error) {
				throw error instanceof ResourceMutationNotSentError
					? error.refusal
					: error;
			}
		},
	},
	verifyProjectControl: async ({ action }) => action !== "adopt",
	verifyProjectDeletion: async () => true,
	verifyPreviewScheduleTrack: async () => true,
	observeGitArtifact: async () => `sha256:${"c3".repeat(32)}`,
	verifyGitRetirement: async () => ({
		queuesDrained: true,
		fencedUntilRetired: true,
		evidenceRef: "drain:proof",
	}),
});

function requestFor(
	productId: string,
	identity: Partial<OwnershipIdentity>,
	desired: JsonObject = {},
): ResolveRequest {
	const product = PRODUCTS.get(productId);
	if (product === undefined)
		throw new Error(`no ownership world for ${productId}`);
	return parseResolveRequest({
		ref: {
			slot: product.slot,
			productId,
			logicalId: NAME,
			...(identity.physicalId === undefined
				? undefined
				: { physicalId: identity.physicalId }),
		},
		desired: { ...product.desired, ...desired },
		credentialRef: "hobo-token://vercel/deploy",
		...(identity.owner === undefined
			? undefined
			: { owner: identity.owner, imports: product.imports ?? [] }),
	});
}

function world(productId: string) {
	claimed.clear();
	const product = PRODUCTS.get(productId);
	const resolver = registry.get(productId);
	if (product === undefined || resolver === undefined)
		throw new Error(`no ownership world for ${productId}`);
	const team = emptyTeam();
	product.approved?.(team);
	return { product, resolver, team, transport: createFakeVercel(team) };
}

describeResourceOwnership("vercel", {
	registry,
	world: (productId) => {
		const { product, team, transport } = world(productId);
		return {
			proof: product.proof,
			transport,
			request: (identity) => {
				product.prepare?.(team, identity.owner);
				return requestFor(productId, identity);
			},
			seedForeign: () => product.foreign(team),
			inventory: () =>
				inventoryOf({
					...team,
					deployments: new Map(
						[...team.deployments].filter(
							([id, { meta }]) =>
								id !== COMPONENT.deploymentId ||
								!isJsonObject(meta) ||
								meta.hoboOwner === undefined,
						),
					),
				}),
		};
	},
});

describe("reading a resource HoBo did not create", () => {
	it.each([
		VERCEL_EDGE_CONFIG_PRODUCT_ID,
		VERCEL_BLOB_PRODUCT_ID,
		VERCEL_STATIC_DEPLOY_PRODUCT_ID,
		VERCEL_GIT_FUNCTION_PRODUCT_ID,
	])("%s refuses it to an owner and shows it to an observer", async (id) => {
		const { product, resolver, team, transport } = world(id);
		await product.foreign(team);
		await expect(
			resolver.read?.(requestFor(id, { owner: OWNER }), transport),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
		await expect(
			resolver.read?.(requestFor(id, {}), transport),
		).resolves.toBeDefined();
	});
});

describe("a name that carries the owner's mark", () => {
	it.each([
		[VERCEL_EDGE_CONFIG_PRODUCT_ID, { slug: OWNER_NAME }],
		[VERCEL_BLOB_PRODUCT_ID, { name: OWNER_NAME }],
	])("lets %s finish a create whose answer was lost", async (id, named) => {
		const { resolver, team, transport } = world(id);
		const request = requestFor(id, { owner: OWNER }, named);
		await expect(
			resolver.reconcile(request, async (call) => {
				const response = await transport(call);
				if (call.method === "POST") throw new Error("response lost");
				return response;
			}),
		).rejects.toThrow();
		const recovered = await resolver.reconcile(request, transport);
		expect(recovered.action).not.toBe("create");
		expect(team.globalConfigs.size + team.stores.size).toBe(1);
	});
});

interface LosingWorld {
	readonly resolver: ResourceResolver;
	readonly team: FakeTeam;
	readonly transport: HttpTransport;
	readonly losing: (path: RegExp) => HttpTransport;
}

function losingWorld(productId: string): LosingWorld {
	const { resolver, team, transport } = world(productId);
	return {
		resolver,
		team,
		transport,
		losing: (path) => async (call) => {
			const response = await transport(call);
			if (call.method === "POST" && path.test(new URL(call.url).pathname))
				throw new Error("response lost");
			return response;
		},
	};
}

const DEPLOY = /^\/v13\/deployments$/u;
const CREATE_PROJECT = /^\/v11\/projects$/u;

describe("the owner mark in a deployment's metadata", () => {
	it.each([VERCEL_STATIC_DEPLOY_PRODUCT_ID, VERCEL_GIT_FUNCTION_PRODUCT_ID])(
		"lets %s recognise a deployment whose answer was lost",
		async (id) => {
			const { resolver, team, transport, losing } = losingWorld(id);
			const request = requestFor(id, { owner: OWNER });
			await expect(
				resolver.reconcile(request, losing(DEPLOY)),
			).rejects.toThrow();
			expect(await resolver.reconcile(request, transport)).toMatchObject({
				action: "adopt",
				outputs: { ready: true },
			});
			expect(team.deployments.size).toBe(1);
		},
	);
});

describe("the owner mark in a project's environment", () => {
	const { projectId: _pinned, ...unpinned } =
		PRODUCTS.get(VERCEL_GIT_FUNCTION_PRODUCT_ID)?.desired ?? {};
	const revision = (
		sha: string,
		operationId: string,
		owner = OWNER,
	): ResolveRequest => ({
		...requestFor(VERCEL_GIT_FUNCTION_PRODUCT_ID, { owner }),
		imports: [],
		desired: { ...unpinned, revision: sha, operationId },
	});
	const NEXT_REVISION = "f".repeat(40);
	const freshWorld = () => {
		const created = losingWorld(VERCEL_GIT_FUNCTION_PRODUCT_ID);
		created.team.projects.clear();
		return created;
	};

	it("lets a project HoBo created take a second revision", async () => {
		const { resolver, team, transport } = freshWorld();
		const first = await resolver.reconcile(
			revision(REVISION, "operation-1"),
			transport,
		);
		const second = await resolver.reconcile(
			revision(NEXT_REVISION, "operation-2"),
			transport,
		);
		expect([first.action, second.action]).toEqual(["create", "create"]);
		expect(second.physicalId).not.toBe(first.physicalId);
		expect(team.projects.size).toBe(1);
		await expect(
			resolver.reconcile(
				revision("e".repeat(40), "operation-3", `sha256:${"b2".repeat(32)}`),
				transport,
			),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
		expect(team.deployments.size).toBe(2);
	});

	it.each([
		["a project creation", CREATE_PROJECT],
		["a first deployment", DEPLOY],
	])("lets HoBo continue after the answer to %s was lost", async (_, path) => {
		const { resolver, team, transport, losing } = freshWorld();
		const request = revision(REVISION, "operation-1");
		await expect(resolver.reconcile(request, losing(path))).rejects.toThrow();
		expect(await resolver.reconcile(request, transport)).toMatchObject({
			outputs: { ready: true },
		});
		expect(team.projects.size).toBe(1);
		expect(team.deployments.size).toBe(1);
	});

	it("lets HoBo deploy again after Vercel refused the first deployment", async () => {
		const { resolver, team, transport } = freshWorld();
		await expect(
			resolver.reconcile(revision(REVISION, "operation-1"), async (call) =>
				call.method === "POST" && DEPLOY.test(new URL(call.url).pathname)
					? { status: 500, headers: {}, body: "{}" }
					: transport(call),
			),
		).rejects.toThrow();
		expect(
			(
				await resolver.reconcile(
					revision(NEXT_REVISION, "operation-2"),
					transport,
				)
			).action,
		).toBe("create");
		expect(team.projects.size).toBe(1);
	});

	it("does not take the approved projectId as proof when an owner asks", async () => {
		for (const id of [
			VERCEL_GIT_FUNCTION_PRODUCT_ID,
			VERCEL_STATIC_DEPLOY_PRODUCT_ID,
		]) {
			const { resolver, team, transport } = losingWorld(id);
			const request = requestFor(id, { owner: OWNER });
			const before = inventoryOf(team);
			await expect(
				resolver.reconcile({ ...request, imports: [] }, transport),
			).rejects.toThrow(`"${IMPORTED_PROJECT}"`);
			expect(inventoryOf(team)).toBe(before);
			await resolver.reconcile(
				{ ...request, imports: [APPROVED_PROJECT] },
				transport,
			);
			expect(inventoryOf(team)).not.toBe(before);
		}
	});

	it("lets the project product finish a creation whose answer was lost", async () => {
		const { resolver, team, transport, losing } = losingWorld(
			VERCEL_PROJECT_PRODUCT_ID,
		);
		const request = requestFor(VERCEL_PROJECT_PRODUCT_ID, { owner: OWNER });
		await expect(
			resolver.reconcile(request, losing(CREATE_PROJECT)),
		).rejects.toThrow();
		expect((await resolver.reconcile(request, transport)).action).toBe("adopt");
		expect(team.projects.size).toBe(1);
	});
});

describe("a schedule on a deployment HoBo did not mark", () => {
	it("is enabled only when the operator imports it by name", async () => {
		const { resolver, team, transport } = losingWorld(
			VERCEL_SCHEDULE_PRODUCT_ID,
		);
		deployPreview(team, undefined);
		const request = requestFor(VERCEL_SCHEDULE_PRODUCT_ID, { owner: OWNER });
		await expect(resolver.reconcile(request, transport)).rejects.toMatchObject({
			code: "RESOLVER_OWNERSHIP_UNPROVEN",
		});
		expect(team.schedules.get(SCHEDULE.name)?.state).toBe("inactive");
		await resolver.reconcile(
			{
				...request,
				imports: [`${COMPONENT.deploymentId}/schedules/${SCHEDULE.name}`],
			},
			transport,
		);
		expect(team.schedules.get(SCHEDULE.name)?.state).toBe("active");
	});
});

describe("a Blob store whose first connection failed", () => {
	const CONNECT = /\/connections$/u;
	const lost = (losing: (path: RegExp) => HttpTransport) => losing(CONNECT);
	const refused =
		(transport: HttpTransport): HttpTransport =>
		async (call) =>
			CONNECT.test(new URL(call.url).pathname)
				? { status: 500, headers: {}, body: "{}" }
				: transport(call);
	const unreadable =
		(transport: HttpTransport): HttpTransport =>
		async (call) =>
			call.method === "GET" &&
			/\/stores\/store_/u.test(new URL(call.url).pathname)
				? { status: 500, headers: {}, body: "{}" }
				: transport(call);
	it.each([
		["the connection answer was lost", "lost"],
		["Vercel refused the connection", "refused"],
		["the new store could not be read", "unreadable"],
	])("keeps its id and is finished later when %s", async (_, fault) => {
		const { resolver, team, transport, losing } = losingWorld(
			VERCEL_BLOB_PRODUCT_ID,
		);
		const faulty = {
			lost: lost(losing),
			refused: refused(transport),
			unreadable: unreadable(transport),
		}[fault];
		if (faulty === undefined) throw new Error(`unknown fault ${fault}`);
		const first = await resolver.reconcile(
			requestFor(VERCEL_BLOB_PRODUCT_ID, { owner: OWNER }),
			faulty,
		);
		const [storeId] = team.stores.keys();
		expect(first).toMatchObject({
			action: "create",
			physicalId: storeId,
			outputs: { ready: false, operationConfirmed: false },
		});
		expect(first.diagnostics).toHaveLength(1);
		const finished = await resolver.reconcile(
			requestFor(
				VERCEL_BLOB_PRODUCT_ID,
				{ owner: OWNER, physicalId: first.physicalId },
				{ operationId: "operation-2" },
			),
			transport,
		);
		expect(finished.physicalId).toBe(storeId);
		expect(finished.outputs.oidc).toBe(true);
		expect(team.stores.size).toBe(1);
	});
});
