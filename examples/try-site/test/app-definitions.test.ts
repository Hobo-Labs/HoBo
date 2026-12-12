import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import hello, { runtime } from "../apps/hello-world/app.js";
import helloMeta from "../apps/hello-world/meta.json" with { type: "json" };
import opensaas from "../apps/opensaas/app.js";
import opensaasMeta from "../apps/opensaas/meta.json" with { type: "json" };
import swaghaus from "../apps/swaghaus/app.js";
import swaghausMeta from "../apps/swaghaus/meta.json" with { type: "json" };
import todosMeta from "../apps/todo-api/meta.json" with { type: "json" };

const TYPESCRIPT_LOADER = fileURLToPath(
	new URL("../../../scripts/lib/ts-loader.mts", import.meta.url),
);

describe("try-site app definitions", () => {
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

	it("binds todo-api trainable Todos to b.web with kv", async () => {
		const root = fileURLToPath(new URL("../apps/todo-api", import.meta.url));
		const appSource = await readFile(path.join(root, "app.ts"), "utf8");
		const app = pathToFileURL(path.join(root, "app.ts")).href;
		const loaded = spawnSync(
			process.execPath,
			[
				"--import",
				TYPESCRIPT_LOADER,
				"--input-type=module",
				"--eval",
				[
					`const { default: todos } = await import(${JSON.stringify(app)});`,
					'const makeWeb = todos.entrypoint("web");',
					"const instance = makeWeb();",
					"process.stdout.write(JSON.stringify({",
					"  web: todos.resources.web?.kind,",
					"  todos: todos.resources.todos?.kind,",
					"  require: todos.requirements.require,",
					"  runtimes: todos.requirements.runtimes,",
					"  entrypoint: Object.prototype.toString.call(makeWeb),",
					"  list: instance.list(),",
					'  created: instance.create("ship it").text,',
					'  toggled: instance.toggle("1").id,',
					"}));",
				].join("\n"),
			],
			{ encoding: "utf8" },
		);
		expect(loaded.stderr).toBe("");
		const todos = JSON.parse(loaded.stdout);
		expect(appSource).toContain("@trainable");
		expect(appSource).toContain("b.web(Todos)");
		expect(appSource).not.toContain("export const runtime");
		expect(todosMeta.entry).toBe("app.ts");
		expect(todos.web).toBe("web");
		expect(todos.todos).toBe("kv");
		expect(todos.require).toEqual(expect.arrayContaining(["http", "kv"]));
		expect(todos.runtimes).toEqual([]);
		expect(todos.entrypoint).toBe("[object Function]");
		expect(todos.list).toEqual({ items: [] });
		expect(todos.created).toBe("ship it");
		expect(todos.toggled).toBe("1");
	});

	it("packages OpenSaaS as waspApp(root) + Postgres OCI (not HoBo image tags)", async () => {
		const { bindleContainerImages } = await import(
			"../apps/opensaas/bindle-containers.js"
		);
		const { discoverWaspEnv, isWaspWebAppAnnotation, waspRootFromAnnotations } =
			await import("@hobo/bindles-wasp");
		expect(opensaasMeta.deployKind).toBe("local-bridge");
		expect(opensaas.requirements.require).toEqual(["container", "http"]);
		expect(opensaas.requirements.runtimes).toEqual(["oci"]);
		const opensaasWeb = opensaas.resources.web;
		if (opensaasWeb === undefined) {
			throw new Error("OpenSaaS bindle has no web resource");
		}
		expect(opensaas.resources.db?.kind).toBe("container");
		expect(opensaasWeb.kind).toBe("web");
		expect(opensaas.resources.server).toBeUndefined();
		expect(opensaas.resources.client).toBeUndefined();
		expect(opensaasWeb.annotations.some(isWaspWebAppAnnotation)).toBe(true);
		expect(waspRootFromAnnotations(opensaasWeb.annotations)).toBe(
			"examples/wasp-opensaas/app",
		);
		const images = Object.fromEntries(
			bindleContainerImages(opensaas).map((entry) => [entry.name, entry.image]),
		);
		expect(images).toEqual({ db: "postgres:16-alpine" });
		expect(JSON.stringify(images)).not.toMatch(/hobo\/opensaas-/u);
		const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
		const discovered = await discoverWaspEnv(
			repoRoot,
			"examples/wasp-opensaas/app",
		);
		expect(discovered.generalEnv).toContain("DATABASE_URL");
		expect(discovered.serverExampleKeys.length).toBeGreaterThan(5);
	});

	it("packages Swaghaus as convexApp(root) + Convex OCI container + WorkOS (no HoBo image tags)", async () => {
		const {
			convexRootFromAnnotations,
			discoverConvexEnv,
			isConvexWebAppAnnotation,
		} = await import("@hobo/bindles-convex");
		expect(swaghausMeta.deployKind).toBe("local-bridge");
		expect(swaghausMeta.ui).toBe("saas");
		const swaghausWeb = swaghaus.resources.web;
		if (swaghausWeb === undefined) {
			throw new Error("Swaghaus bindle has no web resource");
		}
		expect(swaghaus.resources.backend?.kind).toBe("container");
		expect(swaghaus.resources.auth?.kind).toBe("external");
		expect(swaghausWeb.kind).toBe("web");
		expect(swaghausWeb.annotations.some(isConvexWebAppAnnotation)).toBe(true);
		expect(convexRootFromAnnotations(swaghausWeb.annotations)).toBe(
			"examples/convex-swaghaus",
		);
		expect(JSON.stringify(swaghaus)).toContain(
			"ghcr.io/get-convex/convex-backend",
		);
		expect(JSON.stringify(swaghaus)).not.toMatch(/hobo\/convex-/u);
		const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
		const discovered = await discoverConvexEnv(
			repoRoot,
			"examples/convex-swaghaus",
		);
		expect(discovered.hasConvexDir).toBe(true);
		expect(discovered.generalEnv).toEqual(
			expect.arrayContaining([
				"VITE_CONVEX_URL",
				"VITE_WORKOS_CLIENT_ID",
				"CONVEX_DEPLOY_KEY",
			]),
		);
	});
});
