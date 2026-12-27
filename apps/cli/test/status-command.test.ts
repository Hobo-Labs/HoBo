import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { LocalDeploymentReceiptSchema } from "../src/_generated/composition_pb.js";
import {
	createComposedHoboCli,
	createDefaultYardRuntime,
	createStatusCommand,
} from "../src/index.js";
import type { JsonObject } from "../src/json.js";
import { localDeploymentCondition } from "../src/local-deployment.js";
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

	it("reports the drift of a quarantined local deployment and how to recover", async () => {
		await withProject(async (cwd) => {
			await writeRunningLocalDeployment(cwd, {
				reason: "Network private has different isolation",
				commands: ["hobo down", "hobo up"],
			});
			const { stdout } = await createComposedHoboCli().run(
				["status", "--json"],
				{ cwd },
			);
			expect(JSON.parse(stdout)).toMatchObject({
				ok: false,
				status: "quarantined",
				code: "HOBO_LOCAL_CONTAINERS_QUARANTINED",
				message: expect.stringContaining(
					"Network private has different isolation",
				),
				remediation: ["Run `hobo down`", "Run `hobo up`"],
			});
		});
	});

	it.each([
		[true, "unsupervised", "HOBO_LOCAL_DEPLOYMENT_UNSUPERVISED", false],
		[false, "stopped", "HOBO_OK", true],
	] as const)(
		"with a dead worker and running containers %s reports %s",
		async (containersRun, status, code, ok) => {
			const receipt = create(LocalDeploymentReceiptSchema, {
				pid: 2 ** 31 - 1,
				componentHost: "oci",
				primaryUrl: RUNNING_LOCAL_DEPLOYMENT.primaryUrl,
			});
			const result = await createStatusCommand({
				sources: {
					yard: async () => undefined,
					local: async () => receipt,
					condition: () =>
						localDeploymentCondition(receipt, async () => containersRun),
				},
			}).run(runInput([], {}, "status"));
			expect(result).toMatchObject({ ok, status, code });
			if (containersRun) {
				expect(result.message).toContain("containers are still running");
				expect(result.message).not.toContain("running locally at");
			}
		},
	);

	it("reports an unreadable record instead of calling the app not deployed", async () => {
		const result = await createStatusCommand({
			sources: {
				yard: async () => {
					throw new Error("disk full");
				},
				local: async () => undefined,
				condition: async () => ({ state: "stopped" }),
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
