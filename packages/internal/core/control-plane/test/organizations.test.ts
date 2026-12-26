import { CueConstraintError } from "@hobo/core/cue";
import { describe, expect, it } from "vitest";
import { subjectErasureRequested } from "../src/events.js";
import {
	hasOtherOwner,
	INVITATION_LIFETIME_MS,
	openOrganizations,
	organizationPermits,
	organizationPersonalData,
	organizationStream,
	pendingInvitations,
	type Role,
} from "../src/organizations/index.js";
import {
	createTenantKeyWrapper,
	createTenantLifecycle,
} from "../src/tenant-lifecycle/index.js";
import { memoryJournal, memoryKeys } from "./support/memory-tenancy.js";

const ADA = "idp.example/ada";
const BO = "idp.example/bo";
const CY = "idp.example/cy";
const NOW = 1_800_000_000_000;

function harness(store = memoryJournal().journal) {
	let issued = 0;
	const clock = { now: NOW };
	return {
		store,
		clock,
		as: (principal: string, tenant = "acme") =>
			openOrganizations({
				store,
				member: { tenant, principal },
				newId: () => `id-${++issued}`,
				mayAssignProject: async (project) => project !== "not-yours",
				now: () => clock.now,
			}),
	};
}

async function staffed(role: Role) {
	const { store, clock, as } = harness();
	const owner = as(ADA);
	const { id } = await owner.create("Acme");
	await owner.setMember(id, BO, role);
	const { workspaces } = await owner.createWorkspace(id, "Production");
	return {
		store,
		clock,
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
				invitations: [],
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
				outsider.invite(id, "viewer"),
				outsider.changeRole(id, ADA, "viewer"),
				outsider.cancelInvitation(id, "id-1"),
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
			await outcome(administers, member.changeRole(id, ADA, "owner"));
			await outcome(administers, member.invite(id, "viewer"));
			await outcome(administers, member.cancelInvitation(id, "id-1"));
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

	it("does not add a removed person back through a role change", async () => {
		const { owner, id } = await staffed("viewer");
		await owner.changeRole(id, BO, "operator");
		await owner.removeMember(id, BO);
		await expect(owner.changeRole(id, BO, "operator")).rejects.toMatchObject({
			code: "not-a-member",
		});
		expect((await owner.get(id)).members).toEqual([
			{ principal: ADA, role: "owner" },
		]);
	});

	it("lets one person of the same tenant use an invitation once", async () => {
		const { store, as, owner, id } = await staffed("viewer");
		const { code, invitation } = await owner.invite(id, "operator");
		await expect(as(BO).acceptInvitation(code)).rejects.toMatchObject({
			code: "already-a-member",
		});
		await expect(as(CY, "globex").acceptInvitation(code)).rejects.toMatchObject(
			{ code: "invitation-unavailable" },
		);
		const people = [CY, "idp.example/di"];
		const outcomes = await Promise.allSettled(
			people.map((person) => as(person).acceptInvitation(code)),
		);
		expect(outcomes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ status: "fulfilled" }),
				expect.objectContaining({
					reason: expect.objectContaining({ code: "invitation-unavailable" }),
				}),
			]),
		);
		const held = await owner.get(id);
		expect(held.members).toHaveLength(3);
		expect(held.members[2]?.role).toBe("operator");
		expect(held.invitations).toEqual([]);

		const events = [];
		for await (const { type, actor, data } of store.read(
			organizationStream("acme"),
		))
			events.push({ type, by: actor.id, data });
		expect(events.slice(-2)).toEqual([
			{
				type: "organization.MemberInvited",
				by: ADA,
				data: { organization: id, invitation },
			},
			{
				type: "organization.InvitationAccepted",
				by: held.members[2]?.principal,
				data: {
					organization: id,
					invitation: invitation.id,
					principal: held.members[2]?.principal,
				},
			},
		]);
		expect(JSON.stringify(events)).not.toContain(code);
	});

	it("refuses an invitation that expired, was cancelled or lost its owner", async () => {
		const { clock, as, owner, member, id } = await staffed("owner");
		const refused = (code: string) =>
			expect(as(CY).acceptInvitation(code)).rejects.toMatchObject({
				code: "invitation-unavailable",
			});
		const cancelled = await owner.invite(id, "viewer");
		await owner.cancelInvitation(id, cancelled.invitation.id);
		await refused(cancelled.code);

		const demoted = await member.invite(id, "viewer");
		await owner.changeRole(id, BO, "operator");
		await refused(demoted.code);
		await owner.changeRole(id, BO, "owner");
		await refused(demoted.code);

		const removed = await member.invite(id, "viewer");
		await owner.removeMember(id, BO);
		await refused(removed.code);
		await expect(as(BO).acceptInvitation(removed.code)).rejects.toMatchObject({
			code: "invitation-unavailable",
		});

		const late = await owner.invite(id, "viewer");
		clock.now += INVITATION_LIFETIME_MS;
		await refused(late.code);
		expect(pendingInvitations(await owner.get(id), clock.now)).toEqual([]);
		clock.now -= 1;
		await as(CY).acceptInvitation(late.code);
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
		const { code } = await as(BO).invite(id, "viewer");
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
		const held = await as(ADA).get(id);
		expect(held.invitations[0]?.inviter).toMatch(/^subject:/u);
		expect(pendingInvitations(held, NOW)).toEqual([]);
		await expect(as(CY).acceptInvitation(code)).rejects.toMatchObject({
			code: "invitation-unavailable",
		});
		expect(hasOtherOwner(held, ADA)).toBe(false);
		await expect(as(ADA).removeMember(id, ADA)).rejects.toMatchObject({
			code: "last-owner",
		});
		await as(ADA).assignProject(id, workspaces[0]?.id ?? "", "shop");
		for (const attempt of [
			as(ADA).setMember(id, BO, "viewer"),
			as(BO).create("Again"),
		])
			await expect(attempt).rejects.toMatchObject({ code: "person-erased" });
		for (const _ of [1, 2]) {
			const used = await as(ADA).invite(id, "operator");
			await expect(as(BO).acceptInvitation(used.code)).rejects.toMatchObject({
				code: "person-erased",
			});
			const after = await as(ADA).get(id);
			expect(after.members).toHaveLength(2);
			expect(pendingInvitations(after, NOW)).toEqual([]);
		}
		expect(await as(BO).list()).toEqual([]);
	});
});
