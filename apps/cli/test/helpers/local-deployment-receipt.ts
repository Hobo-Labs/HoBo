import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { onTestFinished } from "vitest";
import { z } from "zod";
import { LOCAL_DEPLOYMENT_SCHEMA } from "../../src/local-deployment.js";

export const RUNNING_LOCAL_DEPLOYMENT = {
	primaryUrl: "http://127.0.0.1:39219",
	bindleName: "hello-bindle",
	providerId: "@hobo/provider-local-host",
	campId: "yard:local/camp:dev",
	startedAt: "2026-12-19T00:00:00.000Z",
};

export async function writeRunningLocalDeployment(
	projectDir: string,
	quarantine?: { reason: string; commands: string[] },
): Promise<void> {
	const identity = {
		leaseId: "lease-1",
		pid: process.pid,
		primaryUrl: RUNNING_LOCAL_DEPLOYMENT.primaryUrl,
		projectDir: path.resolve(projectDir),
	};
	const lease = createServer((_request, response) => {
		response
			.writeHead(quarantine ? 503 : 200)
			.end(JSON.stringify(quarantine ? { quarantine } : identity));
	});
	onTestFinished(() => {
		lease.closeAllConnections();
		lease.close();
	});
	lease.listen(0, "127.0.0.1");
	await once(lease, "listening");
	const { port } = z.object({ port: z.number() }).parse(lease.address());
	const hobo = path.join(projectDir, ".hobo");
	await mkdir(hobo, { recursive: true });
	await writeFile(path.join(hobo, "local-deployment.token"), "token");
	await writeFile(
		path.join(hobo, "local-deployment.json"),
		JSON.stringify({
			...RUNNING_LOCAL_DEPLOYMENT,
			...identity,
			schemaVersion: LOCAL_DEPLOYMENT_SCHEMA,
			controlUrl: `http://127.0.0.1:${port}/lease/lease-1`,
			componentHost: "local",
			brokerId: "broker:local/vm",
			port: 39219,
			probeStatus: 200,
		}),
	);
}
