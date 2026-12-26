import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	createComposedHoboCli,
	createDefaultYardRuntime,
	createStatusCommand,
} from "../src/index.js";
import type { JsonObject } from "../src/json.js";
import {
	RUNNING_LOCAL_DEPLOYMENT,
	writeRunningLocalDeployment,
} from "./helpers/local-deployment-receipt.js";
import { runInput } from "./support/cd-fakes.js";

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

async function withProject(
	callback: (cwd: string) => Promise<void>,
): Promise<void> {
	const dir = await mkdtemp(path.join(tmpdir(), "hobo-status-"));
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

describe("hobo status", () => {
	it("follows the app from never deployed, to deployed, to torn down", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			const cli = createComposedHoboCli({ yardRuntime: runtime });
			const status = async () =>
				envelope((await cli.run(["status", "--json"], { cwd })).stdout);

			expect(await status()).toMatchObject({
				ok: true,
				status: "not_deployed",
				data: { live: [], deployments: [] },
			});
			await cli.run(["up", "--json"], { cwd });
			expect(await status()).toMatchObject({
				ok: true,
				status: "deployed",
				data: {
					deployments: [
						{
							mode: "yard",
							live: true,
							resources: { service: "provisioned", sessions: "provisioned" },
						},
					],
				},
			});
			await cli.run(
				["down", "--json", "--recovery", "sessions=waiver:fixture"],
				{ cwd },
			);
			const after = await status();
			expect(after.status).not.toBe("deployed");
			expect(after.data.live).toEqual([]);
		});
	});

	it("names the address of a running local deployment", async () => {
		await withProject(async (cwd) => {
			await writeRunningLocalDeployment(cwd);
			const { stdout } = await createComposedHoboCli().run(["status"], { cwd });
			expect(stdout).toContain(
				`running locally at ${RUNNING_LOCAL_DEPLOYMENT.primaryUrl}`,
			);
		});
	});

	it("reports an unreadable record instead of calling the app not deployed", async () => {
		const result = await createStatusCommand({
			sources: {
				yard: async () => {
					throw new Error("disk full");
				},
				local: async () => undefined,
				alive: () => false,
			},
		}).run(runInput([], {}, "status"));
		expect(result).toMatchObject({
			ok: false,
			status: "unknown",
			code: "HOBO_STATUS_UNREADABLE",
			data: { unreadable: [{ mode: "yard", reason: "disk full" }] },
		});
	});
});
