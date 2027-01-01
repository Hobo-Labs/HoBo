import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { scopeForOwnerProject } from "@hobo/ci-cli";
import type { CliContext } from "@hobo/commands";
import { createBoundaryContract } from "@hobo/contracts";
import { repoPath } from "@hobo/repo-root";
import { describe, expect, it, vi } from "vitest";
import { checkRelayDeployment } from "../src/ci-relay-preflight.js";
import { createComposedHoboCli } from "../src/cli.js";
import { createCanDeployCommand } from "../src/index.js";
import { withProviderHost } from "../src/mcp-provider-host.js";
import { composeHoboMcp } from "../src/mcp-serve.js";
import { localOperatorAuth } from "../src/mcp-stdio.js";
import { ownerWriteGuard } from "../src/owner-write-guard.js";
import { supportsOwnerGuard } from "./support/owner-guard-support.js";
import { syntheticRelayBinding } from "./support/owner-store-stand-in.js";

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
	writeManifest = true,
): Promise<void> {
	const dir = await mkdtemp(path.join(tmpdir(), "hobo-cando-"));
	if (writeManifest) {
		await writeFile(
			path.join(dir, "hobo.bindle.json"),
			`${JSON.stringify(HELLO_BINDLE, null, 2)}\n`,
		);
	}
	try {
		await callback(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

function runInput(cwd: string) {
	return {
		context: { cwd, projectDir: cwd } as CliContext,
		flags: { cwd } as never,
		args: [] as readonly string[],
		verb: "can-deploy",
		emitProgress: () => {},
	};
}

it("requires production configuration on the actual relay Bindle before reporting compatibility", async () => {
	const input = runInput(repoPath(import.meta.url, "apps/relay"));
	const noSession = await createComposedHoboCli().run([
		"can-deploy",
		"--cwd",
		input.context.cwd,
		"--json",
	]);
	expect(JSON.parse(noSession.stdout)).toMatchObject({
		ok: false,
		code: "HOBO_CI_SECRET_STORE_SESSION_REQUIRED",
	});
	let ready = false;
	let connected = false;
	const command = createCanDeployCommand({
		checkConfiguration: (cwd) =>
			checkRelayDeployment(
				cwd,
				() => ({
					read: async () => syntheticRelayBinding(),
					write: async () => {
						throw new Error("unexpected write");
					},
					inspectRelay: async () => ({
						missing: ready ? [] : ["HOBO_CI_CONFIG_JSON"],
						invalid: [],
					}),
				}),
				() =>
					connected
						? { resolve: async () => ({ token: "synthetic-token" }) }
						: undefined,
			),
	});
	expect(await command.run(input)).toMatchObject({
		ok: false,
		code: "HOBO_CI_RELAY_CONFIG_INCOMPLETE",
	});
	ready = true;
	expect(await command.run(input)).toMatchObject({
		ok: false,
		code: "HOBO_CI_SECRET_STORE_SESSION_REQUIRED",
	});
	connected = true;
	expect(await command.run(input)).toMatchObject({
		ok: true,
		code: "HOBO_CAN_DEPLOY",
	});
});
it.skipIf(!supportsOwnerGuard())(
	"keeps a missing receipt actionable across relay checks and deployment planning",
	async () => {
		const cwd = repoPath(import.meta.url, "apps/relay");
		const home = await mkdtemp(path.join(tmpdir(), "hobo-relay-check-"));
		vi.stubEnv("XDG_STATE_HOME", home);
		vi.stubEnv("XDG_CONFIG_HOME", home);
		const ownerSignIn = vi.fn(async () => {
			throw new Error("unexpected sign-in");
		});
		const output = new PassThrough();
		const guard = ownerWriteGuard(scopeForOwnerProject("ci", cwd), cwd);
		guard.markUncertain();
		const host = composeHoboMcp({
			projectDir: cwd,
			output,
			remote: true,
			ownerSignIn,
		});
		try {
			const auth = localOperatorAuth({ HOBO_MCP_TOOLS: "can-deploy,ci" });
			const args = [
				"deploy",
				"--ref",
				"main",
				"--sha",
				"1".repeat(40),
				"--target",
				"preview",
				"--provision",
				"--wait",
			];
			const check = () => host.server.callTool("can-deploy", { cwd }, auth);
			const deploy = (...extra: string[]) =>
				host.server.callTool("ci", { cwd, args: [...args, ...extra] }, auth);
			const checks = [await check(), await deploy("--dry-run"), await deploy()];
			for (const check of checks) {
				expect.soft(check.output).toMatchObject({
					ok: false,
					code: "HOBO_CI_STORE_OPERATION_UNCERTAIN",
					message: expect.stringContaining("Keep the saved sign-in"),
					data: {
						status: "receipt-missing",
						action: "reconcile-store-operation",
					},
				});
			}
			const discover = vi.fn(async () => []);
			const prompt = vi.fn(async () => undefined);
			const independent = await withProviderHost(
				{ projectDir: cwd, discover },
				prompt,
				undefined,
				async () => [await check(), await deploy()],
				async () => undefined,
			);
			for (const result of independent)
				expect(result.output).toMatchObject({
					code: "HOBO_PROVIDER_UNAVAILABLE",
				});
			expect(discover).toHaveBeenCalledTimes(2);
			expect(prompt).not.toHaveBeenCalled();
			expect(ownerSignIn).not.toHaveBeenCalled();
			expect(output.readableLength).toBe(0);
			expect(() => guard.assertClear()).toThrow(/uncertain outcome/u);
		} finally {
			await host.close();
			vi.unstubAllEnvs();
			await rm(home, { recursive: true, force: true });
		}
	},
);

const CHANNEL = "orders.http";
const deployed = createBoundaryContract({
	id: "orders",
	version: "1.0.0",
	edge: {
		kind: "event",
		producer: "orders-api@1.0.0",
		consumer: "worker@1.0.0",
		channel: CHANNEL,
		operation: "order.created",
	},
	requiredLayout: {
		format: "json-schema",
		requiredFields: ["id", "tenantId"],
		providedFields: ["id", "tenantId"],
	},
});
const breakingCandidate = createBoundaryContract({
	id: "orders",
	version: "2.0.0",
	edge: {
		kind: "event",
		producer: "orders-api@2.0.0",
		consumer: "worker@1.0.0",
		channel: CHANNEL,
		operation: "order.created",
	},
	requiredLayout: {
		format: "json-schema",
		requiredFields: ["id"],
		providedFields: ["id"],
	},
});

describe("createCanDeployCommand", () => {
	it("is compatible by construction when no contracts are declared", async () => {
		await withProject(async (cwd) => {
			const result = await createCanDeployCommand().run(runInput(cwd));
			expect(result.code).not.toBe("HOBO_CLI_STUB");
			expect(result.ok).toBe(true);
			expect(result.status).toBe("compatible");
			expect(result.data).toMatchObject({ compatible: true });
		});
	});

	it("introducing a new channel (no prior consumer) is compatible", async () => {
		await withProject(async (cwd) => {
			const result = await createCanDeployCommand({
				candidateContracts: [deployed],
			}).run(runInput(cwd));
			expect(result.ok).toBe(true);
			expect(result.status).toBe("compatible");
		});
	});

	it("detects a breaking producer change against the deployed contract", async () => {
		await withProject(async (cwd) => {
			const result = await createCanDeployCommand({
				deployedContracts: [deployed],
				candidateContracts: [breakingCandidate],
			}).run(runInput(cwd));

			expect(result.ok).toBe(false);
			expect(result.status).toBe("breaking");
			expect(result.code).toBe("HOBO_CANNOT_DEPLOY");
			expect(
				(result.data as { reasons: unknown[] }).reasons.length,
			).toBeGreaterThan(0);
			expect(Array.isArray(result.remediation)).toBe(true);
		});
	});

	it("errors when there is no Bindle", async () => {
		await withProject(async (cwd) => {
			const result = await createCanDeployCommand().run(runInput(cwd));
			expect(result.ok).toBe(false);
			expect(result.code).toBe("HOBO_NO_BINDLE");
		}, false);
	});
});
