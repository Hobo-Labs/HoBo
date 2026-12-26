import { createEventEnvelope, type PrincipalRef } from "@hobo/core";
import { CueConstraintError } from "@hobo/core/cue";
import { describe, expect, it } from "vitest";
import {
	type AuditQuery,
	openAuditTrail,
	parseAuditQuery,
} from "../src/audit/index.js";
import { openCapabilityReviews } from "../src/capability-review/index.js";
import { openOrganizations, type Role } from "../src/organizations/index.js";
import { credentialAuditProjection } from "../src/projections/credential-audit.js";
import { memoryJournal } from "./support/memory-tenancy.js";

const ADA = "idp.example/ada";
const BO = "idp.example/bo";
const CY = "idp.example/cy";
const DEPLOYER: PrincipalRef = {
	kind: "agent",
	id: "deployer",
	delegatedBy: { kind: "user", id: "ada" },
};

type Fact = Readonly<{
	type: string;
	data?: object;
	ts?: string;
	actor?: PrincipalRef;
	tenant?: string;
}>;

function harness() {
	const { journal: held } = memoryJournal();
	let now: string | undefined;
	const moments = new Map<string, string>();
	const journal: typeof held = {
		...held,
		async append(...request) {
			const result = await held.append(...request);
			for (const { id } of result.appended)
				if (now !== undefined) moments.set(id, now);
			return result;
		},
		async *read(...request) {
			for await (const event of held.read(...request))
				yield { ...event, ts: moments.get(event.id) ?? event.ts };
		},
	};
	const streams = new Map<string, Fact[]>();
	const deployments = {
		async *read(streamId: string) {
			for (const [index, fact] of (streams.get(streamId) ?? []).entries())
				yield createEventEnvelope({
					id: `${streamId}-${index + 1}`,
					ts: "2026-12-02T10:00:00.000Z",
					actor: DEPLOYER,
					tenant: "acme",
					data: {},
					...fact,
					streamId,
					seq: index + 1,
				});
		},
	};
	let issued = 0;
	const as = (principal: string, tenant = "acme") => {
		const organizations = openOrganizations({
			store: journal,
			member: { tenant, principal },
			newId: () => `id-${++issued}`,
			mayAssignProject: async () => true,
		});
		const trail = openAuditTrail({
			tenant,
			organizations,
			journal,
			deployments,
		});
		return {
			organizations,
			reviews: openCapabilityReviews({
				store: journal,
				member: { tenant, principal },
				organizations,
				builtIn: [],
			}),
			search: (organization: string, query: AuditQuery = {}) =>
				trail.search(organization, parseAuditQuery(query)),
		};
	};
	const recordOn =
		(family: string) =>
		(project: string, ...facts: Fact[]) =>
			streams.set(`${family}:${project}`, [
				...(streams.get(`${family}:${project}`) ?? []),
				...facts,
			]);
	return {
		as,
		setClock: (ts: string) => {
			now = ts;
		},
		record: recordOn("deployment"),
		recordEvidence: recordOn("recovery-evidence"),
	};
}

async function owned(project = "shop") {
	const world = harness();
	const ada = world.as(ADA);
	const { id } = await ada.organizations.create("Acme");
	const { workspaces } = await ada.organizations.createWorkspace(id, "Main");
	const workspace = workspaces[0]?.id ?? "";
	await ada.organizations.assignProject(id, workspace, project);
	return { ...world, ada, id, workspace };
}

const grant = {
	type: "token.Granted",
	data: {
		grantId: "g1",
		scope: { port: "db", resource: "orders", action: "write" },
	},
};

describe("the audit trail of an organization", () => {
	it("finds an event by who, which resource and when", async () => {
		const { ada, id, record } = await owned();
		await ada.organizations.setMember(id, BO, "viewer");
		record(
			"shop",
			{ type: "deployment.Requested", ts: "2026-12-03T08:00:00Z" },
			{
				type: "resource.Provisioned",
				data: { resourceId: "Cache" },
				ts: "2026-12-03T10:30:59+01:00",
				actor: { kind: "service", id: "yard" },
			},
			{ ...grant, ts: "2026-12-03T11:00:00Z" },
			{
				type: "token.Used",
				data: { grantId: "g1" },
				ts: "2026-12-03T12:00:00Z",
			},
		);
		const actions = async (query: AuditQuery) =>
			(await ada.search(id, query)).events.map(({ action }) => action);

		expect((await ada.search(id, { actor: "YARD" })).events).toEqual([
			{
				id: "deployment:shop-2",
				at: "2026-12-03T09:30:59.000Z",
				action: "resource.Provisioned",
				actor: { kind: "service", id: "yard" },
				resource: { kind: "resource", id: "Cache" },
				project: "shop",
			},
		]);
		expect((await ada.search(id, { resource: BO })).events).toMatchObject([
			{
				action: "organization.MemberSet",
				actor: { kind: "user", id: ADA },
				resource: { kind: "member", id: BO },
				role: "viewer",
			},
		]);
		expect(await actions({ resource: "orders" })).toEqual([
			"token.Used",
			"token.Granted",
		]);
		expect(await actions({ credentials: true })).toEqual([
			"token.Used",
			"token.Granted",
		]);
		expect(await actions({ actor: "ada", resource: "shop" })).toEqual([
			"token.Used",
			"token.Granted",
			"deployment.Requested",
			"organization.ProjectAssigned",
		]);
		expect(
			await actions({ from: "2026-12-03T09:30", until: "2026-12-03T11:00" }),
		).toEqual(["token.Granted", "resource.Provisioned"]);
		expect(await actions({ actor: "yard", until: "2026-12-03T09:29" })).toEqual(
			[],
		);
	});

	it("holds who requested, approved and refused a capability", async () => {
		const { as, ada, id } = await owned();
		await ada.organizations.setMember(id, BO, "operator");
		const other = await ada.organizations.create("Other");
		const provider = {
			id: "acme-cloud",
			regions: ["eu-west"],
			capabilities: [
				{
					port: "kv",
					satisfies: {
						negotiate: () => ({ kind: "full" as const }),
						acceptsFeatureReplay: () => true,
					},
					estimateCost: () => ({ sku: "kv", unit: "month" }),
				},
			],
			capabilityManifest: () => ({
				providerId: "acme-cloud",
				capabilities: { capabilities: [{ port: "kv", features: ["ttl"] }] },
				cost: { currency: "EUR" },
				published: { "/.well-known/capability-manifest/index.json": "{}" },
			}),
		};
		const { latest } = await as(BO).reviews.request(id, provider);
		const decision = {
			providerId: provider.id,
			version: latest.version,
			reason: "Checked the terms",
		};
		await ada.reviews.approve(id, decision);
		await ada.reviews.reject(id, decision);

		const resource = { kind: "resource", id: "acme-cloud" };
		const { events } = await ada.search(id, { resource: "acme-cloud" });
		expect(
			events.map(({ action, actor, resource }) => ({
				action,
				actor: actor.id,
				resource,
			})),
		).toEqual([
			{ action: "provider.Rejected", actor: ADA, resource },
			{ action: "provider.Approved", actor: ADA, resource },
			{ action: "provider.Registered", actor: BO, resource },
		]);
		expect((await ada.search(other.id, { action: "provider" })).events).toEqual(
			[],
		);
	});

	it("is closed to everyone but an owner", async () => {
		const { as, ada, id } = await owned();
		for (const role of ["operator", "viewer"] satisfies Role[]) {
			await ada.organizations.setMember(id, BO, role);
			await expect(as(BO).search(id)).rejects.toMatchObject({
				code: "forbidden",
			});
		}
		for (const outsider of [as(CY), as(ADA, "globex")])
			await expect(outsider.search(id)).rejects.toMatchObject({
				code: "not-found",
			});
		await ada.organizations.setMember(id, CY, "owner");
		await ada.organizations.removeMember(id, ADA);
		await expect(ada.search(id)).rejects.toMatchObject({ code: "not-found" });
	});

	it("holds only that organization's events of that tenant", async () => {
		const { as, ada, id, record } = await owned();
		const bo = as(BO);
		const other = await bo.organizations.create("Other");
		await bo.organizations.createWorkspace(other.id, "Main");
		record("shop", { type: "deployment.Requested" });
		record("shop", { type: "deployment.Deployed", tenant: "globex" });
		record("blog", { type: "deployment.Requested" });

		const { events } = await ada.search(id);
		expect(events.map(({ action }) => action)).toEqual([
			"deployment.Requested",
			"organization.ProjectAssigned",
			"organization.WorkspaceCreated",
			"organization.Created",
		]);
		expect((await bo.search(other.id)).events).toHaveLength(2);
	});

	it("keeps what a project did while it was assigned", async () => {
		const { ada, id, workspace, record } = await owned();
		const during = "2026-12-01T00:00:00.000Z";
		await ada.organizations.unassignProject(id, workspace, "shop");
		record(
			"shop",
			{ type: "deployment.Requested", ts: "2020-01-01T00:00:00Z" },
			{ type: "deployment.Deployed", ts: during },
			{ type: "deployment.RolledBack", ts: "2999-01-01T00:00:00Z" },
		);
		const actions = async () =>
			(await ada.search(id, { action: "deployment" })).events.map(
				({ action }) => action,
			);
		expect(await actions()).toEqual(["deployment.Deployed"]);

		await ada.organizations.assignProject(id, workspace, "shop");
		expect(await actions()).toEqual([
			"deployment.RolledBack",
			"deployment.Deployed",
			"deployment.Requested",
		]);
	});

	it("keeps what another organization did with a project from the next", async () => {
		const { as, setClock, ada, id, workspace, record } = await owned();
		const bo = as(BO);
		const next = await bo.organizations.create("Next");
		const { workspaces } = await bo.organizations.createWorkspace(
			next.id,
			"Main",
		);
		const at = (ts: string, type: string): Fact => ({ type, ts });
		record(
			"shop",
			{ ...grant, ts: "2020-01-01T00:00:00Z" },
			at("2026-12-01T00:00:00.000Z", "deployment.Held"),
			{
				type: "token.Used",
				data: { grantId: "g1" },
				ts: "2026-12-01T00:00:00.000Z",
			},
			at("2026-12-05T00:00:00Z", "deployment.Deployed"),
		);
		await ada.organizations.unassignProject(id, workspace, "shop");
		expect((await ada.search(id, { resource: "orders" })).events).toMatchObject(
			[{ action: "token.Used" }],
		);

		setClock("2026-12-04T00:00:00.000Z");
		await bo.organizations.assignProject(
			next.id,
			workspaces[0]?.id ?? "",
			"shop",
		);
		const actions = async (trail: typeof ada, of: string) =>
			(
				await trail.search(of, { resource: "shop", action: "deployment" })
			).events.map(({ action }) => action);
		expect(await actions(bo, next.id)).toEqual(["deployment.Deployed"]);
		expect(await actions(ada, id)).toEqual(["deployment.Held"]);
	});

	it("names what each kind of event touched", async () => {
		const { ada, id, record, recordEvidence } = await owned();
		const touched: [Fact, object][] = [
			[
				{
					type: "deployment.Claimed",
					data: { deploymentId: "shop", newOwner: { kind: "user", id: BO } },
				},
				{ kind: "member", id: BO },
			],
			[
				{ type: "config.Resolved", data: { name: "DB_URL" } },
				{ kind: "resource", id: "DB_URL" },
			],
			[
				{
					type: "secret.Accessed",
					data: { valueRef: "secref://DB/v1", grantId: "g1" },
				},
				{ kind: "resource", id: "secref://DB/v1" },
			],
			[
				{ type: "connection.Created", data: { connectionId: "c1" } },
				{ kind: "resource", id: "c1" },
			],
			[
				{ type: "identity.Issued", data: { identityId: "i1" } },
				{ kind: "resource", id: "i1" },
			],
			[
				{ type: "session.Started", data: { sessionId: "s1" } },
				{ kind: "resource", id: "s1" },
			],
			[
				{ type: "exec.Diff", data: { execId: "x1" } },
				{ kind: "resource", id: "x1" },
			],
			[{ type: "deployment.Held" }, { kind: "project", id: "shop" }],
		];
		record("shop", grant, ...touched.map(([fact]) => fact));
		recordEvidence("shop", {
			type: "deployment.RecoveryEvidenceRecorded",
			data: { deploymentId: "shop", evidence: { resourceId: "ledger" } },
		});
		for (const [{ type }, resource] of touched)
			expect((await ada.search(id, { action: type })).events).toMatchObject([
				{ resource },
			]);
		expect((await ada.search(id, { resource: "ledger" })).events).toMatchObject(
			[{ action: "deployment.RecoveryEvidenceRecorded", project: "shop" }],
		);
	});

	it("shows names that only resemble a credential", async () => {
		const { ada, id, record } = await owned("auth:prod");
		const member = "did:web:auth:alice";
		await ada.organizations.setMember(id, member, "viewer");
		record("auth:prod", {
			type: "deployment.Requested",
			actor: { kind: "user", id: member },
		});
		expect((await ada.search(id, { actor: member })).events).toMatchObject([
			{
				actor: { id: member },
				project: "auth:prod",
				resource: { id: "auth:prod" },
			},
		]);
		expect((await ada.search(id, { resource: member })).events).toHaveLength(1);
	});

	it("shows the invited role and no invitation code", async () => {
		const { as, ada, id } = await owned();
		const { code, invitation } = await ada.organizations.invite(id, "viewer");
		await as(BO).organizations.acceptInvitation(code);
		const { events } = await ada.search(id, { action: "invit" });
		expect(events).toMatchObject([
			{
				action: "organization.InvitationAccepted",
				resource: { kind: "member", id: BO },
			},
			{
				action: "organization.MemberInvited",
				actor: { kind: "user", id: ADA },
				role: "viewer",
			},
		]);
		const text = JSON.stringify(events);
		expect(text).not.toContain(code);
		expect(text).not.toContain(invitation.codeDigest);
	});

	it("leaves out a person who asked to be erased", async () => {
		const { ada, id, record } = await owned();
		await ada.organizations.setMember(id, BO, "viewer");
		record(
			"shop",
			{ type: "deployment.Requested", actor: { kind: "user", id: BO } },
			{ type: "deployment.Held" },
			{
				type: "resource.Provisioned",
				data: { resourceId: "ada" },
				actor: { kind: "service", id: "ada" },
			},
			{
				type: "deployment.Claimed",
				data: { newOwner: { kind: "user", id: BO } },
			},
			...[BO, "ada"].map((subject) => ({
				type: "subject.ErasureRequested",
				data: { subject },
			})),
			{
				type: "subject.ErasureRequested",
				data: { subject: ADA },
				tenant: "globex",
			},
		);
		const text = JSON.stringify(await ada.search(id));
		expect(text).not.toContain(BO);
		expect((await ada.search(id, { action: "Held" })).events).toMatchObject([
			{ onBehalfOf: { id: "[erased]" } },
		]);
		expect(
			(await ada.search(id, { action: "Provisioned" })).events,
		).toMatchObject([{ actor: { id: "ada" }, resource: { id: "ada" } }]);
		expect(text).toContain(ADA);
		for (const query of [{ actor: BO }, { resource: BO }])
			expect((await ada.search(id, query)).events).toEqual([]);
		expect(
			(await ada.search(id, { resource: "[erased]" })).events,
		).toHaveLength(2);
	});

	it("pages through every event once while new ones arrive", async () => {
		const { ada, id, record } = await owned("shop-eu");
		const project = "shop-eu";
		for (let index = 0; index < 1_200; index += 1)
			record(project, {
				type: "resource.Provisioned",
				data: { resourceId: `r${index}` },
				ts: new Date(
					Date.UTC(2026, 11, 3) + Math.floor(index / 7) * 1_000,
				).toISOString(),
			});
		const seen: string[] = [];
		let before: string | undefined;
		do {
			const page = await ada.search(id, {
				action: "resource.",
				...(before !== undefined && { before }),
			});
			expect(page.events.length).toBeLessThanOrEqual(50);
			seen.push(...page.events.map(({ resource }) => resource.id));
			record(project, {
				type: "resource.Provisioned",
				data: { resourceId: "late" },
				ts: "2026-12-04T00:00:00Z",
			});
			before = page.older;
		} while (before !== undefined);
		expect(seen).toEqual(
			Array.from({ length: 1_200 }, (_, index) => `r${1_199 - index}`),
		);
	});

	it("refuses a search it cannot read", () => {
		for (const query of [
			{ actor: "" },
			{ resource: "x".repeat(201) },
			{ action: "a\nb" },
			{ from: "2026-13-01T00:00" },
			{ before: "yesterday" },
			{ tenant: "globex" },
		])
			expect(() => parseAuditQuery(query)).toThrow(CueConstraintError);
	});
});

describe("secret values", () => {
	const PLAIN = "correct-horse-battery";
	const TOKEN = `ghp_${"a1B2".repeat(9)}`;
	const LOCATION = `postgres://ada:${PLAIN}@db.example/shop`;

	const planted: Fact[] = [
		{
			type: "deployment.Requested",
			data: { deploymentId: "shop", config: { password: PLAIN } },
		},
		{
			type: "resource.Provisioned",
			data: { resourceId: "db", outputs: { url: LOCATION } },
		},
		{ type: "resource.Failed", data: { resourceId: TOKEN, reason: PLAIN } },
		{
			type: "token.Granted",
			data: {
				grantId: "g1",
				tokenRef: TOKEN,
				secret: PLAIN,
				scope: {
					port: "db",
					resource: LOCATION,
					action: "write",
					password: PLAIN,
				},
			},
		},
		{ type: "token.Used", data: { grantId: "g1", value: PLAIN } },
		{
			type: "token.Revoked",
			data: { grantId: "g1", reason: `password=${PLAIN}` },
		},
		{
			type: "config.Resolved",
			data: { name: `token=${PLAIN}`, value: PLAIN },
		},
		{ type: "secret.Accessed", data: { valueRef: TOKEN, value: PLAIN } },
		...["identityId", "sessionId", "connectionId", "grantId"].map((field) => ({
			type:
				{
					identityId: "identity.Issued",
					sessionId: "session.Started",
					connectionId: "connection.Created",
					grantId: "token.Used",
				}[field] ?? "",
			data: { [field]: TOKEN },
		})),
		{
			type: "token.Granted",
			data: { grantId: "g2", svidSubject: LOCATION, correlationId: TOKEN },
		},
		{
			type: "deployment.Held",
			actor: { kind: "service", id: `Bearer ${TOKEN}` },
		},
	];

	it("never leave the trail, and cannot be searched for", async () => {
		const { ada, id, record } = await owned();
		record("shop", ...planted);
		const page = await ada.search(id);
		expect(page.events).toHaveLength(planted.length + 3);
		const text = JSON.stringify(page);
		for (const secret of [PLAIN, TOKEN]) {
			expect(text).not.toContain(secret);
			for (const query of [
				{ actor: secret },
				{ resource: secret },
				{ action: secret },
			])
				expect((await ada.search(id, query)).events).toEqual([]);
		}
	});

	it("leave separate histories separate in the credential projection", () => {
		const ids = [`${TOKEN}1`, `${TOKEN}2`];
		const rows = credentialAuditProjection.query(
			credentialAuditProjection.fold(
				ids.map((id, index) =>
					createEventEnvelope({
						id: `e${index}`,
						ts: "2026-12-02T10:00:00.000Z",
						actor: DEPLOYER,
						tenant: "acme",
						type: "token.Used",
						data: { grantId: id },
						correlationId: id,
						streamId: "deployment:shop",
						seq: index + 1,
					}),
				),
			),
		);
		expect(rows).toHaveLength(2);
		expect(JSON.stringify(rows)).not.toContain(TOKEN);
	});

	it.each([
		"password:hunter2hunter2",
		"api_key:abcd1234efgh",
		`ghu_${"a1B2".repeat(9)}`,
		`npm_${"a1B2".repeat(9)}`,
		`AKIA${"A1B2".repeat(4)}`,
	])("are redacted when they stand alone: %s", async (secret) => {
		const { ada, id, record } = await owned();
		record(
			"shop",
			{ type: "resource.Failed", data: { resourceId: secret } },
			{ type: "config.Resolved", data: { name: secret } },
			{ type: "deployment.Held", actor: { kind: "service", id: secret } },
		);
		const page = await ada.search(id);
		expect(page.events).toHaveLength(6);
		expect(JSON.stringify(page)).not.toContain(secret);
		expect((await ada.search(id, { resource: secret })).events).toEqual([]);
	});

	it("never leave the credential projection", () => {
		const events = planted.map((fact, index) =>
			createEventEnvelope({
				id: `e${index}`,
				ts: "2026-12-02T10:00:00.000Z",
				actor: DEPLOYER,
				tenant: "acme",
				...fact,
				streamId: "deployment:shop",
				seq: index + 1,
			}),
		);
		const rows = credentialAuditProjection.query(
			credentialAuditProjection.fold(events),
		);
		const text = JSON.stringify([rows, credentialAuditProjection.fold(events)]);
		expect(text).toContain('"action":"write"');
		expect(text).not.toContain(PLAIN);
		expect(text).not.toContain(TOKEN);
	});
});
