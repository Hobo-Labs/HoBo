import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	CONNECTION_EVENTS,
	type ConnectionEvent,
	ConnectionService,
	createConnectionHealthChangedEvent,
	createInMemoryVault,
} from "../src/index.js";

const actor = { kind: "user" as const, id: "user:alice" };

const fixture = () => ({
	tenant: "tenant-a",
	vault: createInMemoryVault({
		reference: "vaultref://fixture",
		rootSecret: "fixture-only",
	}),
	now: () => "2026-07-27T12:00:00.000Z",
});

const commands = ["authorize", "rotate", "needs-reauth", "revoke"] as const;
const healthStatuses = [
	"pending",
	"active",
	"needs-reauth",
	"revoked",
	"expired",
] as const;

function lifecycle(history: readonly (typeof commands)[number][]) {
	const service = new ConnectionService(fixture());
	service.create({
		provider: "task-service",
		alias: "work",
		subject: actor,
		createdBy: actor,
		scopes: ["tasks:read"],
		stationId: "station:test",
	});
	for (const command of history) {
		try {
			if (command === "authorize")
				service.authorize({ idOrAlias: "work", actor });
			else if (command === "rotate")
				service.rotate({ idOrAlias: "work", actor });
			else if (command === "needs-reauth")
				service.markNeedsReauth({ idOrAlias: "work", reason: "expired" });
			else service.revoke({ idOrAlias: "work", actor, reason: "compromised" });
		} catch (error) {
			expect(service.get("work")?.status).toBe("revoked");
			expect(String(error)).toMatch(/revoked/);
		}
	}
	return service;
}
const actions = [
	"authorize",
	"rotate",
	"needs-reauth",
	"revoke",
	"replay-created",
	"replay-authorized",
	"replay-health",
	"replay-needs-reauth",
	"replay-rotated",
] as const;

describe("connection revocation histories", () => {
	it("never revives a revoked connection through commands or late facts", () => {
		fc.assert(
			fc.property(
				fc.array(fc.constantFrom(...actions), { minLength: 1, maxLength: 30 }),
				(history) => {
					const options = {
						tenant: "tenant-a",
						vault: createInMemoryVault({
							reference: "vaultref://fixture",
							rootSecret: "fixture-only",
						}),
						now: () => "2026-07-27T12:00:00.000Z",
					};
					let service = new ConnectionService(options);
					service.create({
						provider: "task-service",
						alias: "work",
						subject: actor,
						createdBy: actor,
						scopes: ["tasks:read"],
						stationId: "station:test",
					});
					service.authorize({ idOrAlias: "work", actor });
					service.rotate({ idOrAlias: "work", actor });
					service.markNeedsReauth({ idOrAlias: "work", reason: "expired" });
					service.authorize({ idOrAlias: "work", actor });
					const fact = (type: ConnectionEvent["type"]) => {
						const found = service.events.find((event) => event.type === type);
						if (!found) throw new Error(`missing fixture fact ${type}`);
						return found;
					};
					const oldFacts = {
						"replay-created": fact(CONNECTION_EVENTS.Created),
						"replay-authorized": fact(CONNECTION_EVENTS.Authorized),
						"replay-health": createConnectionHealthChangedEvent({
							connectionId: service.get("work")?.id ?? "",
							tenant: "tenant-a",
							status: "expired",
						}),
						"replay-needs-reauth": fact(CONNECTION_EVENTS.NeedsReauth),
						"replay-rotated": fact(CONNECTION_EVENTS.Rotated),
					};
					service.revoke({ idOrAlias: "work", actor, reason: "compromised" });
					for (const action of history) {
						const previousLength = service.events.length;
						if (action === "authorize") {
							expect(() =>
								service.authorize({ idOrAlias: "work", actor }),
							).toThrow(/revoked/);
							expect(service.events).toHaveLength(previousLength);
						} else if (action === "rotate") {
							expect(() =>
								service.rotate({ idOrAlias: "work", actor }),
							).toThrow(/revoked/);
							expect(service.events).toHaveLength(previousLength);
						} else if (action === "needs-reauth") {
							expect(() =>
								service.markNeedsReauth({ idOrAlias: "work", reason: "late" }),
							).toThrow(/revoked/);
							expect(service.events).toHaveLength(previousLength);
						} else if (action === "revoke") {
							service.revoke({ idOrAlias: "work", actor, reason: "again" });
						} else {
							const late = {
								...oldFacts[action],
								seq: (service.events.at(-1)?.seq ?? 0) + 1,
							};
							service = ConnectionService.fromEvents(
								[...service.events, late],
								options,
							);
						}
						expect(service.get("work")?.status).toBe("revoked");
						expect(
							service.resolveForToken({
								idOrAlias: "work",
								provider: "task-service",
								subject: actor,
								scopes: ["tasks:read"],
							}),
						).toMatchObject({ status: "denied", code: "connection-revoked" });
					}
				},
			),
			{ seed: 614447, numRuns: 200 },
		);
	});

	it("ignores redelivered and stale lines, so no line moves a connection back", () => {
		fc.assert(
			fc.property(
				fc.array(fc.constantFrom(...commands), { maxLength: 12 }),
				fc.array(fc.nat(), { minLength: 1, maxLength: 6 }),
				(history, picks) => {
					const service = lifecycle(history);
					const log = service.events;
					const redelivered = picks.map((pick) => log[pick % log.length]);
					const replayed = ConnectionService.fromEvents(
						[...log, ...redelivered],
						fixture(),
					);
					expect(replayed.get("work")).toEqual(service.get("work"));
				},
			),
			{ seed: 1212, numRuns: 200 },
		);
	});

	it("never lets a health report lift a connection to active, pending or revoked", () => {
		fc.assert(
			fc.property(
				fc.array(fc.constantFrom(...commands), { maxLength: 12 }),
				fc.constantFrom(...healthStatuses),
				(history, status) => {
					const service = lifecycle(history);
					const before = service.get("work");
					const late = {
						...createConnectionHealthChangedEvent({
							connectionId: before?.id ?? "",
							tenant: "tenant-a",
							status: "expired",
							seq: (service.events.at(-1)?.seq ?? 0) + 1,
						}),
					};
					const report = { ...late, data: { ...late.data, status } };
					const after = ConnectionService.fromEvents(
						[...service.events, report],
						fixture(),
					).get("work");
					if (
						before?.status === "revoked" ||
						(status !== "needs-reauth" && status !== "expired")
					)
						expect(after).toEqual(before);
					else expect(after?.status).toBe(status);
				},
			),
			{ seed: 1212, numRuns: 200 },
		);
	});
});
