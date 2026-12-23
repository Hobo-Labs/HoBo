import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, toJson } from "@bufbuild/protobuf";
import { afterEach, describe, expect, it } from "vitest";
import { LocalDeploymentReceiptSchema } from "../src/_generated/composition_pb.js";
import { isJsonString } from "../src/json.js";
import {
	clearLocalDeployment,
	LOCAL_DEPLOYMENT_SCHEMA,
	readLocalDeployment,
	startLocalDeployment,
	stopLocalDeploymentLease,
} from "../src/local-deployment.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function recorded(
	changes: Partial<{
		pid: number;
		controlUrl: string;
		projectDir: string;
	}> = {},
) {
	const projectDir = await mkdtemp(join(tmpdir(), "hobo-local-receipt-"));
	cleanups.push(() => rm(projectDir, { recursive: true, force: true }));
	const receipt = create(LocalDeploymentReceiptSchema, {
		schemaVersion: LOCAL_DEPLOYMENT_SCHEMA,
		projectDir,
		hoboHome: join(projectDir, "home"),
		pid: process.pid,
		primaryUrl: "http://127.0.0.1:4000/",
		controlUrl: "http://127.0.0.1:1/lease/lease-1",
		leaseId: "lease-1",
		startedAt: "2026-12-01T00:00:00.000Z",
		bindleName: "app",
		...changes,
	});
	await mkdir(join(projectDir, ".hobo"));
	await writeFile(
		join(projectDir, ".hobo", "local-deployment.token"),
		"control-token",
	);
	const store = (value: typeof receipt) =>
		writeFile(
			join(projectDir, ".hobo", "local-deployment.json"),
			JSON.stringify(toJson(LocalDeploymentReceiptSchema, value)),
		);
	await store(receipt);
	return { projectDir, receipt, store };
}

describe("a recorded local deployment", () => {
	it("is refused when its receipt could send the control token elsewhere", async () => {
		const { projectDir, receipt, store } = await recorded();
		expect(await readLocalDeployment(projectDir)).toEqual(receipt);
		for (const changed of [
			{ schemaVersion: "hobo.local-deployment/v0" },
			{ projectDir: tmpdir() },
			{ leaseId: "" },
			{ pid: 0 },
			...[
				"https://127.0.0.1:1/lease/lease-1",
				"http://localhost:1/lease/lease-1",
				"http://127.0.0.1:1/lease/other",
				"http://user:word@127.0.0.1:1/lease/lease-1",
				"http://127.0.0.1:1/lease/lease-1?to=elsewhere",
				"http://127.0.0.1:1/lease/lease-1#fragment",
			].map((controlUrl) => ({ controlUrl })),
		]) {
			await store({ ...receipt, ...changed });
			await expect(
				readLocalDeployment(projectDir),
				JSON.stringify(changed),
			).rejects.toThrow("Invalid local deployment receipt");
		}
	});

	it("is cleared once its process has exited, and only under its own lease", async () => {
		const { pid } = spawnSync(process.execPath, ["--version"]);
		const { projectDir, receipt } = await recorded({ pid });
		await stopLocalDeploymentLease(projectDir, "lease-2");
		await clearLocalDeployment({ ...receipt, leaseId: "lease-2" }, "stopped");
		expect(await readLocalDeployment(projectDir)).toEqual(receipt);
		await stopLocalDeploymentLease(projectDir, receipt.leaseId);
		expect(await readLocalDeployment(projectDir)).toBeUndefined();
		expect(await readdir(join(projectDir, ".hobo"))).not.toContain(
			"local-deployment.token",
		);
	});

	it("is kept while its process runs, even when another program answers its port", async () => {
		const server = createServer((_request, response) =>
			response.end(JSON.stringify({ leaseId: "lease-1", pid: 1 })),
		);
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		cleanups.push(
			() => new Promise<void>((done) => server.close(() => done())),
		);
		const address = server.address();
		if (address === null || isJsonString(address)) throw new Error("no port");
		const { projectDir, receipt } = await recorded({
			controlUrl: `http://127.0.0.1:${address.port}/lease/lease-1`,
		});
		await expect(
			stopLocalDeploymentLease(projectDir, receipt.leaseId),
		).rejects.toThrow("did not match its receipt");
		expect(await readLocalDeployment(projectDir)).toEqual(receipt);
	});

	it("starts no container without a complete approval", async () => {
		const { projectDir, receipt } = await recorded();
		const digest = `sha256:${"a".repeat(64)}`;
		const approved = {
			projectDir,
			hoboHome: receipt.hoboHome,
			componentHost: "oci",
			bindleName: "app",
			brokerId: "",
			campId: "",
			providerId: "",
			port: 0,
			ttlSeconds: 0,
			expectedContentFingerprint: digest,
			localContainerDigest: digest,
			localContainerSecrets: {},
		};
		for (const { missing, ...changes } of [
			{ missing: "digest", localContainerDigest: undefined },
			{ missing: "digest form", localContainerDigest: "latest" },
			{ missing: "host", componentHost: "local" },
			{ missing: "fingerprint", expectedContentFingerprint: undefined },
			{ missing: "secrets", localContainerSecrets: undefined },
		])
			await expect(
				startLocalDeployment({ ...approved, ...changes }),
				missing,
			).rejects.toThrow("Invalid local container deployment approval");
	});
});
