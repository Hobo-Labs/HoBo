import { expect, it, vi } from "vitest";
import { AwsKvError, type AwsKvStore } from "../src/aws-kv.js";
import { createAwsKvWitHost } from "../src/aws-kv-wit.js";

it("preserves denied reads, pre-dispatch capacity and uncertain writes", async () => {
	const store: AwsKvStore = {
		get: vi.fn(async () => {
			throw new AwsKvError("AWS_KV_DENIED", "denied");
		}),
		exists: async () => false,
		set: vi.fn(async () => {
			throw new AwsKvError("AWS_KV_MUTATION_OUTCOME_UNKNOWN", "lost");
		}),
		delete: vi.fn(async () => {
			throw new AwsKvError("AWS_KV_CAPACITY", "busy");
		}),
	};
	const host = createAwsKvWitHost(store);
	expect(await host.get("one")).toEqual({ tag: "denied", val: "forbidden" });
	expect(await host.set("one", new Uint8Array([1]))).toEqual({
		tag: "unknown",
		val: undefined,
	});
	expect(await host.delete("one")).toEqual({
		tag: "denied",
		val: "capacity-exhausted",
	});
});
