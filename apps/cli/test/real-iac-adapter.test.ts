import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	createFixtureSession,
	createYardClient,
	loadProjectManifest,
} from "@hobo/commands";
import {
	createPulumiAutomationAdapter,
	validateIacProgram,
} from "@hobo/iac-pulumi";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";
import {
	createComposedHoboCli,
	createDefaultYardRuntime,
	type PulumiAutomationAdapter,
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

interface SpyAdapter extends PulumiAutomationAdapter {
	readonly previewed: unknown[];
	readonly applied: unknown[];
	readonly destroyed: unknown[];
}

function spyOnRealAdapter(): SpyAdapter {
	const real = createPulumiAutomationAdapter() as PulumiAutomationAdapter;
	const previewed: unknown[] = [];
	const applied: unknown[] = [];
	const destroyed: unknown[] = [];
	return {
		id: real.id,
		previewed,
		applied,
		destroyed,
		async preview(program) {
			previewed.push(program);
			return real.preview(program);
		},
		async apply(program) {
			applied.push(program);
			return real.apply(program);
		},
		async destroy(program) {
			destroyed.push(program);
			return real.destroy(program);
		},
		async refresh(program) {
			return real.refresh(program);
		},
	};
}

interface Envelope {
	ok: boolean;
	status: string;
	code?: string;
	data: JsonObject;
}

function envelope(stdout: string): Envelope {
	return JSON.parse(stdout) as Envelope;
}

let openStores: RuntimeLocalEventStore[] = [];
afterEach(() => {
	for (const store of openStores) store.close();
	openStores = [];
});

async function withProject(
	callback: (cwd: string) => Promise<void>,
): Promise<void> {
	const dir = await mkdtemp(path.join(tmpdir(), "hobo-real-iac-"));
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

describe("an app with a resource the engine will not deploy", () => {
	function refusing(name: string): SpyAdapter {
		return {
			...spyOnRealAdapter(),
			assertDeployable(program) {
				if (program.resources.some((resource) => resource.name === name))
					throw new Error(`Worker '${name}' has no code to deploy`);
			},
		};
	}

	it("is refused before any other resource is previewed or applied", async () => {
		for (const name of ["service", "sessions", "assets"]) {
			await withProject(async (cwd) => {
				const adapter = refusing(name);
				const runtime = createDefaultYardRuntime({ iacAdapter: adapter });
				openStores.push(runtime.store as RuntimeLocalEventStore);
				const cli = createComposedHoboCli({ yardRuntime: runtime });

				const up = await cli.run(["up", "--json"], { cwd });
				expect(JSON.parse(up.stdout)).toMatchObject({
					ok: false,
					code: "HOBO_RESOURCE_NOT_DEPLOYABLE",
					message: `hobo up deployed nothing: Worker '${name}' has no code to deploy`,
					data: { resource: name },
				});
				expect(`${up.stdout}${up.stderr}`).not.toContain("resource.");
				expect(adapter.previewed).toEqual([]);
				expect(adapter.applied).toEqual([]);
			});
		}
	});

	it("is refused by the deploy path itself when no command checked it first", async () => {
		await withProject(async (cwd) => {
			const adapter = refusing("service");
			const runtime = createDefaultYardRuntime({ iacAdapter: adapter });
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const bindle = await loadProjectManifest(cwd);
			if (!bindle) throw new Error("the project has no manifest");
			const up = await createYardClient(runtime).up(bindle, {
				deploymentId: "unchecked",
				session: createFixtureSession(),
			});
			expect(up.status).not.toBe("deployed");
			expect(JSON.stringify(up)).toContain(
				"Worker 'service' has no code to deploy",
			);
			expect(adapter.previewed).toEqual([]);
			expect(adapter.applied).toEqual([]);
		});
	});

	it("can still be destroyed", async () => {
		await withProject(async (cwd) => {
			let refuse = false;
			const spy = spyOnRealAdapter();
			const adapter: SpyAdapter = {
				...spy,
				assertDeployable() {
					if (refuse) throw new Error("not deployable");
				},
			};
			const runtime = createDefaultYardRuntime({ iacAdapter: adapter });
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });
			expect(
				envelope((await cli.run(["up", "--json"], { cwd })).stdout).ok,
			).toBe(true);
			refuse = true;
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
			expect(down.status).toBe("destroyed");
			expect(spy.destroyed).toHaveLength(3);
		});
	});
});

describe("composed hobo up/down drives the REAL @hobo/iac-pulumi adapter", () => {
	it("up realizes each resource and applies it through the real adapter, reaching deployment.Deployed", async () => {
		await withProject(async (cwd) => {
			const adapter = spyOnRealAdapter();
			const runtime = createDefaultYardRuntime({ iacAdapter: adapter });
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });

			const up = envelope((await cli.run(["up", "--json"], { cwd })).stdout);
			expect(up.ok).toBe(true);
			expect(up.status).toBe("deployed");
			expect([...up.data.provisioned].sort()).toEqual([
				"assets",
				"service",
				"sessions",
			]);

			expect(adapter.applied.length).toBe(3);
			expect(adapter.previewed.length).toBeGreaterThanOrEqual(3);
			for (const program of adapter.applied) {
				expect(() => validateIacProgram(program)).not.toThrow();
				expect((program as { apiVersion: string }).apiVersion).toBe(
					"hobo.iac-program/v1",
				);
				expect((program as { kind: string }).kind).toBe("iac-program");
				expect((program as { provider: string }).provider).toBe("pulumi");
			}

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
			expect(down.ok).toBe(true);
			expect(down.status).toBe("destroyed");
			expect([...down.data.destroyed].sort()).toEqual([
				"assets",
				"service",
				"sessions",
			]);

			expect(adapter.destroyed.length).toBe(3);
			for (const program of adapter.destroyed) {
				expect(() => validateIacProgram(program)).not.toThrow();
			}
		});
	});
});
