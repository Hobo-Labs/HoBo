import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHoboCli } from "@hobo/commands";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";
import {
	createComposedHoboCli,
	createDefaultYardRuntime,
} from "../src/index.js";
import type { JsonObject } from "../src/json.js";

const HELLO_BINDLE = {
	schema: "hobo.manifest/v1",
	componentHost: { kind: "wasmtime", version: "1.0.0" },
	resources: {
		service: {
			type: "component.v1",
			image: "oci://registry.example.com/hello-bindle@sha256:abc123",
			runtime: "wasm",
			exports: ["wasi:http/incoming-handler"],
			bind: ["sessions", "assets"],
		},
		sessions: { type: "data.v1", port: "kv" },
		assets: { type: "data.v1", port: "objectStore" },
	},
};

let openStores: RuntimeLocalEventStore[] = [];
afterEach(() => {
	for (const store of openStores) store.close();
	openStores = [];
});

async function withProject(
	callback: (cwd: string) => Promise<void>,
): Promise<void> {
	const dir = await mkdtemp(path.join(tmpdir(), "hobo-app-e2e-"));
	await writeFile(
		path.join(dir, "hobo.bindle.json"),
		`${JSON.stringify(HELLO_BINDLE, null, 2)}\n`,
	);
	try {
		await callback(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

interface Envelope {
	ok: boolean;
	verb: string;
	status: string;
	code?: string;
	data: JsonObject;
}

function envelope(stdout: string): Envelope {
	return JSON.parse(stdout) as Envelope;
}

function assertNotStub(e: Envelope): void {
	expect(e.status).not.toBe("not_implemented");
	expect(e.code).not.toBe("HOBO_CLI_STUB");
}

describe("composed hobo CLI runs the default local/mocked runtime end to end", () => {
	it("reports the missing bindle when an initialized project has no deployable definition", async () => {
		const cwd = await mkdtemp(path.join(tmpdir(), "hobo-empty-project-"));
		try {
			await mkdir(path.join(cwd, ".hobo"));
			const runtime = createDefaultYardRuntime();

			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });
			const result = await cli.run(["up", "--json"], { cwd, env: {} });
			expect(envelope(result.stdout)).toMatchObject({
				ok: false,
				code: "HOBO_UP_NO_BINDLE",
				data: { mode: "local" },
			});
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	it("login -> collect -> plan -> up -> down never fall back to the shell stub", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });

			const login = envelope(
				(await cli.run(["login", "--json"], { cwd })).stdout,
			);
			expect(login.ok).toBe(true);
			expect(login.status).toBe("ok");

			const collect = envelope(
				(await cli.run(["collect", "--json"], { cwd })).stdout,
			);
			assertNotStub(collect);
			expect(collect.status).toBe("ok");
			expect(collect.data.manifestHash).toMatch(/^sha256:[0-9a-f]{64}$/);
			expect(collect.data.resources.length).toBeGreaterThan(0);

			const plan = envelope(
				(await cli.run(["plan", "--json"], { cwd })).stdout,
			);
			assertNotStub(plan);
			expect(plan.ok).toBe(true);
			expect(plan.status).toBe("ok");
			expect(plan.data.planHash).toMatch(/^sha256:/);
			expect(plan.data.resources.length).toBe(3);

			const up = envelope((await cli.run(["up", "--json"], { cwd })).stdout);
			assertNotStub(up);
			expect(up.ok).toBe(true);
			expect(up.status).toBe("deployed");
			expect([...up.data.provisioned].sort()).toEqual([
				"assets",
				"service",
				"sessions",
			]);

			const down = envelope(
				(
					await cli.run(
						[
							"down",
							"--json",
							"--recovery",
							"sessions=waiver:fixture",
							"--recovery",
							"assets=waiver:fixture",
						],
						{ cwd },
					)
				).stdout,
			);
			assertNotStub(down);
			expect(down.ok).toBe(true);
			expect(down.status).toBe("destroyed");
			expect([...down.data.destroyed].sort()).toEqual([
				"assets",
				"service",
				"sessions",
			]);
		});
	});

	it("hobo dev serves the hello-bindle offline via the default DevRuntime (not a stub)", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({
				yardRuntime: runtime,
				devRuntime: (
					await import("../src/platform/compose.js")
				).createDefaultDevRuntime(),
			});

			const dev = envelope((await cli.run(["dev", "--json"], { cwd })).stdout);
			assertNotStub(dev);
			expect(dev.ok).toBe(true);
			expect(dev.status).toBe("serving");
			expect(dev.data.runtime).toBe("runtime-local");
			expect(dev.data.offline).toBe(true);
			expect(dev.data.served.status).toBe(200);
			expect(dev.data.served.body).toBe("hello world");
		});
	});

	it("scopes CI deployment credentials to the CI owner channel", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			openStores.push(runtime.store);
			const scopes: { family: "ci" | "cd"; cwd: string }[] = [];
			const owner = {
				openUrl: async () => undefined,
				captureSecret: async () => undefined,
				holds: () => false,
				forScope(family: "ci" | "cd", scopeCwd: string) {
					scopes.push({ family, cwd: scopeCwd });
					return owner;
				},
			};
			const cli = createComposedHoboCli({
				yardRuntime: runtime,
				ownerChannel: owner,
			});
			const result = await cli.run(["ci", "deploy", "unexpected"], { cwd });
			expect(result.exitCode).toBe(2);
			expect(scopes).toEqual([{ family: "ci", cwd }]);
		});
	});

	it("the bare @hobo/commands binary still stubs the deploy verbs (the gap this app closes)", async () => {
		await withProject(async (cwd) => {
			const bare = createHoboCli();
			for (const verb of ["collect", "plan", "up", "down", "dev"]) {
				const result = await bare.run([verb, "--json"], { cwd });
				const e = envelope(result.stdout);
				expect(result.exitCode).toBe(1);
				expect(e.ok).toBe(false);
				expect(e.status).toBe("not_implemented");
				expect(e.code).toBe("HOBO_CLI_STUB");
			}
		});
	});
});
