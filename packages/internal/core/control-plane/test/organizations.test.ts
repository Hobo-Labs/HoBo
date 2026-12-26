import { CueConstraintError } from "@hobo/core/cue";
import { describe, expect, it } from "vitest";
import { subjectErasureRequested } from "../src/events.js";
import {
	openOrganizations,
	organizationPermits,
	organizationPersonalData,
	organizationStream,
	type Role,
} from "../src/organizations/index.js";
import {
	createTenantKeyWrapper,
	createTenantLifecycle,
} from "../src/tenant-lifecycle/index.js";
import { memoryJournal, memoryKeys } from "./support/memory-tenancy.js";

const ADA = "idp.example/ada";
const BO = "idp.example/bo";

function harness(store = memoryJournal().journal) {
	let issued = 0;
	return {
		store,
		as: (principal: string, tenant = "acme") =>
			openOrganizations({
				store,
				member: { tenant, principal },
				newId: () => `id-${++issued}`,
				mayAssignProject: async (project) => project !== "not-yours",
			}),
	};
}

async function staffed(role: Role) {
	const { store, as } = harness();
	const owner = as(ADA);
	const { id } = await owner.create("Acme");
	await owner.setMember(id, BO, role);
	const { workspaces } = await owner.createWorkspace(id, "Production");
	return {
		store,
		as,
		owner,
		member: as(BO),
		id,
		workspace: workspaces[0]?.id ?? "",
	};
}

describe("organizations", () => {
	it("keeps an organization, its workspaces and their projects", async () => {
		const { as } = harness();
		const ada = as(ADA);
		const { id } = await ada.create("Acme");
		const workspace =
			(await ada.createWorkspace(id, "Staging")).workspaces[0]?.id ?? "";
		await ada.renameWorkspace(id, workspace, "Production");
		await ada.assignProject(id, workspace, "shop");
		await ada.rename(id, "Acme Ltd");
		expect(await as(ADA).list()).toEqual([
			{
				id,
				name: "Acme Ltd",
				members: [{ principal: ADA, role: "owner" }],
				workspaces: [{ id: workspace, name: "Production", projects: ["shop"] }],
			},
		]);
		await expect(ada.removeWorkspace(id, workspace)).rejects.toMatchObject({
			code: "workspace-in-use",
		});
		await ada.unassignProject(id, workspace, "shop");
		expect((await ada.removeWorkspace(id, workspace)).workspaces).toEqual([]);
	});

	it("hides an organization from other tenants and from non-members", async () => {
		const { as } = harness();
		const { id } = await as(ADA).create("Acme");
		for (const outsider of [as(BO), as(ADA, "globex"), as(BO, "globex")]) {
			expect(await outsider.list()).toEqual([]);
			for (const attempt of [
				outsider.get(id),
				outsider.rename(id, "Mine"),
				outsider.setMember(id, BO, "owner"),
				outsider.createWorkspace(id, "Mine"),
			])
				await expect(attempt).rejects.toMatchObject({ code: "not-found" });
		}
		expect((await as(BO).create("Acme")).id).not.toBe(id);
	});

	it.each([
		["owner", true, true],
		["operator", true, false],
		["viewer", false, false],
	] as const)(
		"lets a %s do only what the role grants",
		async (role, configures, administers) => {
			const { member, id, workspace } = await staffed(role);
			const held = await member.get(id);
			expect(organizationPermits(held, BO, "configure")).toBe(configures);
			expect(organizationPermits(held, BO, "administer")).toBe(administers);
			const outcome = (allowed: boolean, attempt: Promise<unknown>) =>
				allowed
					? expect(attempt).resolves.toBeDefined()
					: expect(attempt).rejects.toMatchObject({ code: "forbidden" });
			await outcome(configures, member.createWorkspace(id, "Second"));
			await outcome(configures, member.assignProject(id, workspace, "shop"));
			await outcome(administers, member.rename(id, "Renamed"));
			await outcome(
				administers,
				member.setMember(id, "idp.example/cy", "viewer"),
			);
		},
	);

	it("applies a removal or a lower role to the next call", async () => {
		const { owner, member, id } = await staffed("operator");
		await owner.setMember(id, BO, "viewer");
		await expect(member.createWorkspace(id, "Second")).rejects.toMatchObject({
			code: "forbidden",
		});
		await owner.removeMember(id, BO);
		await expect(member.get(id)).rejects.toMatchObject({ code: "not-found" });
	});

	it("keeps the last owner, also when two owners leave at once", async () => {
		const { owner, member, id } = await staffed("owner");
		const outcomes = await Promise.allSettled([
			owner.removeMember(id, BO),
			member.removeMember(id, ADA),
		]);
		expect(outcomes.map(({ status }) => status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		const [left] = [...(await owner.list()), ...(await member.list())];
		const last = left?.members[0]?.principal === ADA ? owner : member;
		const self = left?.members[0]?.principal ?? "";
		await expect(last.removeMember(id, self)).rejects.toMatchObject({
			code: "last-owner",
		});
		await expect(last.setMember(id, self, "viewer")).rejects.toMatchObject({
			code: "last-owner",
		});
	});

	it("refuses a project that is placed elsewhere or not the person's", async () => {
		const { as, owner, id, workspace } = await staffed("viewer");
		await owner.assignProject(id, workspace, "shop");
		const bo = as(BO);
		const other = await bo.create("Other");
		const second =
			(await bo.createWorkspace(other.id, "Main")).workspaces[0]?.id ?? "";
		for (const project of ["shop", "not-yours"])
			await expect(
				bo.assignProject(other.id, second, project),
			).rejects.toMatchObject({ code: "project-unavailable" });
	});

	it("refuses a repeated or malformed name without writing", async () => {
		const { store, owner, id } = await staffed("viewer");
		const count = async () => {
			let events = 0;
			for await (const _ of store.read(organizationStream("acme"))) events += 1;
			return events;
		};
		const before = await count();
		await expect(owner.create("ACME")).rejects.toMatchObject({
			code: "name-taken",
		});
		await expect(owner.createWorkspace(id, "production")).rejects.toMatchObject(
			{ code: "name-taken" },
		);
		for (const name of ["", " padded", "a\nb", "x".repeat(81), "a\u202eb"])
			await expect(owner.create(name)).rejects.toBeInstanceOf(
				CueConstraintError,
			);
		await owner.rename(id, "Acme");
		expect(await count()).toBe(before);
	});

	it("saves every one of twenty changes made at once", async () => {
		const { owner, id } = await staffed("viewer");
		await Promise.all(
			Array.from({ length: 20 }, (_, index) =>
				owner.setMember(id, `idp.example/${index}`, "viewer"),
			),
		);
		expect((await owner.get(id)).members).toHaveLength(22);
	});

	it("stops at an event it cannot apply", async () => {
		const { store, owner } = await staffed("viewer");
		await store.append(
			organizationStream("acme"),
			[{ type: "organization.Renamed", data: { organization: "id-1" } }],
			{ expectedSeq: 3, tenant: "acme", actor: { kind: "user", id: ADA } },
		);
		await expect(owner.list()).rejects.toMatchObject({
			code: "journal-invalid",
		});
	});

	it("erases a member from the memberships somebody else recorded", async () => {
		const lifecycle = createTenantLifecycle({
			journal: memoryJournal().journal,
			keys: memoryKeys().keys,
			wrapper: createTenantKeyWrapper(new Uint8Array(32).fill(7)),
			operator: { tenant: "operator", actor: { kind: "system", id: "yard" } },
			clock: { now: () => "2026-12-02T00:00:00.000Z" },
			personalData: organizationPersonalData,
		});
		const { store, as } = harness(lifecycle.store);
		const { id } = await as(ADA).create("Acme");
		await as(ADA).setMember(id, BO, "owner");
		const { workspaces } = await as(BO).createWorkspace(id, "Main");
		const orphan = await as(BO).create("Orphan");
		const orphaned = await as(BO).createWorkspace(orphan.id, "Main");
		await as(BO).assignProject(
			orphan.id,
			orphaned.workspaces[0]?.id ?? "",
			"shop",
		);
		await store.append(
			"deployment:acme",
			[subjectErasureRequested({ subject: BO })],
			{ expectedSeq: 0, tenant: "acme", actor: { kind: "user", id: ADA } },
		);
		expect((await lifecycle.processErasures()).failures).toEqual([]);
		expect((await as(ADA).get(id)).members).toEqual([
			{ principal: ADA, role: "owner" },
			{ principal: expect.stringMatching(/^subject:/u), role: "owner" },
		]);
		await expect(as(ADA).removeMember(id, ADA)).rejects.toMatchObject({
			code: "last-owner",
		});
		await as(ADA).assignProject(id, workspaces[0]?.id ?? "", "shop");
		for (const attempt of [
			as(ADA).setMember(id, BO, "viewer"),
			as(BO).create("Again"),
		])
			await expect(attempt).rejects.toMatchObject({ code: "person-erased" });
		expect(await as(BO).list()).toEqual([]);
	});
});
