import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeLocalEventStore } from "@hobo-labs/platform-sdk/runtimes/local";
import { expect, it, vi } from "vitest";
import { isJsonString } from "../src/json.js";
import { credentialProofs } from "../src/local-container-credentials.js";
import { LocalContainerQuarantineError } from "../src/local-container-engine.js";
import type { InterruptedStartCleanup } from "../src/local-containers.js";
import {
	createLocalDeploymentDownCommand,
	LOCAL_DEPLOYMENT_SCHEMA,
	LocalDeploymentUnhealthy,
	readLocalDeployment,
	retainedExpiry,
	startLocalDeployment,
	stopLocalDeploymentLease,
} from "../src/local-deployment.js";
import { fingerprintLocalDeployment } from "../src/local-deployment-fingerprint.js";
import { acquireLocalDeploymentLock } from "../src/local-deployment-lock.js";
import { LocalDeploymentAccessDenied } from "../src/project-ownership.js";

it.each([
	["rotation", { rotating: true, unchanged: false }],
	["restart of an unchanged project", { rotating: false, unchanged: true }],
])(
	"keeps the original expiry through a %s and refuses once it has passed",
	(_name, reason) => {
		const previous = "2026-12-23T12:00:00.000Z";
		const lease = { previous, requestedSeconds: 0, ...reason };
		const at = Date.parse(previous);
		expect(retainedExpiry(lease, at - 480_000)).toBe(previous);
		for (const now of [at - 479_999, at])
			expect(() => retainedExpiry(lease, now)).toThrow("Add --anonymous");
		expect(
			retainedExpiry({ ...lease, requestedSeconds: 60 }, at),
		).toBeUndefined();
		expect(retainedExpiry({ ...lease, previous: "" }, at)).toBeUndefined();
		expect(
			retainedExpiry({ ...lease, rotating: false, unchanged: false }, at),
		).toBeUndefined();
	},
);

it("reuses only a healthy matching local container lease and permits shutdown while unhealthy", async () => {
	const projectDir = await mkdtemp(join(tmpdir(), "hobo-container-lease-"));
	const hoboHome = join(projectDir, "home");
	const digest = `sha256:${"a".repeat(64)}`;
	const identity = {
		leaseId: "fixture-lease",
		pid: process.pid,
		projectDir,
		primaryUrl: "http://127.0.0.1:8080",
	};
	const path = `/lease/${identity.leaseId}`;
	const running = { ACCESS: "a".repeat(64), VAULT: "b".repeat(64) };
	let reported: string | undefined;
	let credentials: Record<string, string> | undefined;
	let healthy = true;
	let quarantine: { reason: string; commands: string[] } | undefined;
	let stopped = false;
	const rotate = vi.fn(async () => ({ ACCESS: "d".repeat(64) }));
	const control = createServer((request, response) => {
		if (request.headers.authorization !== "Bearer fixture-token") {
			response.writeHead(401).end();
			return;
		}
		if (request.method === "POST" && request.url === `${path}/shutdown`) {
			if (quarantine) {
				response.writeHead(500).end(JSON.stringify({ quarantine }));
				return;
			}
			stopped = true;
			response.end(JSON.stringify(identity));
			return;
		}
		if (
			request.method !== "GET" ||
			request.url !== path ||
			request.headers["x-hobo-local-container-digest"] !== digest
		) {
			response.writeHead(400).end();
			return;
		}
		if (!healthy) {
			response.writeHead(503).end(JSON.stringify({ quarantine }));
			return;
		}
		response.end(
			JSON.stringify({
				...identity,
				localContainerDigest: reported,
				credentials,
			}),
		);
	});
	try {
		control.listen(0, "127.0.0.1");
		await once(control, "listening");
		const address = control.address();
		if (!address || isJsonString(address))
			throw new Error("Missing fixture address");
		const dir = join(projectDir, ".hobo");
		await mkdir(dir);
		const contentFingerprint = await fingerprintLocalDeployment(
			projectDir,
			hoboHome,
		);
		const bindings = {
			hoboHome,
			componentHost: "oci",
			bindleName: "sample",
			brokerId: "broker:local",
			campId: "camp:local",
			providerId: "@hobo/provider-local-host",
			port: 8080,
		};
		await writeFile(join(dir, "local-deployment.token"), "fixture-token", {
			mode: 0o600,
		});
		await writeFile(
			join(dir, "local-deployment.json"),
			JSON.stringify({
				...identity,
				...bindings,
				schemaVersion: LOCAL_DEPLOYMENT_SCHEMA,
				controlUrl: `http://127.0.0.1:${address.port}${path}`,
				contentFingerprint,
				resources: [
					{ kind: "container", name: "db", origin: "created" },
					{ kind: "volume", name: "hobo-sample_data", origin: "adopted" },
					{ kind: "volume", name: "hobo-sample_cache", origin: "created" },
				],
			}),
		);
		const phases: string[] = [];
		const start = (
			localContainerSecrets: Record<string, string> = running,
			rotateLocalContainerAccess?: typeof rotate,
			credentialsCurrent = async (leaseId: string | null) =>
				leaseId === identity.leaseId,
		) =>
			startLocalDeployment({
				onPhase: (phase) => phases.push(phase),
				...bindings,
				projectDir,
				ttlSeconds: 0,
				expectedContentFingerprint: contentFingerprint,
				localContainerDigest: digest,
				localContainerSecrets,
				localContainerAccess: "ACCESS",
				rotateLocalContainerAccess,
				credentialsCurrent,
			});
		await expect(start()).rejects.toThrow("Local container deployment changed");
		reported = `sha256:${"b".repeat(64)}`;
		await expect(start()).rejects.toThrow("Local container deployment changed");
		reported = digest;
		await expect(start()).resolves.toMatchObject({ reused: true });
		await expect(start(running, rotate)).rejects.toThrow(
			/earlier HoBo version .*left running/u,
		);
		credentials = credentialProofs("fixture-token", running);
		await expect(start()).resolves.toMatchObject({
			reused: true,
			receipt: identity,
		});
		expect(phases.splice(0)).toEqual([
			"Preparing",
			"Preparing",
			"Preparing",
			"Ready",
			"Preparing",
			"Preparing",
			"Ready",
		]);
		const store = createRuntimeLocalEventStore({
			dataDir: join(projectDir, "home/events"),
		});
		const down = (flags: { whatIf?: boolean; recovery?: string[] }) =>
			createLocalDeploymentDownCommand(
				store,
				undefined,
				undefined,
				async () => ["anonymous", "hobo-sample_data"],
			).run({
				args: [],
				verb: "down",
				flags,
				context: { cwd: projectDir, projectDir },
				emitProgress: () => undefined,
			});
		for (const flags of [{}, { whatIf: true }]) {
			const refused = await down({
				...flags,
				recovery: ["db=backup:postgres://owner:secret@db/app"],
			});
			expect(refused).toMatchObject({ ok: false, code: "HOBO_USAGE" });
			expect(JSON.stringify(refused)).not.toContain("secret");
			expect(stopped).toBe(false);
		}
		await expect(down({ whatIf: true })).resolves.toMatchObject({
			data: {
				wouldDestroy: ["sample"],
				wouldKeep: [
					{ name: "hobo-sample_data", origin: "adopted" },
					{ name: "hobo-sample_cache", origin: "created" },
					{ name: "anonymous", origin: "created" },
				],
			},
		});
		store.close();
		const changedVault = { ...running, VAULT: "c".repeat(64) };
		for (const rotation of [undefined, rotate])
			await expect(start(changedVault, rotation)).rejects.toThrow(
				/different VAULT .*left running/u,
			);
		healthy = false;
		await expect(start(running, rotate)).rejects.toThrow(
			LocalDeploymentUnhealthy,
		);
		healthy = true;
		expect(rotate).not.toHaveBeenCalled();
		rotate.mockRejectedValueOnce(new Error("not confirmed"));
		await expect(start(running, rotate)).rejects.toThrow("not confirmed");
		expect(stopped).toBe(false);
		const changedAccess = { ...running, ACCESS: "c".repeat(64) };
		for (const rotation of [undefined, rotate])
			await expect(
				start(changedAccess, rotation, async () => false),
			).rejects.toThrow("Another hobo command changed this deployment");
		expect(rotate).toHaveBeenCalledTimes(1);
		expect(stopped).toBe(false);
		await expect(
			start(running, undefined, async () => false),
		).resolves.toMatchObject({
			reused: true,
		});
		await expect(start(changedAccess)).rejects.toThrow(
			"Local container deployment failed",
		);
		expect(stopped).toBe(true);
		stopped = false;
		phases.length = 0;
		healthy = false;
		await expect(start()).rejects.toThrow(LocalDeploymentUnhealthy);
		quarantine = {
			reason: "Service db publishes different ports",
			commands: ["hobo down", "hobo up"],
		};
		await expect(start()).rejects.toThrow(
			/^Service db publishes different ports\. .*Run `hobo down`, then `hobo up`/u,
		);
		expect(phases).toEqual(["Preparing", "Preparing"]);
		rotate.mockClear();
		await expect(start(running, rotate)).rejects.toThrow(
			/^Service db publishes different ports\. .*Run `hobo down`, then `hobo up`/u,
		);
		expect(rotate).not.toHaveBeenCalled();
		await expect(
			stopLocalDeploymentLease(projectDir, identity.leaseId),
		).rejects.toThrow("Service db publishes different ports");
		expect(stopped).toBe(false);
		quarantine = undefined;
		await stopLocalDeploymentLease(projectDir, identity.leaseId);
		expect(stopped).toBe(true);
	} finally {
		control.closeAllConnections();
		control.close();
		await rm(projectDir, { recursive: true, force: true });
	}
});

it("keeps the lease of a killed worker until its containers are removed", async () => {
	const projectDir = await mkdtemp(join(tmpdir(), "hobo-container-lease-"));
	const hoboHome = join(projectDir, "home");
	const exited = spawnSync(process.execPath, ["--eval", ""]);
	try {
		await mkdir(join(projectDir, ".hobo"));
		const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
		await writeFile(
			join(projectDir, ".hobo/local-deployment.json"),
			JSON.stringify({
				schemaVersion: LOCAL_DEPLOYMENT_SCHEMA,
				expiresAt,
				leaseId: "killed",
				pid: exited.pid,
				projectDir,
				hoboHome,
				componentHost: "oci",
				primaryUrl: "http://127.0.0.1:8080",
				controlUrl: "http://127.0.0.1:9/lease/killed",
			}),
		);
		const stopContainers = vi.fn(async () => true);
		stopContainers.mockRejectedValueOnce(new Error("engine unavailable"));
		const stop = () =>
			stopLocalDeploymentLease(projectDir, "killed", stopContainers);
		await expect(stop()).rejects.toThrow("engine unavailable");
		expect(await readLocalDeployment(projectDir)).toBeDefined();
		stopContainers.mockRejectedValueOnce(new Error("engine unavailable"));
		await expect(
			startLocalDeployment(
				{
					projectDir,
					hoboHome: join(projectDir, "other"),
					componentHost: "oci",
					bindleName: "sample",
					brokerId: "broker:local",
					campId: "camp:local",
					providerId: "@hobo/provider-local-host",
					port: 8080,
					ttlSeconds: 0,
				},
				stopContainers,
			),
		).rejects.toThrow("engine unavailable");
		expect(await readLocalDeployment(projectDir)).toBeDefined();
		const rotate = vi.fn(async () => {
			throw new Error("not confirmed");
		});
		const contentFingerprint = await fingerprintLocalDeployment(
			projectDir,
			hoboHome,
		);
		const containersRemain = vi.fn(async () => true);
		const rotateStopped = () =>
			startLocalDeployment(
				{
					projectDir,
					hoboHome,
					componentHost: "oci",
					bindleName: "sample",
					brokerId: "broker:local",
					campId: "camp:local",
					providerId: "@hobo/provider-local-host",
					port: 8080,
					ttlSeconds: 0,
					expectedContentFingerprint: contentFingerprint,
					localContainerDigest: `sha256:${"a".repeat(64)}`,
					localContainerSecrets: { VAULT: "b".repeat(64) },
					localContainerAccess: "ACCESS",
					rotateLocalContainerAccess: rotate,
				},
				stopContainers,
				containersRemain,
			);
		await expect(rotateStopped()).rejects.toThrow("HoBo changed nothing");
		expect(rotate).not.toHaveBeenCalled();
		containersRemain.mockResolvedValue(false);
		await expect(rotateStopped()).rejects.toThrow("not confirmed");
		expect(await readLocalDeployment(projectDir)).toMatchObject({ expiresAt });
		await stop();
		expect(stopContainers).toHaveBeenLastCalledWith(projectDir, hoboHome);
		expect(await readLocalDeployment(projectDir)).toBeUndefined();
	} finally {
		await rm(projectDir, { recursive: true, force: true });
	}
});

it("removes containers from a start interrupted before its lease was recorded", async () => {
	const projectDir = await mkdtemp(join(tmpdir(), "hobo-container-lease-"));
	const store = createRuntimeLocalEventStore({
		dataDir: join(projectDir, "events"),
	});
	try {
		await mkdir(join(projectDir, ".hobo"));
		const stopInterrupted = vi.fn(
			async (
				_projectDir: string,
				_hoboHome: string,
			): Promise<InterruptedStartCleanup> => "removed",
		);
		const down = (whatIf: boolean) =>
			createLocalDeploymentDownCommand(store, undefined, stopInterrupted).run({
				args: [],
				verb: "down",
				flags: { whatIf },
				context: { cwd: projectDir, projectDir },
				emitProgress: () => undefined,
			});
		await expect(down(true)).resolves.toMatchObject({ status: "not_deployed" });
		expect(stopInterrupted).not.toHaveBeenCalled();
		await expect(down(false)).resolves.toMatchObject({ status: "destroyed" });
		expect(stopInterrupted.mock.calls[0]?.[0]).toBe(projectDir);
		await writeFile(
			join(projectDir, ".hobo/local-container-home.json"),
			JSON.stringify("/srv/hobo"),
		);
		stopInterrupted.mockResolvedValue("unconfirmed");
		await expect(down(false)).resolves.toMatchObject({
			ok: false,
			message: expect.stringMatching(/^Could not confirm.*again\.$/u),
		});
		expect(stopInterrupted).toHaveBeenLastCalledWith(projectDir, "/srv/hobo");
		stopInterrupted.mockRejectedValueOnce(
			new LocalContainerQuarantineError({
				reason: "Service db runs in a replaced container",
				commands: ["docker rm --force 333333333333", "hobo down"],
			}),
		);
		await expect(down(false)).resolves.toMatchObject({
			ok: false,
			code: "HOBO_LOCAL_CONTAINERS_QUARANTINED",
			remediation: ["Run `docker rm --force 333333333333`", "Run `hobo down`"],
		});
		stopInterrupted.mockRejectedValueOnce(new LocalDeploymentAccessDenied());
		await expect(down(false)).resolves.toMatchObject({
			ok: false,
			code: "HOBO_LOCAL_DEPLOYMENT_ACCESS_DENIED",
			remediation: [expect.stringContaining("account that ran `hobo up`")],
		});
		stopInterrupted.mockRejectedValueOnce(
			Object.assign(new Error("later failure"), { code: "EACCES" }),
		);
		await expect(down(false)).rejects.toThrow("later failure");
		stopInterrupted.mockResolvedValue("none");
		await expect(down(false)).resolves.toMatchObject({
			message:
				"No deployment is running for the account signed in to this project",
		});
		const release = acquireLocalDeploymentLock(join(projectDir, ".hobo"));
		await expect(down(false)).rejects.toThrow("Another hobo up operation");
		release();
	} finally {
		store.close();
		await rm(projectDir, { recursive: true, force: true });
	}
});
