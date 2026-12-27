import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindle } from "@hobo/bindles";
import { parseArgv } from "@hobo/commands";
import { LOCAL_HOST_PROVIDER_ID } from "@hobo-labs/engine/matching/broker";
import { afterEach, expect, it, vi } from "vitest";
import { initBareMetalYard } from "../src/bare-metal-yard.js";
import {
	resolveBindlePlacement,
	resolveEmbeddedBindlePlacement,
} from "../src/broker-runtime.js";
import { createBrokerAwareUpCommand } from "../src/broker-up-command.js";
import { embeddedExecutionYard } from "../src/embedded-execution-yard.js";
import { LocalContainerQuarantineError } from "../src/local-container-engine.js";
import * as plans from "../src/local-container-plan.js";
import * as containers from "../src/local-containers.js";
import { LocalDeploymentUnhealthy } from "../src/local-deployment.js";
import * as trials from "../src/local-trial.js";

const homes: string[] = [];
const workloadDigest = `sha256:${"1".repeat(64)}` as const;
const approval = { digest: `sha256:${"2".repeat(64)}` } as const;
const image = `sha256:${"3".repeat(64)}`;
const definition = bindle("private-app", (b) => {
	const db = b.container({ image });
	const web = b
		.container({ image, endpoints: { http: { port: 8080, external: true } } })
		.withReference(db);
	return { db, web };
});

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(
		homes.splice(0).map((home) => rm(home, { recursive: true, force: true })),
	);
});

async function fixture() {
	const hoboHome = await mkdtemp(join(tmpdir(), "hobo-containers-"));
	homes.push(hoboHome);
	initBareMetalYard({ hoboHome, componentHost: "local" });
	return {
		definition,
		hoboHome,
		projectDir: join(hoboHome, "application"),
		workloadDigest,
	};
}

it("binds a separate local OCI proof to the approved plan and snapshot", async () => {
	const options = await fixture();
	const approve = vi
		.spyOn(containers, "approvedLocalContainers")
		.mockResolvedValue(approval);
	const result = await resolveEmbeddedBindlePlacement(options);
	expect(result.outcome, result.message).toBe("resolved");
	expect(result.componentHost).toBe("oci");
	expect(result.providerId).toBe(LOCAL_HOST_PROVIDER_ID);
	expect(result.workloadDigest).toBe(workloadDigest);
	expect(result.localContainerDigest).toBe(approval.digest);
	expect(result.requiredRuntimes).toEqual(["oci"]);
	expect(result.resolution.receipt?.placements).toHaveLength(2);
	expect(result.yardPlacement?.localHostingProof).toMatchObject({
		effect: "allow",
		obligationsSatisfied: true,
		liabilityBoundMicros: 0,
		evidenceRef: `embedded-local-containers:${approval.digest}`,
	});
	expect(approve).toHaveBeenCalledWith(options);
	const ordinary = await resolveEmbeddedBindlePlacement({
		...options,
		definition: bindle("web", (b) => ({ web: b.web() })),
	});
	expect(ordinary.outcome).toBe("resolved");
	expect(ordinary.localContainerDigest).toBeUndefined();
	expect(ordinary.yardPlacement?.localHostingProof?.policyHash).not.toBe(
		result.yardPlacement?.localHostingProof?.policyHash,
	);
});

it("never substitutes OCI approval for explicit placement or incomplete local inputs", async () => {
	const options = await fixture();
	const approve = vi
		.spyOn(containers, "approvedLocalContainers")
		.mockResolvedValue(approval);
	const { projectDir, workloadDigest: digest, ...rest } = options;
	const explicit = await resolveBindlePlacement({
		...options,
		yard: embeddedExecutionYard("local", "local"),
	});
	expect(explicit.outcome).toBe("rejected");
	for (const request of [
		{ ...rest, projectDir },
		{ ...rest, workloadDigest: digest },
		{
			...options,
			definition: bindle("mixed", (b) => ({
				api: b.api(),
				db: b.container({ image }),
			})),
		},
		{
			...options,
			definition: bindle("mixed", { runtimes: ["wasm"] }, (b) => ({
				db: b.container({ image }),
			})),
		},
		{
			...options,
			definition: bindle("declared", { runtimes: ["oci"] }, (b) => ({
				api: b.api(),
			})),
		},
	]) {
		const result = await resolveEmbeddedBindlePlacement(request);
		expect(result.outcome).toBe("rejected");
	}
	expect(approve).not.toHaveBeenCalled();
});

it("refuses every missing or changed authorization at entry, approval and handoff", async () => {
	const options = await fixture();
	const approve = vi.spyOn(containers, "approvedLocalContainers");
	for (const at of [1, 2, 3]) {
		for (const invalid of [undefined, { digest: workloadDigest }]) {
			if (at === 1 && invalid) continue;
			let calls = 0;
			approve.mockImplementation(async () =>
				++calls === at ? invalid : approval,
			);
			const result = await resolveEmbeddedBindlePlacement(options);
			expect(calls).toBeGreaterThanOrEqual(at);
			expect(result.outcome).toBe("rejected");
			expect(result.localContainerDigest).toBeUndefined();
			expect(result.yardPlacement).toBeUndefined();
		}
	}
});

it("refuses a changed Bindle graph even if an owner approval digest remains unchanged", async () => {
	const options = await fixture();
	const approve = vi.spyOn(containers, "approvedLocalContainers");
	for (const phase of [2, 3]) {
		let checks = 0;
		const mutable = { ...definition };
		approve.mockImplementation(async () => {
			if (++checks === phase) mutable.name = "replaced";
			return approval;
		});
		const result = await resolveEmbeddedBindlePlacement({
			...options,
			definition: mutable,
		});
		expect(checks).toBeGreaterThanOrEqual(phase);
		expect(result.outcome).toBe("rejected");
	}
});

it("captures the source binding before awaiting the owner policy", async () => {
	const options = await fixture();
	vi.spyOn(containers, "approvedLocalContainers").mockImplementation(
		async () => {
			Object.assign(options, {
				workloadDigest: approval.digest,
				definition: bindle("other", (b) => ({ db: b.container({ image }) })),
			});
			return approval;
		},
	);
	const result = await resolveEmbeddedBindlePlacement(options);
	expect(result.outcome).toBe("resolved");
	expect(result.workloadDigest).toBe(workloadDigest);
	expect(result.resolution.receipt?.placements).toHaveLength(2);
});

const ready = {
	plan: { projectName: "hobo-sample", resources: [], blockers: [] },
	inventory: {
		platform: "linux/amd64",
		engineVersion: "29.0.0",
		freeDiskMib: 1,
		port: { number: 8080, available: false },
		firewall: { state: "enabled" as const, backend: "iptables" },
		outboundNetworks: [],
	},
};

async function upFixture(startLocalDeployment = vi.fn()) {
	const { projectDir, hoboHome } = await fixture();
	await mkdir(join(projectDir, "src"), { recursive: true });
	await writeFile(
		join(projectDir, "src/bindle.mjs"),
		`export default ${JSON.stringify({
			name: "private-app",
			resources: definition.resources,
			edges: definition.edges,
			requirements: definition.requirements,
		})};`,
	);
	const up = async () => {
		const parsed = parseArgv(["up", "--home", hoboHome], { cwd: projectDir });
		return createBrokerAwareUpCommand({
			env: {},
			persistentLocal: true,
			startLocalDeployment,
		}).run({
			context: {
				cwd: projectDir,
				projectDir,
				identity: null,
				clients: { readApi: "local", runtime: "local" },
			},
			flags: { ...parsed.flags },
			args: parsed.args,
			verb: "up",
			emitProgress: () => {},
		});
	};
	return { projectDir, up };
}

it("stops before credentials or containers exist when the host is not ready", async () => {
	const start = vi.fn();
	const { up } = await upFixture(start);
	vi.spyOn(containers, "approvedLocalContainers").mockResolvedValue(approval);
	const blocked = {
		plan: {
			projectName: "hobo-sample",
			resources: [],
			blockers: [
				{ id: "port-in-use" as const, instruction: "Free port 8080." },
				{ id: "insufficient-disk" as const, instruction: "Free 10 MiB more." },
			],
		},
		inventory: ready.inventory,
	};
	vi.spyOn(containers, "inspectLocalDestination").mockResolvedValue(blocked);
	const secrets = vi.spyOn(containers, "resolveLocalContainerSecrets");
	const result = await up();
	expect(result).toMatchObject({
		ok: false,
		code: "HOBO_LOCAL_DESTINATION_BLOCKED",
		remediation: ["Free port 8080."],
		data: { destination: blocked },
	});
	expect(secrets).not.toHaveBeenCalled();
	expect(start).not.toHaveBeenCalled();
});

it("names what is missing only when the container approval was refused", async () => {
	const { projectDir, up } = await upFixture();
	await writeFile(join(projectDir, "local.compose.json"), "{}");
	vi.spyOn(containers, "approvedLocalContainers").mockResolvedValue(undefined);
	expect(await up()).toMatchObject({
		ok: false,
		code: "HOBO_LOCAL_DESTINATION_BLOCKED",
		remediation: [
			expect.stringMatching(/^(?:Review local\.compose|Use a Linux)/u),
		],
		data: {
			localContainers: { approved: false },
			rejection: { reasons: expect.anything() },
		},
	});
	await writeFile(
		join(projectDir, "src/bindle.mjs"),
		`export default ${JSON.stringify({ ...definition, resources: Object.fromEntries(Object.entries(definition.resources).map(([key, value]) => [key, { ...value, kind: "queue" }])) })};`,
	);
	expect(await up()).not.toMatchObject({
		code: "HOBO_LOCAL_DESTINATION_BLOCKED",
	});
});

const approvedPlan: plans.LocalContainerPlan = {
	id: "4".repeat(64),
	projectName: "hobo-sample",
	digest: approval.digest,
	approval: {
		schemaVersion: "hobo.local-containers/v1",
		projectDir: "/project",
		composeSha256: "5".repeat(64),
		images: {},
		assets: {},
		files: {},
		secrets: {},
	},
	plan: { services: {}, networks: {}, volumes: {} },
	endpoint: { name: "web", port: 8080 },
};

it("names an approved public origin without calling it checked", async () => {
	const publicOrigin = "https://nod-1.example.test";
	const { up } = await upFixture(
		vi.fn().mockResolvedValue({
			reused: false,
			receipt: { primaryUrl: "http://127.0.0.1:8080", probeStatus: 200 },
		}),
	);
	vi.spyOn(containers, "approvedLocalContainers").mockResolvedValue(approval);
	vi.spyOn(containers, "inspectLocalDestination").mockResolvedValue(ready);
	vi.spyOn(containers, "resolveLocalContainerSecrets").mockResolvedValue({
		secrets: {},
		accessSecret: undefined,
		rotation: undefined,
		resumedSetup: false,
		current: async () => true,
		[Symbol.asyncDispose]: async () => undefined,
	});
	vi.spyOn(plans, "loadContainerPlan").mockResolvedValue({
		...approvedPlan,
		approval: { ...approvedPlan.approval, publicOrigin },
	});
	vi.spyOn(trials, "beginLocalTrial").mockResolvedValue({ kind: "none" });
	expect(await up()).toMatchObject({
		ok: true,
		message: expect.stringContaining(
			`${publicOrigin}, which HoBo has not checked`,
		),
		data: { primaryUrl: "http://127.0.0.1:8080", publicOrigin },
	});
});

it.each([
	[
		"is not healthy",
		new LocalDeploymentUnhealthy(),
		"HOBO_UP_FAILED",
		["Run `hobo down`, then `hobo up`. Stored data is kept."],
	],
	[
		"is quarantined",
		new LocalContainerQuarantineError({
			reason: "Network backend has different isolation",
			commands: ["hobo down", "hobo up"],
		}),
		"HOBO_LOCAL_CONTAINERS_QUARANTINED",
		["Run `hobo down`", "Run `hobo up`"],
	],
])(
	"says how to recover when the running deployment %s",
	async (_state, failure, code, remediation) => {
		const { up } = await upFixture(vi.fn().mockRejectedValue(failure));
		vi.spyOn(containers, "approvedLocalContainers").mockResolvedValue(approval);
		vi.spyOn(containers, "inspectLocalDestination").mockResolvedValue(ready);
		vi.spyOn(containers, "resolveLocalContainerSecrets").mockResolvedValue({
			secrets: {},
			accessSecret: undefined,
			rotation: undefined,
			resumedSetup: false,
			current: async () => true,
			[Symbol.asyncDispose]: async () => undefined,
		});
		vi.spyOn(plans, "loadContainerPlan").mockResolvedValue(approvedPlan);
		vi.spyOn(trials, "beginLocalTrial").mockResolvedValue({ kind: "none" });
		expect(await up()).toMatchObject({
			ok: false,
			code,
			remediation,
		});
	},
);
