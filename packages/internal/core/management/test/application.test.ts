import { expect, it } from "vitest";
import {
	type ApplicationObservation,
	applicationStatus,
} from "../src/operations.js";

const now = 1_800_000_000_000;
const healthy: ApplicationObservation = {
	scope: {
		tenant: "studio",
		project: "assistant",
		environment: "prod",
		resource: "server",
	},
	name: "Assistant",
	revision: "r1",
	evidenceRef: "probe-1",
	observedAtMs: now - 1000,
	install: "complete",
	reachability: "reachable",
	ownerAccess: "confirmed",
	model: "owner-confirmed",
	tls: "valid",
	lastHealthyAtMs: now - 1000,
	address: "https://assistant.example.org",
	services: [
		{ name: "server", state: "healthy", dependsOn: ["browser"] },
		{
			name: "browser",
			state: "healthy",
			dependsOn: [],
			recovery: "Chat still works. Plan a retry to restore web tasks.",
		},
	],
	logs: [],
	guides: [],
	disk: { usedMiB: 10, totalMiB: 100 },
};
const status = (change: Partial<ApplicationObservation>, at = now) =>
	applicationStatus({ ...healthy, ...change }, at);

it.each([
	["starting", { install: "starting", reachability: "unreachable" }],
	[
		"starting",
		{
			install: "starting",
			reachability: "unexpected-response",
			services: [{ name: "server", state: "unhealthy", dependsOn: [] }],
		},
	],
	["ready-for-sign-in", { ownerAccess: "unknown", model: "unknown" }],
	["model-needed", { model: "needed" }],
	["running", {}],
	["running", { ownerAccess: "not-applicable", model: "not-applicable" }],
	["degraded", { reachability: "unexpected-response" }],
	["stopped", { install: "stopped", reachability: "unreachable" }],
	["unknown", { reachability: "unreachable" }],
	["unknown", { reachability: "unknown" }],
	["unknown", { install: "unknown" }],
	["unknown", { tls: "unknown" }],
	["unknown", { tls: "loopback-only" }],
	[
		"unknown",
		{ services: [{ name: "server", state: "unknown", dependsOn: [] }] },
	],
] as const)("reports %s from its evidence", (state, change) => {
	expect(status(change)).toMatchObject({ state, stale: false });
});

it("keeps a missing model result unknown and asks the owner to confirm it", () => {
	const result = status({ model: "unknown" });
	expect(result).toMatchObject({ state: "running", model: "unknown" });
	expect(result.next).toContain("confirm that its model replies");
});

it.each([
	[{ disk: { usedMiB: 95, totalMiB: 100 } }, "disk-full", /Free space/u],
	[{ tls: "failed" }, "tls-failed", /Do not sign in.*certificate renewal/u],
	[
		{
			services: healthy.services.map((service) =>
				service.name === "browser"
					? { ...service, state: "unhealthy" as const }
					: service,
			),
		},
		"service-unhealthy",
		/Chat still works.*web tasks/u,
	],
	[
		{
			install: "unknown",
			services: [{ name: "db", state: "stopped" as const, dependsOn: [] }],
		},
		"service-unhealthy",
		/Check the db service/u,
	],
	[{ install: "failed" }, "install-failed", /Check progress/u],
] as const)("maps fault %# to one owner action", (change, reason, action) => {
	const result = status(change);
	expect(result.state).toBe("degraded");
	expect(result.next).toMatch(action);
	expect(result.faults).toMatchObject([{ reason }]);
	const id = result.faults[0]?.correlationId ?? "";
	expect(id).toMatch(/^[a-f0-9]{24}$/u);
	expect(status(change).faults[0]?.correlationId).toBe(id);
	expect(
		status({ ...change, scope: { ...healthy.scope, tenant: "other" } })
			.faults[0]?.correlationId,
	).not.toBe(id);
});

it("checks the last change before blaming a service after a failed install", () => {
	const result = status({
		install: "failed",
		services: [{ name: "server", state: "unhealthy", dependsOn: [] }],
	});
	expect(result.next).toMatch(/Check progress/u);
	expect(result.faults.map((fault) => fault.reason)).toEqual([
		"install-failed",
		"service-unhealthy",
	]);
});

it("withholds the address when opening it is unsafe or pointless", () => {
	expect(status({}).open).toBe(healthy.address);
	expect(status({ tls: "failed" }).open).toBeNull();
	expect(status({ tls: "unknown" }).open).toBeNull();
	expect(status({ install: "stopped" }).open).toBeNull();
	expect(status({ reachability: "unknown" }).open).toBeNull();
});

it.each([
	["old", now - 300_000],
	["future", now + 1],
])("never lets an %s observation pass readiness", (_, observedAtMs) => {
	const result = status({ observedAtMs, cpuPercent: 4 });
	expect(result).toMatchObject({
		state: "unknown",
		stale: true,
		observedAtMs,
		open: null,
		install: "unknown",
		tls: "unknown",
		faults: [],
		lastHealthyAtMs: healthy.lastHealthyAtMs,
	});
	expect(result.services.map((service) => service.state)).toEqual([
		"unknown",
		"unknown",
	]);
	expect(result).not.toHaveProperty("disk");
	expect(result).not.toHaveProperty("cpuPercent");
});

it("refuses message text, credentials in an address and unknown fields", () => {
	for (const change of [
		{ address: "https://owner:pass@assistant.example.org" },
		{ address: "https://assistant.example.org/?token=abc" },
		{ address: "http://assistant.example.org" },
		{
			logs: [
				{
					atMs: now,
					service: "server",
					level: "error",
					code: "failed",
					message: "private text",
				},
			],
		},
		{ conversation: "private text" },
	])
		expect(() => applicationStatus({ ...healthy, ...change }, now)).toThrow();
});

it("accepts every identifier the deployment observation accepts", () => {
	const revision = `web@sha256:${"a".repeat(64)}`;
	const scope = {
		...healthy.scope,
		tenant: "owner@example.com",
		resource: "r".repeat(128),
	};
	expect(status({ revision, scope })).toMatchObject({
		revision,
		scope,
		state: "running",
	});
	expect(() => status({ revision: "r".repeat(129) })).toThrow();
});
