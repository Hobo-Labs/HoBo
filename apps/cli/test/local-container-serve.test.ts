import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindle } from "@hobo/bindles";
import { afterEach, expect, it, vi } from "vitest";
import { initBareMetalYard } from "../src/bare-metal-yard.js";
import * as containerEngine from "../src/local-container-engine.js";
import {
	approvedLocalContainers,
	serveLocalContainers,
} from "../src/local-containers.js";
import {
	fingerprintLocalDeployment,
	materializeLocalDeploymentSnapshot,
} from "../src/local-deployment-fingerprint.js";

const roots: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const image = `sha256:${hash("web")}` as const;
const definition = bindle("private-service", (b) => ({
	web: b.container({
		image,
		endpoints: { http: { port: 8080, external: true } },
	}),
}));
const compose = JSON.stringify({
	services: {
		web: {
			image,
			pull_policy: "never",
			ports: ["127.0.0.1:8080:8080"],
			networks: ["entry"],
			healthcheck: {
				test: ["CMD", "ready"],
				interval: "5s",
				timeout: "2s",
				retries: 3,
			},
		},
	},
	networks: { entry: {} },
	volumes: {},
});

async function approvedProject({ yard = true } = {}) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "hobo-serve-")));
	roots.push(root);
	const projectDir = join(root, "project");
	const hoboHome = join(root, "home");
	const approvals = join(hoboHome, "local-containers");
	await mkdir(join(projectDir, "src"), { recursive: true });
	await mkdir(approvals, { recursive: true, mode: 0o700 });
	if (yard) initBareMetalYard({ hoboHome, componentHost: "local" });
	await writeFile(
		join(projectDir, "src", "bindle.ts"),
		`export default ${JSON.stringify(definition)};\n`,
	);
	await writeFile(join(projectDir, "local.compose.json"), compose);
	const policy = JSON.stringify({
		schemaVersion: "hobo.local-containers/v1",
		projectDir,
		composeSha256: hash(compose),
		images: { web: image },
		assets: {},
		files: {},
		secrets: {},
	});
	const approval = join(approvals, `${hash(projectDir)}.json`);
	await writeFile(approval, policy, { mode: 0o600 });
	const workloadDigest = await fingerprintLocalDeployment(projectDir, hoboHome);
	const executionProjectDir = await materializeLocalDeploymentSnapshot(
		projectDir,
		hoboHome,
		workloadDigest,
	);
	const input = {
		projectDir,
		hoboHome,
		digest: `sha256:${hash(policy)}`,
		executionProjectDir,
		workloadDigest,
		secrets: {},
	};
	return { input, approval };
}

function replaceEngine() {
	const engine = {
		primaryUrl: "http://127.0.0.1:8080",
		start: vi.fn(async () => ({ status: 200, body: "" })),
		close: vi.fn(async () => undefined),
		check: vi.fn(async () => true),
	};
	const create = vi
		.spyOn(containerEngine, "localContainerEngine")
		.mockReturnValue(engine);
	return { engine, create };
}

it("serves the approved snapshot and reports the stop once its containers are gone", async () => {
	const { input } = await approvedProject();
	const { engine, create } = replaceEngine();
	const served = await serveLocalContainers(input);
	expect(create).toHaveBeenCalledWith(
		expect.objectContaining({ digest: input.digest }),
		input.executionProjectDir,
		{},
		undefined,
		undefined,
	);
	expect(served).toMatchObject({
		bindleName: "private-service",
		componentHost: "oci",
		primaryUrl: engine.primaryUrl,
		probe: { status: 200 },
		exposedEndpoints: [{ resourceName: "web", port: 8080 }],
	});
	expect(Object.values(served.serviceDiscovery)).toEqual([engine.primaryUrl]);
	expect(await served.check()).toBe(true);
	let stopped = false;
	const waiting = served.waitUntilStopped().then(() => {
		stopped = true;
	});
	expect(stopped).toBe(false);
	await served.close();
	await waiting;
	expect(engine.close).toHaveBeenCalledOnce();
});

type Approved = Awaited<ReturnType<typeof approvedProject>>;

it.each<
	[string, (app: Approved) => Promise<Partial<Approved["input"]>>, RegExp]
>([
	[
		"another directory's snapshot",
		async ({ input }) => ({ executionProjectDir: input.projectDir }),
		/requires the approved snapshot/u,
	],
	[
		"a malformed workload digest",
		async () => ({ workloadDigest: "latest" }),
		/requires the approved snapshot/u,
	],
	[
		"another approval",
		async () => ({ digest: `sha256:${hash("other")}` }),
		/authority changed/u,
	],
	[
		"an altered snapshot",
		async ({ input }) => {
			await writeFile(join(input.executionProjectDir, "added.txt"), "added");
			return {};
		},
		/authority changed/u,
	],
])("starts no container for %s", async (_case, alter, reason) => {
	const app = await approvedProject();
	const { create } = replaceEngine();
	const changed = await alter(app);
	await expect(
		serveLocalContainers({ ...app.input, ...changed }),
	).rejects.toThrow(reason);
	expect(create).not.toHaveBeenCalled();
});

it("starts no container before local hosting is set up", async () => {
	const { input } = await approvedProject({ yard: false });
	const { create } = replaceEngine();
	await expect(serveLocalContainers(input)).rejects.toThrow(
		"No local hosting configuration",
	);
	expect(create).not.toHaveBeenCalled();
});

it("stays running when its containers cannot be removed", async () => {
	const { input } = await approvedProject();
	const { engine } = replaceEngine();
	engine.close.mockRejectedValueOnce(new Error("engine unavailable"));
	const served = await serveLocalContainers(input);
	await expect(served.close()).rejects.toThrow("engine unavailable");
	await served.close();
	await served.waitUntilStopped();
	expect(engine.close).toHaveBeenCalledTimes(2);
});

it("approves a Bindle only while its plan and local images match", async () => {
	const { input, approval } = await approvedProject();
	const verify = vi
		.spyOn(containerEngine, "verifyLocalImages")
		.mockResolvedValue();
	const { projectDir, hoboHome, workloadDigest } = input;
	const request = { projectDir, hoboHome, workloadDigest, definition };
	expect(await approvedLocalContainers(request)).toEqual({
		digest: input.digest,
	});
	expect(
		await approvedLocalContainers({ hoboHome, workloadDigest, definition }),
	).toBeUndefined();
	verify.mockRejectedValueOnce(new Error("Local image identity mismatch"));
	expect(await approvedLocalContainers(request)).toBeUndefined();
	await writeFile(approval, (await readFile(approval, "utf8")).toUpperCase());
	expect(await approvedLocalContainers(request)).toBeUndefined();
});
