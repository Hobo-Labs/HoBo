import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	enforceLocalTrialEnd,
	settledTrialState,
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
