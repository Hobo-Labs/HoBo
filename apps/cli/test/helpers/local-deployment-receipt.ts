import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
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
): Promise<void> {
	await mkdir(path.join(projectDir, ".hobo"), { recursive: true });
	await writeFile(
		path.join(projectDir, ".hobo", "local-deployment.json"),
		JSON.stringify({
			...RUNNING_LOCAL_DEPLOYMENT,
			schemaVersion: LOCAL_DEPLOYMENT_SCHEMA,
			projectDir: path.resolve(projectDir),
			pid: process.pid,
			controlUrl: "http://127.0.0.1:39220/lease/lease-1",
			leaseId: "lease-1",
			componentHost: "local",
			brokerId: "broker:local/vm",
			port: 39219,
			probeStatus: 200,
		}),
	);
}
