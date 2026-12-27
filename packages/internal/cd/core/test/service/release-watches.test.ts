import type { FenceToken } from "@hobo/core";
import {
	createMemoryNodeSqliteDriver,
	SqliteJournal,
} from "@hobo/data-eventstore-sqlite";
import { afterEach, expect, it, vi } from "vitest";
import type { CampReconciler } from "../../src/ports.js";
import type { CanaryTrialOptions } from "../../src/rollout/canary-trial.js";
import {
	type CdServiceDeps,
	createCdService,
} from "../../src/service/service.js";
import type { ReleaseWatchOptions } from "../../src/telemetry/release-incidents.js";
import { createClock } from "../journal.js";
import {
	asCamp,
	asReconciler,
	fakeFacade,
	fakeReconciler,
	principal,
} from "./fakes.js";

const campId = asCamp("edge/staging");

function hosted(extra: Partial<CdServiceDeps> = {}) {
	const clock = createClock();
	const journal = new SqliteJournal(createMemoryNodeSqliteDriver());
	const live = vi.fn<ReleaseWatchOptions["live"]>(async () => undefined);
	const watch: ReleaseWatchOptions = {
		campId,
		environment: "production",
		response: "observe",
		agent: { kind: "agent", id: "release-watch" },
		limits: { errors: 0.05, minRequests: 20, lagSeconds: 60 },
		availability: {
			http: async () => ({ status: 200, headers: {}, body: "" }),
			baseline: "https://edge.example/old",
			candidate: "https://edge.example/new",
			egress: {
				allowedHosts: ["edge.example"],
				allowedPathPrefixes: ["/"],
				maxTimeoutMs: 1000,
				maxResponseBytes: 1024,
			},
		},
		live,
		errors: async () => undefined,
		notify: async () => {},
	};
	const reconciler: CampReconciler = Object.assign(
		fakeReconciler("conductor", [campId]),
		{
			held: () => ({
				reconcilerId: asReconciler("conductor"),
				campId,
				holderId: "host",
				fence: 1n as FenceToken,
				expiresAtMs: Number.MAX_SAFE_INTEGER,
			}),
		},
	);
	const service = createCdService({
		store: journal,
		tenant: "one",
		now: clock.now,
		cd: fakeFacade(),
		principal,
		reconcilers: [reconciler],
		retention: [],
		tickIntervalMs: 1000,
		stepTimeoutMs: 5000,
		releaseWatches: [watch],
		...extra,
	});
	const health = () =>
		service
			.health()
			.checks.find(({ name }) => name === `release-watch:${campId}`);
	return { service, live, health };
}

afterEach(() => {
	vi.useRealTimers();
});

it("tries again after a read that never answers, and stays ready", async () => {
	vi.useFakeTimers({
		toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
	});
	const { service, live, health } = hosted();
	live.mockImplementation(() => new Promise(() => {}));
	void service.start();
	await vi.advanceTimersByTimeAsync(5000);
	expect(health()).toMatchObject({
		ok: false,
		detail: "waiting (observe timed out)",
	});
	expect(service.ready()).toBe(true);
	live.mockImplementation(async () => undefined);
	await vi.advanceTimersByTimeAsync(6000);
	expect(live.mock.calls.length).toBeGreaterThan(1);
	expect(health()).toMatchObject({ ok: true, detail: "idle" });
});

it("refuses a Camp that has both a release watch and a canary trial", () => {
	expect(() =>
		hosted({ canaryTrials: [{ campId } as CanaryTrialOptions] }),
	).toThrow("either a release watch or a canary trial");
});
