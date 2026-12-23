import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { linuxSandbox } from "./sandbox.mjs";

describe("the harness sandbox", () => {
	it("stops a background process that outlives its shell", async () => {
		const stop = new AbortController();
		const task = linuxSandbox("test", tmpdir()).run({
			command: "sleep 60 & echo $!",
			abortSignal: stop.signal,
		});
		setTimeout(() => stop.abort(new Error("Timed out")), 300);
		await expect(task).rejects.toThrow("Timed out");
	});
});
