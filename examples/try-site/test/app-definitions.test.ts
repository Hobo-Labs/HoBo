import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import hello, { runtime } from "../apps/hello-world/app.js";
import helloMeta from "../apps/hello-world/meta.json" with { type: "json" };
import * as notes from "../apps/quick-notes/app.js";
import * as tally from "../apps/tally/app.js";
import * as waitlist from "../apps/waitlist/app.js";

describe("try-site app definitions", () => {
	it("binds each trial web entrypoint to its actual runtime resource", () => {
		for (const { default: app, runtime } of [notes, tally, waitlist]) {
			for (const [name, { kind }] of Object.entries(runtime.resources)) {
				expect(app.resources[name]?.kind).toBe(kind);
				expect(app.resources.web?.dependsOn).toContain(kind);
				expect(app.requirements.require).toEqual(["http", kind]);
				expect(app.resources[name]?.declaredAllow).toEqual(
					kind === "queue" ? ["enqueue", "dequeue"] : ["get", "set"],
				);
			}
		}
	});

	it("binds hello-world as minimal b.web() with runtime + handlers", async () => {
		const root = fileURLToPath(new URL("../apps/hello-world", import.meta.url));
		const appSource = await readFile(path.join(root, "app.ts"), "utf8");
		const handlers = await readFile(path.join(root, "handlers.txt"), "utf8");
		expect(appSource).toContain("b.web()");
		expect(appSource).not.toContain("@trainable");
		expect(appSource).toContain("export const runtime");
		expect(handlers).toContain("Hello World!");
		expect(helloMeta.entry).toBe("app.ts");
		expect(hello.resources.web?.kind).toBe("web");
		expect(hello.requirements.require).toEqual(["http"]);
		expect(hello.requirements.runtimes).toEqual([]);
		expect(runtime.routes.map(({ action }) => action)).toEqual([
			"health",
			"greet",
		]);
	});
});
