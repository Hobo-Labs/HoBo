import type {
	HttpTransport,
	ResolveRequest,
	ResourceMutationJournal,
} from "@hobo/core";
import type { PactLifecycle } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	createVercelGitFunctionResolver,
	VERCEL_GIT_FUNCTION_PRODUCT_ID,
} from "../src/git-function-resolver.js";
import {
	discardPactWorld,
	expectPactWorldsHonoured,
	recordedPactWorld,
} from "./support/pact-git-and-preflight.js";

afterEach(expectPactWorldsHonoured);

const revision = "0123456789abcdef0123456789abcdef01234567";
const artifact = `sha256:${"a".repeat(64)}`;
const request: ResolveRequest = {
	ref: {
		slot: "service",
		productId: VERCEL_GIT_FUNCTION_PRODUCT_ID,
		logicalId: "cd",
	},
	desired: {
		project: "hobo-cd",
		organization: "Hobo-Labs",
		repository: "HoBo",
		revision,
		rootDirectory: "apps/cli",
		buildCommand: "pnpm build",
		teamId: "team_owned",
		operationId: "operation-1",
	},
	credentialRef: "hobo-secret://vercel/owned",
};
const approved: ResolveRequest = {
	...request,
	desired: { ...request.desired, projectId: "prj_owned" },
};
function journal(): ResourceMutationJournal {
	const entries = new Map<string, string>();
	return {
		persistence: "durable-cas",
		async claim({ mutationId, requestDigest }) {
			const prior = entries.get(mutationId);
			if (prior) {
				if (prior !== requestDigest) throw new Error("mutation digest changed");
				return { status: "uncertain" };
			}
			entries.set(mutationId, requestDigest);
			return { status: "claimed" };
		},
		async acknowledge() {},
		async uncertain() {},
	};
}
const PROJECT = "GET /v9/projects/hobo-cd?teamId=team_owned";
const CREATE_PROJECT = "POST /v11/projects?teamId=team_owned";
const DEPLOYMENTS =
	"GET /v7/deployments?projectId=prj_owned&limit=100&teamId=team_owned";
const CREATE_DEPLOYMENT = "POST /v13/deployments?teamId=team_owned";
const DEPLOYMENT =
	"GET /v13/deployments/dpl_owned?withGitRepoInfo=true&teamId=team_owned";
const DELETE_DEPLOYMENT = "DELETE /v13/deployments/dpl_owned?teamId=team_owned";

function deploymentLifecycle(label: string): PactLifecycle {
	return {
		initial: "absent",
		created: "deployed",
		creates: [CREATE_DEPLOYMENT],
		answers: {
			absent: {
				[DEPLOYMENTS]: `${label}: list the project deployments before any exists`,
				[DEPLOYMENT]: `${label}: read the deployment after it is gone`,
			},
			deployed: {
				[DEPLOYMENTS]: `${label}: list the project deployments after the create`,
				[DEPLOYMENT]: `${label}: read the deployment with Git repository info`,
			},
		},
		transitions: {
			[CREATE_DEPLOYMENT]: "deployed",
			[DELETE_DEPLOYMENT]: "absent",
		},
	};
}

const LIFECYCLES = {
	"tok-git-pinned": deploymentLifecycle("pinned project"),
	"tok-git-preview": {
		initial: "absent",
		created: "deployed",
		creates: [CREATE_DEPLOYMENT],
		answers: {
			absent: {
				[DEPLOYMENTS]:
					"preview: list the project deployments before any exists",
			},
			deployed: {
				[DEPLOYMENTS]: "preview: list the project deployments after the create",
			},
		},
		transitions: { [CREATE_DEPLOYMENT]: "deployed" },
	},
	"tok-git-new-project": {
		initial: "no-project",
		created: "deployed",
		creates: [CREATE_PROJECT, CREATE_DEPLOYMENT],
		answers: {
			"no-project": {
				[PROJECT]: "new project: read the project before it exists",
			},
			project: {
				[PROJECT]: "new project: read the project after the create",
				[DEPLOYMENTS]:
					"new project: list the project deployments before any exists",
			},
			deployed: {
				[PROJECT]: "new project: read the project after the create",
				[DEPLOYMENTS]:
					"new project: list the project deployments after the create",
			},
		},
		transitions: {
			[CREATE_PROJECT]: "project",
			[CREATE_DEPLOYMENT]: "deployed",
		},
	},
} satisfies Record<string, PactLifecycle>;

type GitToken =
	| keyof typeof LIFECYCLES
	| "tok-git-env-blob"
	| "tok-git-env-turso"
	| "tok-git-preview-mismatch"
	| "tok-git-other-commit"
	| "tok-git-foreign-team"
	| "tok-git-foreign-settings"
	| "tok-git-source-built"
	| "tok-git-inventory-denied";

function lifecycleFor(token: GitToken): PactLifecycle | undefined {
	return Object.hasOwn(LIFECYCLES, token)
		? LIFECYCLES[token as keyof typeof LIFECYCLES]
		: undefined;
}

function fixture(
	token: GitToken,
	options: {
		lostPost?: boolean;
		noArtifact?: boolean;
		retirementProof?: boolean;
		inventoryProof?: "valid" | "foreign" | "expired" | "denied";
		verifyEnv?: boolean;
	} = {},
) {
	const recorded = recordedPactWorld(lifecycleFor(token));
	const { calls, world } = recorded;
	const transport: HttpTransport = async (call) => {
		const response = await recorded.transport(call);
		if (
			options.lostPost &&
			call.method === "POST" &&
			new URL(call.url).pathname === "/v13/deployments"
		)
			throw new Error("lost response");
		return response;
	};
	const resolver = createVercelGitFunctionResolver({
		teamId: "team_owned",
		resolveCredential: async () => token,
		mutationJournal: journal(),
		...(options.verifyEnv
			? { verifyGitDeploymentEnvironment: async () => true }
			: undefined),
		...(options.retirementProof
			? {
					verifyGitRetirement: async () => ({
						queuesDrained: true,
						fencedUntilRetired: true,
						evidenceRef: "drain:deployment-proof",
					}),
				}
			: undefined),
		...(options.inventoryProof
			? {
					gitInventoryNowMs: () => 1_000,
					verifyGitInventoryAccess: async (input) => ({
						...input,
						teamId:
							options.inventoryProof === "foreign"
								? "team_foreign"
								: input.teamId,
						readDeployment: options.inventoryProof !== "denied",
						enumerateAllDeployments: true,
						observedAtMs: 900,
						expiresAtMs: options.inventoryProof === "expired" ? 999 : 2_000,
						evidenceRef: "vercel:scoped-inventory-access",
					}),
				}
			: undefined),
		...(options.noArtifact
			? undefined
			: { observeGitArtifact: async () => artifact }),
	});
	return { calls, resolver, transport, world };
}
describe("supervised Vercel Git functions", () => {
	it("pins approved public environment in the operation and deployment without project-wide mutation", async () => {
		const environmentVariables = [
			{ name: "HOBO_CI_CACHE_MEMBERS", value: '["blob"]' },
		];
		const withEnvironment = {
			...request,
			desired: {
				...request.desired,
				projectId: "prj_owned",
				environmentVariables,
			},
		};
		const noAuthority = fixture("tok-git-env-blob");
		await expect(
			noAuthority.resolver.reconcile(withEnvironment, noAuthority.transport),
		).rejects.toThrow(/trusted host verification/u);
		expect(noAuthority.calls).toHaveLength(0);
		const f = fixture("tok-git-env-blob", { verifyEnv: true });
		await f.resolver.reconcile(withEnvironment, f.transport);
		const post = f.calls.find(
			(c) =>
				c.method === "POST" && new URL(c.url).pathname === "/v13/deployments",
		);
		const data = JSON.parse(post?.body ?? "{}");
		expect(data.env).toEqual({ HOBO_CI_CACHE_MEMBERS: '["blob"]' });
		expect(
			f.calls
				.filter((c) => c.method !== "GET")
				.map((c) => new URL(c.url).pathname),
		).toEqual(["/v13/deployments"]);
		const other = fixture("tok-git-env-turso", { verifyEnv: true });
		await other.resolver.reconcile(
			{
				...withEnvironment,
				desired: {
					...withEnvironment.desired,
					environmentVariables: [
						{ name: "HOBO_CI_CACHE_MEMBERS", value: '["blob","turso"]' },
					],
				},
			},
			other.transport,
		);
		const otherPost = other.calls.find(
			(c) =>
				c.method === "POST" && new URL(c.url).pathname === "/v13/deployments",
		);
		expect(JSON.parse(otherPost?.body ?? "{}").meta.hoboOperation).not.toEqual(
			data.meta.hoboOperation,
		);
		await expect(
			f.resolver.read?.(
				{
					...withEnvironment,
					desired: { ...withEnvironment.desired, source: true },
					ref: { ...withEnvironment.ref, physicalId: "dpl_owned" },
				},
				f.transport,
			),
		).rejects.toThrow(/source adoption/u);
	});
	it("stages preview without selecting production and verifies the observed environment", async () => {
		const f = fixture("tok-git-preview");
		const preview = {
			...approved,
			desired: {
				...approved.desired,
				environment: "preview",
				previewBranch: "hobo-preview",
			},
		};
		expect((await f.resolver.reconcile(preview, f.transport)).action).toBe(
			"create",
		);
		const post = f.calls.find(
			(call) =>
				call.method === "POST" &&
				new URL(call.url).pathname === "/v13/deployments",
		);
		const data = JSON.parse(post?.body ?? "{}");
		expect(data.target).toBeUndefined();
		expect(data.autoAssignCustomDomains).toBe(false);
		expect(data.gitSource).toMatchObject({
			ref: "hobo-preview",
			sha: revision,
		});
		expect((await f.resolver.reconcile(preview, f.transport)).action).toBe(
			"adopt",
		);
		const wrong = fixture("tok-git-preview-mismatch");
		await expect(
			wrong.resolver.reconcile(preview, wrong.transport),
		).rejects.toThrow(/identity, scope, revision or operation/u);
	});
	it("rejects unsupported environments before contacting Vercel", async () => {
		const f = fixture("tok-git-pinned");
		await expect(
			f.resolver.reconcile(
				{ ...request, desired: { ...request.desired, environment: "staging" } },
				f.transport,
			),
		).rejects.toThrow(/production or preview/u);
		expect(f.calls).toHaveLength(0);
		await expect(
			f.resolver.reconcile(
				{
					...request,
					desired: {
						...request.desired,
						environment: "preview",
						previewBranch: revision,
					},
				},
				f.transport,
			),
		).rejects.toThrow(/Git branch/u);
		for (const branch of ["refs/heads/main", revision.toUpperCase()])
			await expect(
				f.resolver.reconcile(
					{
						...request,
						desired: {
							...request.desired,
							environment: "preview",
							previewBranch: branch,
						},
					},
					f.transport,
				),
			).rejects.toThrow(/Git branch/u);
		expect(f.calls).toHaveLength(0);
	});
	it("creates the project and stages the exact production build without routing it", async () => {
		const f = fixture("tok-git-new-project");
		const result = await f.resolver.reconcile(request, f.transport);
		expect(result).toMatchObject({
			action: "create",
			physicalId: "dpl_owned",
			outputs: {
				ready: true,
				artifactDigest: artifact,
				servingEndpoint: "https://cd-immutable.vercel.app",
			},
		});
		const post = f.calls.find(
			(call) =>
				call.method === "POST" &&
				new URL(call.url).pathname === "/v13/deployments",
		);
		const data = JSON.parse(post?.body ?? "{}");
		expect(data).toMatchObject({
			project: "prj_owned",
			projectSettings: {
				rootDirectory: "apps/cli",
				buildCommand: "pnpm build",
				framework: null,
				sourceFilesOutsideRootDirectory: true,
			},
			target: "production",
			autoAssignCustomDomains: false,
			gitSource: {
				type: "github",
				org: "Hobo-Labs",
				repo: "HoBo",
				ref: revision,
				sha: revision,
			},
		});
		expect(f.calls.some((call) => call.url.includes("/promote/"))).toBe(false);
		const replay = await f.resolver.reconcile(request, f.transport);
		expect(replay.action).toBe("adopt");
		expect(f.calls.filter((call) => call.method === "POST")).toHaveLength(2);
	});
	it("recovers a lost deployment response without a second create", async () => {
		const f = fixture("tok-git-pinned", { lostPost: true });
		await expect(f.resolver.reconcile(approved, f.transport)).rejects.toThrow(
			"mutation outcome is uncertain",
		);
		expect((await f.resolver.reconcile(approved, f.transport)).action).toBe(
			"adopt",
		);
		expect(f.calls.filter((call) => call.method === "POST")).toHaveLength(1);
		expect(f.world.countCreates()).toBe(1);
	});
	it("requires independent artifact evidence before creating anything", async () => {
		const f = fixture("tok-git-new-project", { noArtifact: true });
		await expect(f.resolver.reconcile(request, f.transport)).rejects.toThrow(
			/artifact evidence/,
		);
		expect(f.calls.every((call) => call.method === "GET")).toBe(true);
	});
	it("rejects another team before provider mutations", async () => {
		const f = fixture("tok-git-foreign-team");
		await expect(f.resolver.reconcile(request, f.transport)).rejects.toThrow(
			/account/,
		);
		expect(f.calls.every((call) => call.method === "GET")).toBe(true);
	});
	it("pins the provider-confirmed project identity and never recreates a different project", async () => {
		const pinnedProject = {
			...request,
			desired: { ...request.desired, projectId: "prj_owned" },
		};
		const valid = fixture("tok-git-pinned");
		expect(
			(await valid.resolver.reconcile(pinnedProject, valid.transport))
				.physicalId,
		).toBe("dpl_owned");
		const wrong = fixture("tok-git-pinned");
		await expect(
			wrong.resolver.reconcile(
				{ ...request, desired: { ...request.desired, projectId: "prj_other" } },
				wrong.transport,
			),
		).rejects.toThrow(/project identity/u);
		expect(wrong.calls.every((call) => call.method === "GET")).toBe(true);
		const absent = fixture("tok-git-new-project");
		await expect(
			absent.resolver.reconcile(pinnedProject, absent.transport),
		).rejects.toThrow(/approved Vercel project is absent/u);
		expect(absent.calls.every((call) => call.method === "GET")).toBe(true);
	});
	it("does not accept a deployment built from another commit", async () => {
		const f = fixture("tok-git-other-commit");
		await expect(f.resolver.reconcile(approved, f.transport)).rejects.toThrow(
			/revision/,
		);
	});
	it("requires a producer fence and drain proof before deleting an owning deployment", async () => {
		const blocked = fixture("tok-git-pinned");
		await blocked.resolver.reconcile(approved, blocked.transport);
		const pinned = {
			...approved,
			ref: { ...approved.ref, physicalId: "dpl_owned" },
		};
		await expect(
			blocked.resolver.delete(pinned, blocked.transport),
		).rejects.toThrow(/drain.*fence/u);
		expect(blocked.calls.some((call) => call.method === "DELETE")).toBe(false);
		const allowed = fixture("tok-git-pinned", { retirementProof: true });
		await allowed.resolver.reconcile(approved, allowed.transport);
		await allowed.resolver.delete(pinned, allowed.transport);
		expect(
			allowed.calls.filter((call) => call.method === "DELETE"),
		).toHaveLength(1);
		expect(
			await allowed.resolver.read?.(pinned, allowed.transport),
		).toBeUndefined();
	});
	it("proves absence only with scoped inventory permission, the exact project and a persistent drain fence", async () => {
		const f = fixture("tok-git-pinned", {
			retirementProof: true,
			inventoryProof: "valid",
		});
		const pinned = {
			...request,
			ref: { ...request.ref, physicalId: "dpl_owned" },
			desired: { ...request.desired, projectId: "prj_owned" },
		};
		await f.resolver.reconcile({ ...pinned, ref: request.ref }, f.transport);
		expect(await f.resolver.observeAbsence?.(pinned, f.transport)).toBe(false);
		await f.resolver.delete(pinned, f.transport);
		expect(await f.resolver.observeAbsence?.(pinned, f.transport)).toBe(true);
		expect(
			f.calls
				.filter((call) => call.method === "GET")
				.some(
					(call) =>
						new URL(call.url).pathname === "/v7/deployments" &&
						new URL(call.url).searchParams.get("projectId") === "prj_owned",
				),
		).toBe(true);
		for (const inventoryProof of ["foreign", "expired", "denied"] as const) {
			const bad = fixture("tok-git-pinned", {
				retirementProof: true,
				inventoryProof,
			});
			await expect(
				bad.resolver.observeAbsence?.(pinned, bad.transport),
			).rejects.toThrow(/permission/u);
		}
		const missingProof = fixture("tok-git-pinned", { retirementProof: true });
		await expect(
			missingProof.resolver.observeAbsence?.(pinned, missingProof.transport),
		).rejects.toThrow(/inventory access/u);
		const noProject = fixture("tok-git-new-project", {
			retirementProof: true,
			inventoryProof: "valid",
		});
		await expect(
			noProject.resolver.observeAbsence?.(pinned, noProject.transport),
		).rejects.toThrow(/project scope/u);
		const wrongTeam = fixture("tok-git-foreign-team", {
			retirementProof: true,
			inventoryProof: "valid",
		});
		await expect(
			wrongTeam.resolver.observeAbsence?.(pinned, wrongTeam.transport),
		).rejects.toThrow(/identity or account/u);
		const noDrain = fixture("tok-git-pinned", { inventoryProof: "valid" });
		await expect(
			noDrain.resolver.observeAbsence?.(pinned, noDrain.transport),
		).rejects.toThrow(/drain.*fence/u);
	});
	it("rejects incomplete or unauthorized inventories and never deletes on an ambiguous missing read", async () => {
		const pinned = {
			...request,
			ref: { ...request.ref, physicalId: "dpl_owned" },
			desired: { ...request.desired, projectId: "prj_owned" },
		};
		const f = fixture("tok-git-pinned", {
			retirementProof: true,
			inventoryProof: "valid",
		});
		const incomplete: HttpTransport = async (call) =>
			new URL(call.url).pathname === "/v7/deployments"
				? {
						status: 200,
						headers: {},
						body: JSON.stringify({ deployments: [] }),
					}
				: f.transport(call);
		await expect(
			f.resolver.observeAbsence?.(pinned, incomplete),
		).rejects.toThrow(/inventory is incomplete/u);
		const denied = fixture("tok-git-inventory-denied", {
			retirementProof: true,
			inventoryProof: "valid",
		});
		await expect(
			denied.resolver.observeAbsence?.(pinned, denied.transport),
		).rejects.toThrow(/HTTP 403/u);
		const noAccess = fixture("tok-git-pinned", { retirementProof: true });
		await expect(
			noAccess.resolver.delete(pinned, noAccess.transport),
		).rejects.toThrow(/inventory access/u);
		expect(noAccess.calls.every((call) => call.method === "GET")).toBe(true);
	});
	it("can read an explicitly inventoried source from an earlier operation without accepting a foreign revision", async () => {
		const f = fixture("tok-git-pinned");
		await f.resolver.reconcile(approved, f.transport);
		const source = {
			...approved,
			ref: { ...approved.ref, physicalId: "dpl_owned" },
			desired: {
				...approved.desired,
				operationId: "later-operation",
				source: true,
			},
		};
		expect((await f.resolver.read?.(source, f.transport))?.physicalId).toBe(
			"dpl_owned",
		);
		await expect(
			f.resolver.read?.({ ...source, ref: approved.ref }, f.transport),
		).rejects.toThrow("exact approved native identity");
	});
	it("never deletes an adopted source deployment that lacks the HoBo operation marker", async () => {
		const f = fixture("tok-git-source-built", { retirementProof: true });
		const adopted = {
			...request,
			ref: { ...request.ref, physicalId: "dpl_owned" },
			desired: { ...request.desired, source: true },
		};
		expect((await f.resolver.read?.(adopted, f.transport))?.physicalId).toBe(
			"dpl_owned",
		);
		await expect(f.resolver.delete(adopted, f.transport)).rejects.toThrow(
			/operation marker/u,
		);
		expect(f.calls.some((call) => call.method === "DELETE")).toBe(false);
	});
	it("neither rewrites nor deploys into an unpinned existing project", async () => {
		const f = fixture("tok-git-foreign-settings");
		await expect(
			f.resolver.reconcile(request, f.transport),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
		expect(f.calls.every((call) => call.method === "GET")).toBe(true);
		expect(f.calls.some((call) => call.method === "PATCH")).toBe(false);
	});
	it("reports a deployment create whose operation marker the pact never recorded as a fidelity violation", async () => {
		const f = fixture("tok-git-pinned");
		discardPactWorld(f.world);
		await expect(
			f.resolver.reconcile(
				{
					...approved,
					desired: { ...approved.desired, operationId: "operation-2" },
				},
				f.transport,
			),
		).rejects.toThrow(/identity, scope, revision or operation/u);
		expect(
			f.world.fidelityViolations().map(({ kind, path }) => ({ kind, path })),
		).toEqual([
			{ kind: "body-mismatch", path: "/v13/deployments?teamId=team_owned" },
		]);
	});
});
