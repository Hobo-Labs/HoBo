import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { describe, expect, it, onTestFinished } from "vitest";
import {
	fakeAgent37ContainerFiles,
	PINNED_FAKE_AGENT37_IMAGE,
	startFakeAgent37Server,
} from "../src/fake/container.js";

describe("Agent37 fake container startup", () => {
	it("pins the testcontainer image by digest", () => {
		expect(PINNED_FAKE_AGENT37_IMAGE).toMatch(/^node@sha256:[a-f0-9]{64}$/u);
	});

	it("starts from only the files copied into the container", async () => {
		const root = mkdtempSync(join(tmpdir(), "agent37-fake-"));
		onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		for (const { content, path } of fakeAgent37ContainerFiles()) {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), content);
		}
		const server = spawn(process.execPath, [join(root, "entry.mjs")], {
			env: { AGENT37_FAKE_PORT: "0", AGENT37_FAKE_API_KEY: "container-test" },
		});
		onTestFinished(() => {
			server.kill("SIGKILL");
		});
		const stderr = text(server.stderr);
		const started = await Promise.race([
			new Promise<string>((resolve) => {
				server.stdout.once("data", (chunk) => resolve(String(chunk)));
			}),
			new Promise<string>((resolve) => {
				server.once("exit", () => void stderr.then(resolve));
			}),
		]);
		expect(started).toBe("agent37 fake listening\n");
	});

	it("requires explicit opt-in for an in-process fallback", async () => {
		const previous = process.env.HOBO_FUZZ_DOCKER;
		process.env.HOBO_FUZZ_DOCKER = "0";
		try {
			await expect(startFakeAgent37Server()).rejects.toThrow(
				"allowInProcessFallback",
			);
			await expect(
				startFakeAgent37Server({
					requireContainer: true,
					allowInProcessFallback: true,
				}),
			).rejects.toThrow("docker-required");
			const started = await startFakeAgent37Server({
				allowInProcessFallback: true,
			});
			try {
				expect(started.mode).toBe("in-process");
				expect(started.baseUrl.startsWith("http://127.0.0.1:")).toBe(true);
				const response = await fetch(`${started.baseUrl}/v1/instances`, {
					headers: { authorization: `Bearer ${started.apiKey}` },
				});
				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({ instances: [] });
			} finally {
				await started.close();
			}
		} finally {
			if (previous === undefined) delete process.env.HOBO_FUZZ_DOCKER;
			else process.env.HOBO_FUZZ_DOCKER = previous;
		}
	});
});
