import { CueConstraintError } from "@hobo/core/cue";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { describe, expect, it } from "vitest";
import {
	collectStream,
	createInProcessCredentialBroker,
	createInProcessExecutor,
	deploy,
	deploymentImported,
	desiredSpecHash,
	type ParsedRecoveryEvidence,
	parseRecoveryEvidence,
	recordedTeardownPlan,
	runCompensation,
	runOrchestrator,
} from "../src/index.js";
import { openOrganizations } from "../src/organizations/index.js";
import {
	openProjectHost,
	type ProjectDeployments,
	projectInventory,
} from "../src/projects/index.js";
import { bindle, registry } from "./support/memory-gateway.js";
import { memoryJournal } from "./support/memory-tenancy.js";

const ADA = "idp.example/ada";
const BO = "idp.example/bo";
const TENANT = "acme";
const waive = (resourceId: string) =>
	parseRecoveryEvidence({ resourceId, statement: "waiver:test-data" });
const waiver = [waive("sessions")];
const cacheWaiver = waive("cache");

function world() {
	const { journal: store } = memoryJournal();
	const live = new Set<string>();
	let destroying = async () => {};
	let issued = 0;
	const newId = () => `id-${++issued}`;
	const deps = {
		store,
		actorHost: createInMemoryActorHost(),
		broker: createInProcessCredentialBroker(),
		executor: createInProcessExecutor({
			iac: {
				id: "local",
				preview: async () => ({ summary: "one change", changes: 1 }),
				apply: async ({ resourceId }) => {
					live.add(resourceId);
					return {};
				},
				destroy: async ({ resourceId }) => {
					await destroying();
					live.delete(resourceId);
				},
				refresh: async () => ({ drift: false, observed: {} }),
			},
		}),
	};
	const scope = (tenant: string, principal: string) => ({
		tenant,
		actor: { kind: "user" as const, id: principal },
	});
	const admit = (
		project: string,
		principal: string,
		port: string,
		names?: readonly string[],
	) =>
		deploy(
			{ store, actorHost: deps.actorHost, registry },
			{ deploymentId: project, bindle: bindle(port, names) },
			scope(TENANT, principal),
		);
	const events = (project: string) =>
		collectStream(store, `deployment:${project}`);
	const deployments = ({
		tenant,
		principal,
	}: {
		tenant: string;
		principal: string;
	}): ProjectDeployments => ({
		inspect: (project) =>
			projectInventory(store, project, scope(tenant, principal)),
		async teardown(project, evidence: readonly ParsedRecoveryEvidence[]) {
			const plan = recordedTeardownPlan(await events(project));
			if (plan === undefined) throw new Error("no recorded plan");
			const result = await runCompensation(
				deps,
				plan,
				project,
				{ resourceId: "sessions", reason: "project deletion" },
				{ ...scope(tenant, principal), recoveryEvidence: evidence },
			);
			return {
				status:
					result.status === "rolled-back"
						? ("destroyed" as const)
						: ("needs-human" as const),
				destroyed: result.destroyedOrder,
				...(result.missingRecoveryEvidence && {
					missingEvidence: result.missingRecoveryEvidence,
				}),
			};
		},
	});
	const host = openProjectHost({
		store,
		newId,
		deployments,
		report: (error) => {
			throw error;
		},
	});
	const organizations = (principal: string, tenant = TENANT) =>
		openOrganizations({
			store,
			member: { tenant, principal },
			newId,
			mayAssignProject: async () => true,
		});
	return {
		store,
		newId,
		live,
		host,
		failDestroyWith(message: string) {
			destroying = async () => {
				throw new Error(message);
			};
		},
		organizations,
		events,
		leave: (organization: string) =>
			store.append(
				`projects:${TENANT}`,
				[
					{
						type: "project.DeletionRequested",
						data: { organization, project: "shop", deletion: "left" },
					},
				],
				{
					expectedSeq: 1,
					tenant: TENANT,
					actor: { kind: "user", id: ADA },
				},
			),
		as: (principal: string, tenant = TENANT) => host.as({ tenant, principal }),
		admit,
		async up(project: string, principal = ADA, names = ["sessions"]) {
			const admitted = await admit(project, principal, "kv", names);
			if (admitted.status === "rejected") throw new Error(admitted.reason);
			await runOrchestrator(
				deps,
				admitted.plan,
				project,
				scope(TENANT, principal),
			);
		},
	};
}

async function placed(role: "owner" | "operator" | "viewer" = "owner") {
	const held = world();
	const owners = held.organizations(ADA);
	const { id: organization } = await owners.create("Acme");
	await owners.setMember(organization, BO, role);
	const { workspaces } = await owners.createWorkspace(
		organization,
		"Production",
	);
	const workspace = workspaces[0]?.id ?? "";
	const ada = held.as(ADA);
	await ada.create(organization, workspace, "shop", "Shop");
	return { ...held, owners, ada, bo: held.as(BO), organization, workspace };
}

describe("projects", () => {
	it("creates, renames, configures, archives and restores a project", async () => {
		const { ada, organization, workspace } = await placed();
		await ada.configure(organization, "shop", {
			name: "Storefront",
			description: "Sells things",
			protected: true,
		});
		await ada.archive(organization, "shop");
		expect(await ada.list(organization)).toEqual([
			{
				id: "shop",
				name: "Storefront",
				description: "Sells things",
				protected: true,
				archived: true,
				workspace: { id: workspace, name: "Production" },
			},
		]);
		await expect(
			ada.configure(organization, "shop", {
				name: "Other",
				description: "",
				protected: false,
			}),
		).rejects.toMatchObject({ code: "project-archived" });
		await ada.restore(organization, "shop");
		expect(await ada.get(organization, "shop")).toMatchObject({
			archived: false,
		});
	});

	it("lets one of two people create an ID at the same time", async () => {
		const { ada, bo, organization, workspace } = await placed();
		const outcomes = await Promise.allSettled([
			ada.create(organization, workspace, "api", "Ada's"),
			bo.create(organization, workspace, "api", "Bo's"),
		]);
		expect(outcomes.map(({ status }) => status)).toEqual([
			"fulfilled",
			"rejected",
		]);
		expect((await ada.get(organization, "api")).name).toBe("Ada's");
	});

	it("reads a project that was only placed in a workspace", async () => {
		const { ada, owners, organization, workspace } = await placed();
		await owners.assignProject(organization, workspace, "api");
		expect(await ada.get(organization, "api")).toMatchObject({
			name: "api",
			archived: false,
		});
	});

	it("refuses an ID that is taken, malformed or held by another account", async () => {
		const { ada, up, organization, workspace } = await placed();
		await up("theirs", BO);
		await expect(
			ada.create(organization, workspace, "shop", "Again"),
		).rejects.toMatchObject({ code: "project-exists" });
		await expect(
			ada.create(organization, workspace, "theirs", "Mine"),
		).rejects.toMatchObject({ code: "other-holder" });
		await expect(
			ada.create(organization, workspace, "../shop", "Mine"),
		).rejects.toThrow(CueConstraintError);
		expect(await ada.list(organization)).toHaveLength(1);
	});

	it("answers another tenant and a stranger as if there were no project", async () => {
		const { as, organization, workspace } = await placed();
		for (const outsider of [
			as(ADA, "globex"),
			as("idp.example/eve"),
			as("idp.example/eve", "globex"),
		])
			for (const attempt of [
				outsider.list(organization),
				outsider.get(organization, "shop"),
				outsider.inspect(organization, "shop"),
				outsider.create(organization, workspace, "mine", "Mine"),
				outsider.archive(organization, "shop"),
				outsider.remove(organization, "shop", waiver),
			])
				await expect(attempt).rejects.toMatchObject({ code: "not-found" });
	});

	it.each([
		["viewer", false],
		["operator", true],
	] as const)("lets a %s change a project: %s", async (role, configures) => {
		const { bo, ada, organization, workspace } = await placed(role);
		const changes = [
			() => bo.create(organization, workspace, "api", "API"),
			() =>
				bo.configure(organization, "shop", {
					name: "Bo's",
					description: "",
					protected: false,
				}),
			() => bo.archive(organization, "shop"),
			() => bo.restore(organization, "shop"),
		];
		for (const attempt of changes)
			if (configures) await attempt();
			else await expect(attempt()).rejects.toMatchObject({ code: "forbidden" });
		await expect(bo.remove(organization, "shop", [])).rejects.toMatchObject({
			code: "forbidden",
		});
		expect((await ada.get(organization, "shop")).deletion).toBeUndefined();
	});
});

describe("deleting a project", () => {
	it("finishes at once when nothing was deployed, and frees the ID", async () => {
		const { ada, host, owners, organization, workspace } = await placed();
		await ada.remove(organization, "shop", []);
		await host.idle();
		expect(await ada.get(organization, "shop")).toMatchObject({
			name: "Shop",
			deletion: { status: "deleted", destroyed: [] },
		});
		expect((await owners.get(organization)).workspaces[0]?.projects).toEqual(
			[],
		);
		await expect(ada.remove(organization, "shop", [])).rejects.toMatchObject({
			code: "not-found",
		});
		await ada.create(organization, workspace, "shop", "Second");
		const again = await ada.get(organization, "shop");
		expect(again).toMatchObject({ name: "Second" });
		expect(again.deletion).toBeUndefined();
	});

	it("destroys nothing without recovery evidence, then finishes with it", async () => {
		const { ada, host, live, up, organization } = await placed();
		await up("shop");
		expect(await ada.inspect(organization, "shop")).toEqual({
			standing: "held",
			resources: [
				{ name: "sessions", kind: "kv", provider: "self", holdsData: true },
			],
		});
		await ada.remove(organization, "shop", []);
		await host.idle();
		expect(await ada.get(organization, "shop")).toMatchObject({
			workspace: { name: "Production" },
			deletion: {
				status: "failed",
				destroyed: [],
				remaining: ["sessions"],
				missingEvidence: ["sessions"],
			},
		});
		expect([...live]).toEqual(["sessions"]);

		await ada.remove(organization, "shop", waiver);
		expect((await ada.get(organization, "shop")).deletion?.status).toBe(
			"pending",
		);
		await expect(
			ada.remove(organization, "shop", waiver),
		).rejects.toMatchObject({ code: "deletion-running" });
		await expect(ada.archive(organization, "shop")).rejects.toMatchObject({
			code: "deletion-running",
		});
		await host.idle();
		expect((await ada.get(organization, "shop")).deletion).toMatchObject({
			status: "deleted",
			destroyed: ["sessions"],
		});
		expect([...live]).toEqual([]);
	});

	it("destroys what earlier plans left, not only the latest plan", async () => {
		const { ada, host, live, up, organization } = await placed();
		await up("shop");
		await up("shop", ADA, ["cache"]);
		expect([...live].sort()).toEqual(["cache", "sessions"]);
		await ada.remove(organization, "shop", [...waiver, cacheWaiver]);
		await host.idle();
		expect((await ada.get(organization, "shop")).deletion?.status).toBe(
			"deleted",
		);
		expect([...live]).toEqual([]);
	});

	it("plans the provisioned specification after a changed one failed", async () => {
		const { events, up } = await placed();
		await up("shop");
		const before = await events("shop");
		const plan = recordedTeardownPlan(before);
		const [resource] = plan?.resources ?? [];
		const last = before.at(-1);
		if (plan === undefined || resource === undefined || last === undefined)
			throw new Error("nothing was deployed");
		const changed = { ...resource, region: "us" };
		const failed = [
			["deployment.Planned", { plan: { ...plan, resources: [changed] } }],
			[
				"resource.Provisioning",
				{ resourceId: resource.name, specHash: desiredSpecHash(changed) },
			],
			["resource.Failed", { resourceId: resource.name, reason: "preview" }],
		] as const;
		expect(
			recordedTeardownPlan([
				...before,
				...failed.map(([type, data], index) => ({
					...last,
					type,
					data,
					seq: last.seq + index + 1,
				})),
			])?.resources,
		).toEqual([resource]);
	});

	it("has no plan for a deployment that holds an imported resource", async () => {
		const { events, up } = await placed();
		await up("shop");
		const [first, ...rest] = await events("shop");
		if (first === undefined) throw new Error("nothing was deployed");
		const imported = deploymentImported({
			deploymentId: "shop",
			bindleHash: "sha256:imported",
			resources: ["legacy"],
		});
		expect(recordedTeardownPlan([first, ...rest])).toBeDefined();
		expect(
			recordedTeardownPlan([{ ...first, ...imported }, ...rest]),
		).toBeUndefined();
	});

	it("records a failed deletion while the deployment cannot be read", async () => {
		const { store, newId, organization } = await placed();
		const reported: string[] = [];
		let online = true;
		const offline = async () => {
			throw new Error("the provider is offline");
		};
		const host = openProjectHost({
			store,
			newId,
			deployments: () => ({
				inspect: async () =>
					online ? { standing: "none", resources: [] } : offline(),
				teardown: offline,
			}),
			report: ({ message }) => reported.push(message),
		});
		const ada = host.as({ tenant: TENANT, principal: ADA });
		const requested = ada.remove(organization, "shop", []);
		await requested;
		online = false;
		await host.idle();
		await expect(ada.inspect(organization, "shop")).rejects.toMatchObject({
			code: "deployment-unreachable",
		});
		expect(await ada.get(organization, "shop")).toMatchObject({
			deletion: { status: "failed", reason: "the provider is offline" },
		});
		expect(reported).toEqual([
			"the provider is offline",
			"the provider is offline",
		]);
	});

	it("finishes when the only deployment was rejected", async () => {
		const { ada, admit, host, organization } = await placed();
		expect((await admit("shop", ADA, "sql")).status).toBe("rejected");
		await ada.remove(organization, "shop", []);
		await host.idle();
		expect((await ada.get(organization, "shop")).deletion?.status).toBe(
			"deleted",
		);
	});

	it("leaves an interrupted project usable by owners who cannot continue it", async () => {
		const { bo, leave, up, organization } = await placed();
		await up("shop");
		await leave(organization);
		await expect(bo.remove(organization, "shop", waiver)).rejects.toMatchObject(
			{ code: "other-holder" },
		);
		await bo.archive(organization, "shop");
		expect(await bo.get(organization, "shop")).toMatchObject({
			archived: true,
			deletion: { status: "interrupted" },
		});
	});

	it("refuses a protected project and one that another account holds", async () => {
		const { ada, bo, live, up, organization } = await placed();
		await up("shop");
		await expect(bo.remove(organization, "shop", waiver)).rejects.toMatchObject(
			{ code: "other-holder" },
		);
		await ada.configure(organization, "shop", {
			name: "Shop",
			description: "",
			protected: true,
		});
		await expect(
			ada.remove(organization, "shop", waiver),
		).rejects.toMatchObject({ code: "deletion-protected" });
		expect((await ada.get(organization, "shop")).deletion).toBeUndefined();
		expect([...live]).toEqual(["sessions"]);
	});

	it("keeps a project whose resource could not be destroyed", async () => {
		const { ada, events, failDestroyWith, host, up, organization } =
			await placed();
		await up("shop", ADA, ["cache"]);
		await up("shop");
		failDestroyWith("the provider\nrefused");
		await ada.remove(organization, "shop", [...waiver, cacheWaiver]);
		await host.idle();
		expect(await ada.get(organization, "shop")).toMatchObject({
			workspace: { name: "Production" },
			deletion: { status: "failed", remaining: ["cache", "sessions"] },
		});
		await up("shop", ADA, ["other"]);
		expect(
			recordedTeardownPlan(await events("shop"))?.resources.map(
				({ name }) => name,
			),
		).toEqual(["cache", "sessions"]);
	});

	it("shows a deletion that a stopped server left, and continues it", async () => {
		const { ada, host, leave, live, up, organization } = await placed();
		await up("shop");
		await leave(organization);
		expect((await ada.get(organization, "shop")).deletion?.status).toBe(
			"interrupted",
		);
		await ada.remove(organization, "shop", waiver);
		await host.idle();
		expect((await ada.get(organization, "shop")).deletion).toMatchObject({
			status: "deleted",
			id: "left",
			destroyed: ["sessions"],
		});
		expect([...live]).toEqual([]);
	});

	it("leaves resources alone once the project left its workspace", async () => {
		const { ada, host, leave, live, owners, up, organization, workspace } =
			await placed();
		await up("shop");
		await leave(organization);
		await owners.unassignProject(organization, workspace, "shop");
		await ada.remove(organization, "shop", waiver);
		await host.idle();
		expect([...live]).toEqual(["sessions"]);
		const left = await ada.get(organization, "shop");
		expect(left).toMatchObject({
			deletion: { status: "failed", remaining: ["sessions"] },
		});
		expect(await ada.list(organization)).toEqual([left]);
	});

	it.each(["initial inspection", "append conflict"])(
		"keeps a same-ID replacement created during %s",
		async (phase) => {
			const { store, newId, ada, host, organization, workspace } =
				await placed();
			const original = await ada.get(organization, "shop");
			let replaced = false;
			let teardowns = 0;
			async function replace() {
				if (replaced) return;
				replaced = true;
				await ada.remove(organization, "shop", []);
				await host.idle();
				await ada.create(organization, workspace, "shop", original.name);
			}
			const worker = openProjectHost({
				store: {
					read: store.read,
					async append(stream, events, options) {
						if (
							phase === "append conflict" &&
							events.some(({ type }) => type === "project.DeletionRequested")
						)
							await replace();
						return store.append(stream, events, options);
					},
				},
				newId,
				deployments: () => ({
					async inspect() {
						if (phase === "initial inspection") await replace();
						return { standing: "held", resources: [] };
					},
					async teardown() {
						teardowns++;
						return { status: "destroyed", destroyed: [] };
					},
				}),
				report: (error) => {
					throw error;
				},
			});
			const stale = worker.as({ tenant: TENANT, principal: ADA });
			const result = stale.remove(organization, "shop", waiver);
			await expect(result).rejects.toMatchObject({ code: "not-found" });
			await worker.idle();
			expect(replaced).toBe(true);
			expect(teardowns).toBe(0);
			expect(await ada.get(organization, "shop")).toEqual(original);
		},
	);

	it("keeps a protected replacement in the same workspace when unassignment retries", async () => {
		const { store, newId, ada, host, organization, workspace } = await placed();
		let attempts = 0;
		const worker = openProjectHost({
			store: {
				read: store.read,
				async append(stream, events, options) {
					if (
						events.some(
							({ type }) => type === "organization.ProjectUnassigned",
						) &&
						++attempts === 1
					) {
						await ada.remove(organization, "shop", []);
						await host.idle();
						await ada.create(organization, workspace, "shop", "Replacement");
						await ada.configure(organization, "shop", {
							name: "Replacement",
							description: "",
							protected: true,
						});
					}
					return store.append(stream, events, options);
				},
			},
			newId,
			deployments: () => ({
				inspect: async () => ({ standing: "none", resources: [] }),
				async teardown() {
					throw new Error("there is no deployment");
				},
			}),
			report: (error) => {
				throw error;
			},
		});
		await worker
			.as({ tenant: TENANT, principal: ADA })
			.remove(organization, "shop", []);
		await worker.idle();
		const replacement = await ada.get(organization, "shop");
		expect(replacement).toMatchObject({
			name: "Replacement",
			protected: true,
			workspace: { id: workspace },
		});
		expect(replacement.deletion).toBeUndefined();
		expect(attempts).toBe(1);
	});

	for (const phase of ["inspect", "teardown"] as const) {
		it.each(["replace", "protect", "move", "fail"])(
			"stops a stale deletion when another writer can %s the project or request during " +
				phase,
			async (change) => {
				const { store, newId, owners, ada, host, organization, workspace, up } =
					await placed();
				const reached = Promise.withResolvers<void>();
				const resume = Promise.withResolvers<void>();
				let inspections = 0;
				let attempts = 0;
				const pause = async () => {
					reached.resolve();
					await resume.promise;
				};
				const worker = openProjectHost({
					store,
					newId,
					deployments: () => ({
						async inspect() {
							if (++inspections === 2 && phase === "inspect") await pause();
							return { standing: "held", resources: [] };
						},
						async teardown() {
							attempts++;
							if (phase === "teardown") await pause();
							return { status: "destroyed", destroyed: ["sessions"] };
						},
					}),
					report: (error) => {
						throw error;
					},
				});
				if (change === "fail") await up("shop");
				await worker
					.as({ tenant: TENANT, principal: ADA })
					.remove(organization, "shop", waiver);
				await reached.promise;
				let expected = workspace;
				try {
					if (change === "protect")
						await ada.configure(organization, "shop", {
							name: "Shop",
							description: "",
							protected: true,
						});
					else if (change === "fail") {
						await ada.remove(organization, "shop", []);
						await host.idle();
					} else {
						await owners.unassignProject(organization, workspace, "shop");
						if (change === "replace")
							await ada.create(organization, workspace, "shop", "Replacement");
						else {
							const moved = await owners.createWorkspace(organization, "Next");
							expected =
								moved.workspaces.find(({ name }) => name === "Next")?.id ?? "";
							await owners.assignProject(organization, expected, "shop");
						}
					}
				} finally {
					resume.resolve();
					await worker.idle();
				}
				expect(attempts).toBe(phase === "inspect" ? 0 : 1);
				const current = await ada.get(organization, "shop");
				expect(current.workspace?.id).toBe(expected);
				if (change === "replace") {
					expect(current.name).toBe("Replacement");
					expect(current.deletion).toBeUndefined();
				} else {
					expect(current.deletion?.status).toBe("failed");
					if (change === "fail")
						expect(current.deletion).toMatchObject({
							missingEvidence: ["sessions"],
							destroyed: [],
						});
				}
			},
		);
	}

	for (const phase of ["inspect", "teardown"] as const) {
		it(`handles loss of ownership during ${phase} without repeating teardown`, async () => {
			const { store, newId, organizations, organization } = await placed();
			const other = organizations(BO);
			let inspecting = 0;
			let attempts = 0;
			const demote = () => other.setMember(organization, ADA, "viewer");
			const host = openProjectHost({
				store,
				newId,
				deployments: () => ({
					async inspect() {
						if (++inspecting === 2 && phase === "inspect") await demote();
						return { standing: "held", resources: [] };
					},
					async teardown() {
						attempts++;
						if (phase === "teardown" && attempts === 1) await demote();
						return { status: "destroyed", destroyed: ["sessions"] };
					},
				}),
				report: (error) => {
					throw error;
				},
			});
			const ada = host.as({ tenant: TENANT, principal: ADA });
			await ada.remove(organization, "shop", waiver);
			await host.idle();
			expect(attempts).toBe(phase === "inspect" ? 0 : 1);
			await other.setMember(organization, ADA, "owner");
			expect((await ada.get(organization, "shop")).deletion?.status).toBe(
				"failed",
			);
			await ada.remove(organization, "shop", waiver);
			await host.idle();
			expect(attempts).toBe(1);
			expect((await ada.get(organization, "shop")).deletion).toMatchObject({
				status: "deleted",
				destroyed: ["sessions"],
			});
		});
	}
});
