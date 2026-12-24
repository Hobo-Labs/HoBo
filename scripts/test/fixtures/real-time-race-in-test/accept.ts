import { afterEach, expect, it, vi } from "vitest";
import { connect, type Driver, start } from "./subject.js";

const pause = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

afterEach(() => {
	vi.useRealTimers();
});

it("waits for the step it asserts", async () => {
	const seen = start();
	await vi.waitFor(() => expect(seen).toEqual(["started"]));
});

it("polls in a loop", async () => {
	const seen = start();
	while (seen.length === 0) await pause(5);
	expect(seen).toEqual(["started"]);
});

it("simulates slow work inside a double", async () => {
	const driver: Driver = {
		open: async () => {
			await pause(5);
		},
	};
	expect(await connect(driver, { timeoutMs: 10_000 })).toBe("unknown");
});

it("sleeps after its last assertion", async () => {
	expect(start()).toEqual(["started"]);
	await pause(5);
});

it("lets a real deadline pass over work that never completes", async () => {
	const driver: Driver = { open: () => new Promise(() => {}) };
	expect(await connect(driver, { timeoutMs: 5 })).toBe("unknown");
});

it("gives late work a visibility window, which is no deadline", async () => {
	const pending = Promise.withResolvers<void>();
	const driver: Driver = { open: () => pending.promise };
	const result = await connect(driver, { visibilityTimeoutMs: 5 });
	pending.resolve();
	expect(result).toBe("unknown");
});

it("advances a fake clock past the deadline once the work has started", async () => {
	vi.useFakeTimers();
	const opened = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<void>();
	const driver: Driver = {
		open: () => {
			opened.resolve();
			return pending.promise;
		},
	};
	const connecting = connect(driver, { timeoutMs: 5 });
	await opened.promise;
	await vi.advanceTimersByTimeAsync(5);
	pending.resolve();
	expect(await connecting).toBe("unknown");
});

declare const Promise: PromiseConstructor & {
	withResolvers<T>(): {
		promise: Promise<T>;
		resolve(value: T): void;
		reject(reason: Error): void;
	};
};
