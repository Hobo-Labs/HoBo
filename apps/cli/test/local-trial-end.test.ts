import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	enforceLocalTrialEnd,
	settledTrialState,
	startWithinTrial,
} from "../src/local-trial-end.js";

const START = 1_900_000_000_000;
beforeEach(() => void vi.useFakeTimers({ now: START }));
afterEach(() => void vi.useRealTimers());

type State = "kept" | "running" | "ended";

function enforce(
	state: () => Promise<State>,
	ends: { trial?: number; ttl?: number } = { trial: START + 60_000 },
	stop = vi.fn(async () => {}),
) {
	const stopped = vi.fn();
	enforceLocalTrialEnd({
		ends: { trial: ends.trial, ttl: ends.ttl },
		state,
		stop,
		stopped,
	});
	return { stop, stopped };
}

it("stops at the deadline and not before", async () => {
	const { stopped } = enforce(async () => "ended");
	await vi.advanceTimersByTimeAsync(59_000);
	expect(stopped).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(2_000);
	expect(stopped).toHaveBeenCalledTimes(1);
});

it("stops when the clock jumped past the deadline during a sleep", async () => {
	const { stopped } = enforce(async () => "ended");
	await vi.advanceTimersByTimeAsync(1_000);
	vi.setSystemTime(START + 36_000_000);
	await vi.advanceTimersByTimeAsync(1_000);
	expect(stopped).toHaveBeenCalledTimes(1);
});

it("retries a stop that failed", async () => {
	const stop = vi
		.fn(async () => {})
		.mockRejectedValueOnce(new Error("Docker is slow"));
	const { stopped } = enforce(async () => "ended", undefined, stop);
	await vi.advanceTimersByTimeAsync(63_000);
	expect(stop).toHaveBeenCalledTimes(2);
	expect(stopped).toHaveBeenCalledTimes(1);
});

it("leaves a kept deployment running through a failed read", async () => {
	const state = vi
		.fn(async (): Promise<State> => "kept")
		.mockRejectedValueOnce(new Error("busy"));
	const { stop } = enforce(state);
	await vi.advanceTimersByTimeAsync(3_600_000);
	expect(stop).not.toHaveBeenCalled();
	expect(state).toHaveBeenCalledTimes(2);
});

it("stops access when the trial stays unreadable", async () => {
	const { stopped } = enforce(async () => {
		throw new Error("disk");
	});
	await vi.advanceTimersByTimeAsync(180_000);
	expect(stopped).toHaveBeenCalledTimes(1);
});

it("honours a shorter requested lifetime, kept or not", async () => {
	const { stopped } = enforce(async () => "kept", { ttl: START + 10_000 });
	await vi.advanceTimersByTimeAsync(11_000);
	expect(stopped).toHaveBeenCalledTimes(1);
});

it("does not end a kept start because of one failed read", async () => {
	const state = vi
		.fn(async (): Promise<State> => "kept")
		.mockRejectedValueOnce(new Error("busy"));
	const settled = settledTrialState(state, new AbortController().signal);
	await vi.advanceTimersByTimeAsync(1_000);
	await expect(settled).resolves.toBe("kept");
});

function startTrial(
	after: () => Promise<State>,
	start: (signal?: AbortSignal) => Promise<void>,
	stop = vi.fn(async (_trialId: string) => {}),
) {
	vi.useRealTimers();
	const endsAt = Date.now() + 200;
	const starting = vi.fn(start);
	const result = startWithinTrial({
		start: starting,
		stop,
		read: async () => ({
			id: "trial-1",
			endsAt,
			state: Date.now() < endsAt ? "running" : await after(),
		}),
	});
	return { result, stop, starting };
}

const untilCut = (signal?: AbortSignal) =>
	new Promise<void>((_resolve, reject) =>
		signal?.addEventListener("abort", () => reject(new Error("cut"))),
	);
const passing = (ms: number) => () =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

it("cuts a start that outlasts the trial and stops that trial", async () => {
	const { result, stop } = startTrial(async () => "ended", untilCut);
	await expect(result).rejects.toThrow("The trial in this folder has ended");
	expect(stop).toHaveBeenCalledExactlyOnceWith("trial-1");
});

it("stops a start that succeeds just after the trial ended", async () => {
	const { result, stop } = startTrial(async () => "ended", passing(300));
	await expect(result).rejects.toThrow("The trial in this folder has ended");
	expect(stop).toHaveBeenCalledOnce();
});

it("leaves a start alone when the owner kept the trial, even after a failed read", async () => {
	const reads = vi
		.fn<() => Promise<State>>()
		.mockRejectedValueOnce(new Error("locked"))
		.mockResolvedValue("kept");
	const { result, stop, starting } = startTrial(reads, passing(300));
	await result;
	expect(starting).toHaveBeenCalledOnce();
	expect(starting.mock.calls[0]?.[0]?.aborted).toBe(false);
	expect(stop).not.toHaveBeenCalled();
});

it("still says that the trial ended when its containers cannot be stopped", async () => {
	const stop = vi.fn(async () => Promise.reject(new Error("engine busy")));
	const { result } = startTrial(async () => "ended", untilCut, stop);
	await expect(result).rejects.toThrow(
		/trial in this folder has ended.*could not be stopped yet/u,
	);
});

it("reports a start that failed before the end as its own failure", async () => {
	const { result, stop } = startTrial(
		async () => "ended",
		async () => Promise.reject(new Error("web is unhealthy")),
	);
	await expect(result).rejects.toThrow("web is unhealthy");
	expect(stop).not.toHaveBeenCalled();
});
