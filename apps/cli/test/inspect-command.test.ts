import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CliContext } from "@hobo/commands";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";
import {
	createComposedHoboCli,
	createDefaultYardRuntime,
	createInspectCommand,
} from "../src/index.js";
import type { JsonObject } from "../src/json.js";
import { LOCAL_DEPLOYMENT_SCHEMA } from "../src/local-deployment.js";

const HELLO_BINDLE = {
	schema: "hobo.manifest/v1",
	componentHost: { kind: "wasmtime", version: "1.0.0" },
	resources: {
		service: {
			type: "component.v1",
			image: "oci://registry.example.com/hello-bindle@sha256:abc123",
			runtime: "wasm",
			exports: ["wasi:http/incoming-handler"],
			bind: ["sessions"],
		},
		sessions: { type: "data.v1", port: "kv" },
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
	const dir = await mkdtemp(path.join(tmpdir(), "hobo-inspect-"));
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

function envelope(stdout: string): {
	ok: boolean;
	status: string;
	code?: string;
	data: JsonObject;
} {
	return JSON.parse(stdout);
}

describe("createInspectCommand", () => {
	it("renders the DeploymentView after a real `hobo up` on the same runtime", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			// SAFETY: assertion required at this I/O or test boundary.
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });

			const up = envelope((await cli.run(["up", "--json"], { cwd })).stdout);
			expect(up.status).toBe("deployed");

			const inspect = envelope(
				(await cli.run(["inspect", "--json"], { cwd })).stdout,
			);
			expect(inspect.code).not.toBe("HOBO_CLI_STUB");
			expect(inspect.ok).toBe(true);
			expect(inspect.status).toBe("deployed");
			expect(inspect.data.found).toBe(true);
			expect(inspect.data.deploymentStatus).toBe("deployed");
			expect(Object.keys(inspect.data.resources).sort()).toEqual([
				"service",
				"sessions",
			]);
			for (const lifecycle of Object.values(inspect.data.resources)) {
				expect(lifecycle).toBe("provisioned");
			}
		});
	});

	it("renders the TopologyView app graph via `inspect graph` after a real `hobo up`", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			// SAFETY: assertion required at this I/O or test boundary.
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });

			const up = envelope((await cli.run(["up", "--json"], { cwd })).stdout);
			expect(up.status).toBe("deployed");

			const inspect = envelope(
				(await cli.run(["inspect", "graph", "--json"], { cwd })).stdout,
			);
			expect(inspect.ok).toBe(true);
			expect(inspect.data.mode).toBe("graph");
			expect(inspect.data.found).toBe(true);

			const nodeIds = inspect.data.graph.nodes.map(
				(node: { id: string }) => node.id,
			);
			expect(nodeIds).toContain(`bindle:${inspect.data.deploymentId}`);
			expect(nodeIds).toContain("resource:service");
			expect(nodeIds).toContain("resource:sessions");
			expect(
				inspect.data.graph.nodes.some(
					(node: { kind: string }) => node.kind === "yard",
				),
			).toBe(true);

			// SAFETY: assertion required at this I/O or test boundary.
			const edges = inspect.data.graph.edges as Array<{
				from: string;
				to: string;
				kind: string;
			}>;
			expect(
				edges.some(
					(edge) =>
						edge.kind === "binding" &&
						edge.from === "resource:service" &&
						edge.to === "resource:sessions",
				),
			).toBe(true);
			expect(
				edges.filter(
					(edge) => edge.kind === "placement" && edge.to.startsWith("yard:"),
				).length,
			).toBeGreaterThanOrEqual(2);

			// SAFETY: assertion required at this I/O or test boundary.
			for (const node of inspect.data.graph.nodes as Array<{
				kind: string;
				lifecycle?: string;
			}>) {
				if (node.kind === "resource") {
					expect(node.lifecycle).toBe("provisioned");
				}
			}
		});
	});

	it("reports no graph history for a project that has never deployed", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			// SAFETY: assertion required at this I/O or test boundary.
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });

			const inspect = envelope(
				(await cli.run(["inspect", "graph", "--json"], { cwd })).stdout,
			);
			expect(inspect.ok).toBe(true);
			expect(inspect.status).toBe("no_history");
			expect(inspect.data.mode).toBe("graph");
			expect(inspect.data.found).toBe(false);
		});
	});

	it("reports no history for a project that has never deployed", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			// SAFETY: assertion required at this I/O or test boundary.
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });

			const inspect = envelope(
				(await cli.run(["inspect", "--json"], { cwd })).stdout,
			);
			expect(inspect.ok).toBe(true);
			expect(inspect.status).toBe("no_history");
			expect(inspect.data.found).toBe(false);
		});
	});

	it("renders the running local deployment that `hobo up` recorded in the project", async () => {
		await withProject(async (cwd) => {
			const cli = createComposedHoboCli();
			await mkdir(path.join(cwd, ".hobo"));
			await writeFile(
				path.join(cwd, ".hobo", "local-deployment.json"),
				JSON.stringify({
					schemaVersion: LOCAL_DEPLOYMENT_SCHEMA,
					projectDir: path.resolve(cwd),
					pid: process.pid,
					primaryUrl: "http://127.0.0.1:39219",
					controlUrl: "http://127.0.0.1:39220/lease/lease-1",
					leaseId: "lease-1",
					startedAt: "2026-12-19T00:00:00.000Z",
					bindleName: "hello-bindle",
					componentHost: "local",
					brokerId: "broker:local/vm",
					campId: "yard:local/camp:dev",
					providerId: "@hobo/provider-local-host",
					port: 39219,
					probeStatus: 200,
				}),
			);

			const inspect = envelope(
				(await cli.run(["inspect", "--json"], { cwd })).stdout,
			);
			expect(inspect.ok).toBe(true);
			expect(inspect.status).toBe("deployed");
			expect(inspect.data).toMatchObject({
				found: true,
				mode: "local",
				deploymentStatus: "deployed",
				bindleName: "hello-bindle",
				primaryUrl: "http://127.0.0.1:39219",
				providerId: "@hobo/provider-local-host",
				campId: "yard:local/camp:dev",
				startedAt: "2026-12-19T00:00:00.000Z",
			});
		});
	});

	it("reports unavailable when no runtime is wired", async () => {
		const result = await createInspectCommand().run({
			// SAFETY: assertion required at this I/O or test boundary.
			context: { cwd: "/tmp", projectDir: "/tmp" } as CliContext,
			// SAFETY: assertion required at this I/O or test boundary.
			flags: { cwd: "/tmp" } as never,
			args: [],
			verb: "inspect",
			emitProgress: () => {},
		});
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_NO_RUNTIME");
	});
});
