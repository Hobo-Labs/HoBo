import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ApplicationObservation,
	applicationAlerts,
} from "@hobo/management/operations";
import { createRuntimeLocalEventStore } from "@hobo-labs/platform-sdk/runtimes/local";
import { expect, it, vi } from "vitest";
import { localContainerOperations } from "../src/local-container-operations.js";

const scope = {
	tenant: "local",
	project: "sample",
	environment: "local",
	resource: "sample",
};
const full = { usedMiB: 99, totalMiB: 100 };

it("bounds the stored checks of each alert without starving a later one", async ({
	onTestFinished,
}) => {
	const dataDir = await mkdtemp(join(tmpdir(), "hobo-local-operations-"));
	onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const store = createRuntimeLocalEventStore({ dataDir });
	let seen: Partial<ApplicationObservation> = { disk: full };
	const host = localContainerOperations({
		store,
		scope,
		countedChecks: 3,
		observe: async () => ({
			scope,
			name: "Sample",
			revision: "r1",
			evidenceRef: `check-${Date.now()}`,
			observedAtMs: Date.now(),
			install: "complete",
			reachability: "reachable",
			ownerAccess: "unknown",
			model: "unknown",
			tls: "loopback-only",
			services: [],
			logs: [],
			guides: [],
			...seen,
		}),
	});
	const signal = new AbortController().signal;
	const failures = async () => {
		const history = await host.history(signal);
		return applicationAlerts(history, Date.now()).map(
			({ condition, failures }) => [condition, failures],
		);
	};
	const checks = async (count: number) => {
		for (let index = 0; index < count; index++) {
			vi.advanceTimersByTime(60_000);
			await host.settled();
		}
	};
	await checks(6);
	expect(await failures()).toEqual([["disk", 3]]);
	seen = { disk: full, reachability: "unreachable" };
	await checks(6);
	expect(await failures()).toEqual([
		["disk", 6],
		["reachability", 3],
	]);
	const stored = (await host.history(signal)).length;
	await checks(3);
	expect(await host.history(signal)).toHaveLength(stored);
	for (let flap = 0; flap < 12; flap++) {
		seen = {
			disk: full,
			reachability: flap % 2 ? "unreachable" : "reachable",
		};
		await checks(1);
	}
	expect(await host.history(signal)).toHaveLength(15);
	seen = {};
	await checks(1);
	expect((await failures()).map(([condition]) => condition)).toContain("disk");
	seen = { disk: { ...full, usedMiB: 10 } };
	await checks(1);
	expect(await failures()).toEqual([]);
	await host.close();
	store.close();
});

it("counts no failed check until the deployment is installed", async ({
	onTestFinished,
}) => {
	const dataDir = await mkdtemp(join(tmpdir(), "hobo-local-operations-"));
	onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const store = createRuntimeLocalEventStore({ dataDir });
	const signal = new AbortController().signal;
	let installed = false;
	const host = localContainerOperations({
		store,
		scope,
		deployed: async () => installed,
		observe: async () => ({
			scope,
			name: "Sample",
			revision: "r1",
			evidenceRef: `check-${Date.now()}`,
			observedAtMs: Date.now(),
			install: "complete",
			reachability: "unreachable",
			ownerAccess: "unknown",
			model: "unknown",
			tls: "loopback-only",
			services: [],
			logs: [],
			guides: [],
		}),
	});
	const checks = async () => {
		for (let index = 0; index < 4; index++) {
			vi.advanceTimersByTime(60_000);
			await host.settled();
			await host.observe(signal);
		}
	};
	await checks();
	expect(await host.history(signal)).toEqual([]);
	installed = true;
	await checks();
	expect(
		applicationAlerts(await host.history(signal), Date.now()).map(
			({ condition }) => condition,
		),
	).toEqual(["reachability"]);
	await host.close();
	store.close();
});
