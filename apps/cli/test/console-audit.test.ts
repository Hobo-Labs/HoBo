import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOUD_EVENTS, samePrincipal } from "@hobo/control-plane";
import { parseAuditQuery } from "@hobo/control-plane/audit";
import { openOrganizations } from "@hobo/control-plane/organizations";
import { createEventEnvelope, type JsonObject } from "@hobo/core";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { expect, it, onTestFinished } from "vitest";
import { openConsoleAudit } from "../src/console-audit.js";

const HOST = "login.example.com";
const ISSUER = `https://${HOST}`;
const ADA = `${HOST}/ada`;
const day = (date: number) => `2026-12-${String(date).padStart(2, "0")}`;

type Fact = Readonly<{
	on: number;
	by: string;
	type?: string;
	data?: JsonObject;
}>;

const identity = { issuer: ISSUER, tenant: "acme" };
const holds = (
	on: number,
	by: string,
	data: JsonObject = { identity },
): Fact => ({
	on,
	by,
	type: CLOUD_EVENTS.DeploymentRequested,
	data,
});
const accepts = (on: number, by: string): Fact => ({
	on,
	by,
	type: CLOUD_EVENTS.DeploymentClaimed,
	data: {
		identity,
		accepted: true,
		newOwner: { kind: "user", id: `user:${by}` },
	},
});
const does = (on: number, by: string, resourceId: string): Fact => ({
	on,
	by,
	data: { resourceId },
});

async function world() {
	const directory = mkdtempSync(join(tmpdir(), "hobo-console-audit-"));
	let today = day(10);
	const journal = createRuntimeLocalEventStore({
		dataDir: directory,
		clock: { now: () => `${today}T00:00:00.000Z` },
	});
	onTestFinished(() => {
		journal.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const member = { tenant: "acme", principal: ADA };
	let issued = 0;
	const organizations = openOrganizations({
		store: journal,
		member,
		newId: () => `id-${++issued}`,
		mayAssignProject: async () => true,
	});
	const { id } = await organizations.create("Acme");
	const { workspaces } = await organizations.createWorkspace(id, "Main");
	await organizations.assignProject(id, workspaces[0]?.id ?? "", "shop");
	return {
		id,
		organizations,
		setDay(date: number) {
			today = day(date);
		},
		async resources(facts: readonly Fact[], evidence: readonly Fact[] = []) {
			const streams = new Map([
				["deployment:shop", facts],
				["recovery-evidence:shop", evidence],
			]);
			const { trail } = openConsoleAudit({
				member,
				organizations,
				journal,
				deployments: {
					async *read(streamId) {
						for (const [index, { on, by, type, data }] of (
							streams.get(streamId) ?? []
						).entries())
							yield createEventEnvelope({
								id: `${streamId}-${index}`,
								streamId,
								seq: index + 1,
								ts: `${day(on)}T12:00:00.000Z`,
								actor: { kind: "user", id: `user:${by}` },
								tenant: "acme",
								type: type ?? CLOUD_EVENTS.ResourceProvisioned,
								data: { ...data },
							});
					},
				},
				holds: ({ holder, holderIdentity }, { principal }) =>
					holderIdentity?.issuer === ISSUER &&
					samePrincipal(holder, {
						kind: "user",
						id: principal.slice(HOST.length + 1),
					}),
			});
			const { events } = await trail.search(id, parseAuditQuery({}));
			return {
				text: JSON.stringify(events),
				names: events
					.filter(({ resource }) => resource.kind === "resource")
					.map(({ resource }) => resource.id)
					.reverse(),
			};
		},
	};
}

it("shows only what happened while a member held the deployment", async () => {
	const { resources } = await world();
	const { names, text } = await resources(
		[
			holds(1, "bo"),
			does(2, "bo", "before"),
			accepts(3, "ada"),
			does(4, "ada", "during"),
			accepts(5, "bo"),
			does(6, "bo", "after"),
		],
		[
			does(2, "bo", "evidence-before"),
			does(4, "ada", "evidence-during"),
			does(5, "bo", "evidence-at-handover"),
			does(6, "bo", "evidence-after"),
		],
	);
	expect(names).toEqual(["during", "evidence-during"]);
	expect(text).not.toContain("user:bo");
});

it("keeps what a holder did before their sign-in was recorded", async () => {
	const { resources } = await world();
	const { names } = await resources([
		does(1, "ada", "first"),
		holds(2, "ada", {}),
		does(3, "ada", "second"),
		holds(4, "ada"),
		does(5, "ada", "third"),
	]);
	expect(names).toEqual(["first", "second", "third"]);
});

it("gives a claim no credit for an unidentified holder of the same name", async () => {
	const { resources } = await world();
	const { names } = await resources([
		holds(1, "ada", {}),
		does(2, "ada", "someone"),
		accepts(3, "ada"),
		does(4, "ada", "mine"),
	]);
	expect(names).toEqual(["mine"]);
});

it("keeps the record of a person who left, up to the day they left", async () => {
	const { id, organizations, resources, setDay } = await world();
	await organizations.setMember(id, `${HOST}/bo`, "operator");
	setDay(20);
	await organizations.removeMember(id, `${HOST}/bo`);
	const { names } = await resources([
		holds(1, "bo"),
		does(15, "bo", "as-member"),
		does(21, "bo", "after-leaving"),
	]);
	expect(names).toEqual(["as-member"]);
});

it("honours an erasure requested while no member held the deployment", async () => {
	const { resources } = await world();
	const { text } = await resources([
		{
			on: 1,
			by: "operator",
			type: CLOUD_EVENTS.SubjectErasureRequested,
			data: { subject: "user:cy" },
		},
		holds(2, "bo"),
		accepts(3, "ada"),
		does(4, "cy", "orders"),
	]);
	expect(text).toContain("orders");
	expect(text).toContain("[erased]");
	expect(text).not.toContain("user:cy");
});
