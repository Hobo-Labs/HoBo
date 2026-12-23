import { setTimeout as delay } from "node:timers/promises";
import { expect, it, test } from "vitest";
import { connect, type Driver, start } from "./subject.js";

const SHORT = 5;
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
async function pause(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

it("sleeps inline", async () => {
	const seen = start();
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(seen).toEqual(["started"]);
});

test("sleeps through a helper", async () => {
	const seen = start();
	await settle();
	expect(seen).toEqual(["started"]);
});

it("sleeps through a helper that takes the delay", async () => {
	const seen = start();
	await pause(30);
	expect(seen).toEqual(["started"]);
});

it("sleeps with the timers module", async () => {
	const seen = start();
	await delay(SHORT);
	expect(seen).toEqual(["started"]);
});

it.each([1, 2])("sleeps in a parameterised test", async () => {
	const seen = start();
	await settle();
	expect(seen).toEqual(["started"]);
});

it("completes the work after a real deadline", async () => {
	let release: () => void = () => {};
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	const driver: Driver = { open: () => pending };
	const result = await connect(driver, { timeoutMs: 5 });
	release();
	expect(result).toBe("unknown");
});

it("completes a withResolvers promise after a real deadline", async () => {
	const pending = Promise.withResolvers<void>();
	const driver: Driver = { open: () => pending.promise };
	const result = await connect(driver, { openTimeoutMs: SHORT });
	pending.resolve();
	expect(result).toBe("unknown");
});

declare const Promise: PromiseConstructor & {
	withResolvers<T>(): {
		promise: Promise<T>;
		resolve(value: T): void;
		reject(reason: Error): void;
	};
};
