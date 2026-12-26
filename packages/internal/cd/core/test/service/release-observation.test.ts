import { expect, it, vi } from "vitest";
import {
	type CdServiceDeps,
	createCdService,
} from "../../src/service/service.js";
import { createClock, createJournal } from "../journal.js";
import { fakeFacade, principal } from "./fakes.js";

function fixture(stepTimeoutMs = 30000) {
	const store = createJournal(createClock(), "reconcile");
	const commit = vi.spyOn(store, "commit");
	const grant = new AbortController();
	const cd = fakeFacade();
	const row = {
		seq: 2,
		observedAtMs: 60000,
		evidence: "a".repeat(64),
		state: "healthy",
	} as const;
	const health = vi.fn(async () => ({ rows: [row], more: false }));
	const application = vi.fn(async (_request: { signal: AbortSignal }) => ({
		rows: [{ ...row, state: "unhealthy" as const }],
		more: false,
	}));
	const binding = "b".repeat(64);
	const observation = {
		application: {
			layer: "application",
			metric: "errors",
			binding,
			health: application,
		},
		infrastructure: {
			layer: "infrastructure",
			metric: "health",
			binding,
			health,
		},
		control: { layer: "control", metric: "reconciliation", binding, health },
		queueName: "sre",
		cwd: "/work",
		camp: "c",
		revoked: grant.signal,
	} satisfies NonNullable<CdServiceDeps["releaseObservation"]>;
	const open = () =>
		createCdService({
			store,
			tenant: "one",
			now: () => 60000,
			cd,
			principal,
			reconcilers: [],
			retention: [],
			tickIntervalMs: 60000,
			stepTimeoutMs,
			releaseObservation: observation,
		});
	return { open, grant, cd, commit, application, observation };
}
it("resumes the durable checkpoint after an uncertain queue acknowledgement", async () => {
	const { open, commit } = fixture();
	const first = open();
	await first.start();
	await vi.waitFor(() =>
		expect(first.health().checks).toContainEqual({
			name: "release-observation",
			ok: false,
			detail: "unavailable",
		}),
	);
	await first.drain(AbortSignal.timeout(2000));
	expect(commit).toHaveBeenCalledTimes(1);
	expect(commit.mock.calls[0]?.[0].effects).toMatchObject([
		{
			queueName: "sre",
			body: {
				transition: "investigate",
				signal: "application",
				action: "inspect",
			},
		},
	]);
	const second = open();
	await second.start();
	await vi.waitFor(() =>
		expect(second.health().checks).toContainEqual({
			name: "release-observation",
			ok: true,
			detail: "completed",
		}),
	);
	await second.drain(AbortSignal.timeout(2000));
	expect(commit).toHaveBeenCalledTimes(1);
});
it("keeps delivery running during a stalled read and discards results on revocation", async () => {
	const { open, grant, cd, commit, application } = fixture();
	const gate = Promise.withResolvers<void>();
	const original = application.getMockImplementation();
	if (!original) throw new Error("missing reader");
	application.mockImplementationOnce(async (request) => {
		await gate.promise;
		return original(request);
	});
	const service = open();
	await service.start();
	const count = cd.calls.length;
	await service.tick();
	expect(cd.calls.length).toBeGreaterThan(count);
	expect(application).toHaveBeenCalledTimes(1);
	grant.abort();
	gate.resolve();
	await service.drain(AbortSignal.timeout(2000));
	expect(commit).not.toHaveBeenCalled();
});
it("rejects mismatched release bindings before scheduling reads", () => {
	const { observation, open, application } = fixture();
	observation.control.binding = "c".repeat(64);
	expect(open).toThrow("Incompatible observation sources");
	expect(application).not.toHaveBeenCalled();
});
it("holds the reader slot past its deadline until the stale result settles", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const entered = Promise.withResolvers<void>();
		const { open, commit, application } = fixture(20);
		const gate = Promise.withResolvers<void>();
		const original = application.getMockImplementation();
		if (!original) throw new Error("missing reader");
		application.mockImplementationOnce(async (request) => {
			entered.resolve();
			await gate.promise;
			return original(request);
		});
		const service = open();
		await service.start();
		await entered.promise;
		await vi.advanceTimersByTimeAsync(21);
		expect(service.health().checks).toContainEqual({
			name: "release-observation",
			ok: false,
			detail: "timed out",
		});
		expect(service.ready()).toBe(true);
		await service.tick();
		expect(application).toHaveBeenCalledTimes(1);
		gate.resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(commit).not.toHaveBeenCalled();
		await service.drain(AbortSignal.timeout(2000));
		expect(commit).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});
it("interrupts a cooperative reader on drain", async () => {
	const { open, application, commit } = fixture();
	const interrupted = vi.fn();
	application.mockImplementationOnce(async ({ signal }) => {
		await new Promise<void>((resolve) =>
			signal.addEventListener(
				"abort",
				() => {
					interrupted();
					resolve();
				},
				{ once: true },
			),
		);
		return { rows: [], more: false };
	});
	const service = open();
	await service.start();
	await vi.waitFor(() => expect(application).toHaveBeenCalledTimes(1));
	await service.drain(AbortSignal.timeout(2000));
	expect(interrupted).toHaveBeenCalledTimes(1);
	expect(commit).not.toHaveBeenCalled();
});
