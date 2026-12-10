import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parsePactDocument, verifyPact } from "@hobo/testing-contract-harness";
import { expect, it } from "vitest";
import { createControlApiServer } from "../src/index.js";

it("verifies the Yard World Pact against the running control API", async () => {
	const home = mkdtempSync(join(tmpdir(), "hobo-yard-world-pact-"));
	try {
		const server = await createControlApiServer({
			hoboHome: home,
			demo: false,
		});
		try {
			const fixture = new URL(
				"../../yard-world/contracts/yard-world-boundary.pact.json",
				import.meta.url,
			);
			const pact = parsePactDocument(
				JSON.parse(readFileSync(fixture, "utf8")),
				fixture.pathname,
			);
			const report = await verifyPact(pact, {
				name: "HoboControlApi",
				async handle(request) {
					const response = await fetch(new URL(request.path, server.url), {
						method: request.method,
						headers: request.headers,
						body:
							request.body === undefined
								? undefined
								: JSON.stringify(request.body),
						signal: AbortSignal.timeout(3000),
					});
					const contentType = response.headers.get("content-type") ?? "";
					const base = {
						status: response.status,
						headers: { "content-type": contentType },
					};
					if (contentType.startsWith("text/event-stream")) {
						assert(response.body);
						const reader = response.body.getReader();
						try {
							const decoder = new TextDecoder();
							let pending = "";
							let firstEvent: string | undefined;
							while (firstEvent === undefined) {
								const next = await reader.read();
								if (next.done) break;
								pending += decoder.decode(next.value, { stream: true });
								const frames = pending.split("\n\n");
								pending = frames.pop() ?? "";
								firstEvent = frames.find((frame) => !frame.startsWith(":"));
							}
							expect(firstEvent).toMatch(/^event: world-snapshot\ndata: /u);
						} finally {
							await reader.cancel();
						}
						return base;
					}
					return { ...base, body: await response.json() };
				},
			});
			expect(report.failures).toEqual([]);
		} finally {
			await server.close();
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
