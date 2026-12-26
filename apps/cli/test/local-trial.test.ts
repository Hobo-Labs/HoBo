import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, expect, it } from "vitest";
import { runClaimCeremony } from "../src/claim-ceremony.js";
import { claimStreamFor, loadClaimState } from "../src/claim-plane.js";
import { createDefaultYardRuntime } from "../src/index.js";
import type { LocalContainerPlan } from "../src/local-container-plan.js";
import {
	beginLocalTrial,
	LOCAL_TRIAL_PROVIDER,
	localTrialRef,
	localTrialRemover,
	localTrialState,
	localTrialVerifier,
	readLocalTrial,
	removeEndedTrial,
	stopTrialContainers,
} from "../src/local-trial.js";
import { sweepTrials, type TrialSweepReport } from "../src/trial-sweep.js";

const START = 1_900_000_000_000;
const END = START + 120_000;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type FakeObject = { kind: string; name: string; trial: string };

function fakeDocker(
	imageVolumes: Record<string, Record<string, never>> | null = null,
) {
	const objects: FakeObject[] = [];
	let failNext: string | undefined;
	return {
		objects,
		failOn(kind: string) {
			failNext = kind;
		},
		run: async (args: readonly string[]) => {
			if (args[0] === "image") return JSON.stringify(imageVolumes);
			const kind =
				args[0] === "ps" || args[0] === "rm" ? "container" : (args[0] ?? "");
			if (args.includes("rm")) {
				if (failNext === kind) {
					failNext = undefined;
					throw new Error("the engine stopped");
				}
				for (const name of args.slice(2).filter((arg) => !arg.startsWith("-")))
					objects.splice(
						objects.findIndex((entry) => entry.name === name),
						1,
					);
				return "";
			}
			return objects
				.filter((entry) => entry.kind === kind)
				.map(({ name, trial }) => JSON.stringify({ name, trial }))
				.join("\n");
		},
	};
}

async function project(options: {
	trialSeconds?: number;
	imageVolumes?: Record<string, Record<string, never>>;
}) {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "hobo-local-trial-")),
	);
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const projectDir = join(root, "app");
	const home = join(root, "home");
	await mkdir(projectDir);
	await mkdir(join(home, "local-containers"), { recursive: true, mode: 0o700 });
	const compose = JSON.stringify({
		services: { app: { volumes: [{ type: "volume", source: "state" }] } },
		volumes: { state: {}, unused: {} },
	});
	await writeFile(join(projectDir, "local.compose.json"), compose);
	const id = createHash("sha256").update(projectDir).digest("hex");
	const projectName = `hobo-${id.slice(0, 20)}`;
	const image = `sha256:${"a".repeat(64)}`;
	const approval = {
		schemaVersion: "hobo.local-containers/v1" as const,
		projectDir,
		composeSha256: createHash("sha256").update(compose).digest("hex"),
		images: { app: image },
		assets: {},
		files: {},
		secrets: {},
		...(options.trialSeconds !== undefined
			? { trialSeconds: options.trialSeconds }
			: undefined),
	};
	const approve = (changes: Partial<LocalContainerPlan["approval"]>) =>
		writeFile(
			join(home, "local-containers", `${id}.json`),
			JSON.stringify({ ...approval, ...changes }),
			{ mode: 0o600 },
		);
	await approve({});
	const plan = {
		id,
		projectName,
		approval,
		digest: `sha256:${"b".repeat(64)}`,
		endpoint: { name: "app", port: 8080 },
		plan: {
			services: {
				app: {
					image,
					pull_policy: "never",
					volumes: [{ type: "volume", source: "state", target: "/data" }],
					healthcheck: {
						test: ["CMD", "ready"],
						interval: "1s",
						timeout: "1s",
						retries: 1,
					},
				},
			},
			networks: {},
			volumes: { state: {} },
		},
	} satisfies LocalContainerPlan;
	const docker = fakeDocker(options.imageVolumes ?? null);
	const dataDir = join(home, "runtime");
	const open = () => createDefaultYardRuntime({ dataDir });
	let runtime = open();
	const close = () => (runtime.store as RuntimeLocalEventStore).close();
	cleanups.push(close);
	const env = { HOBO_HOME: home };
	const begin = (
		at = START,
		hoboHome = home,
		changes: Partial<LocalContainerPlan["approval"]> = {},
	) =>
		beginLocalTrial({
			runtime,
			hoboHome,
			plan: { ...plan, approval: { ...approval, ...changes } },
			env,
			now: () => at,
			run: docker.run,
		});
	return {
		projectDir,
		projectName,
		docker,
		approve,
		damageApproval: (damage: "missing" | "malformed") => {
			const file = join(home, "local-containers", `${id}.json`);
			return damage === "missing" ? rm(file) : writeFile(file, "{");
		},
		beginWithoutStore: (changes: Partial<LocalContainerPlan["approval"]>) =>
			beginLocalTrial({
				runtime: undefined,
				hoboHome: home,
				plan: { ...plan, approval: { ...approval, ...changes } },
				env,
				now: () => START,
				run: docker.run,
			}),
		begin,
		runtime: () => runtime,
		restart() {
			close();
			runtime = open();
		},
		async start() {
			const admission = await begin();
			if (admission.kind !== "trial") throw new Error("expected a trial");
			const { id: trial } = admission.trial;
			docker.objects.push(
				{ kind: "container", name: `${projectName}-app-1`, trial },
				{ kind: "network", name: `${projectName}_entry`, trial },
				{ kind: "volume", name: `${projectName}_state`, trial },
			);
			return admission.trial;
		},
		finalize: (at: () => number, agent?: string, verified = () => {}) =>
			runClaimCeremony({
				subcommand: "finalize",
				args: ["trial"],
				flags: { home },
				context: { cwd: projectDir, projectDir, identity: null, clients: {} },
				deps: {
					runtime,
					env,
					now: at,
					verifyOwnership: async (input) => {
						const result = await localTrialVerifier({
							runtime,
							run: docker.run,
							env: {
								...env,
								...(agent ? { HOBO_AGENT_ID: agent } : undefined),
							},
						})(input);
						verified();
						return result;
					},
				},
			}),
		remove: (leaseId: string, at: number) =>
			localTrialRemover({
				runtime,
				run: docker.run,
				hoboHome: () => home,
				now: () => at,
			})(
				{
					leaseId,
					subjectRef: `docker-engine://local/${id}`,
					cleanupPolicy: "delete",
					providerId: LOCAL_TRIAL_PROVIDER,
					provisioningKey: leaseId,
				},
				new AbortController().signal,
			),
		cleanUp: (at: number) =>
			removeEndedTrial({
				runtime,
				projectDir,
				hoboHome: home,
				now: () => at,
				run: docker.run,
			}),
		async sweep(at: number) {
			const reports: TrialSweepReport[] = [];
			await sweepTrials({
				runtime,
				now: () => at,
				removers: {
					[LOCAL_TRIAL_PROVIDER]: localTrialRemover({
						runtime,
						run: docker.run,
						hoboHome: () => home,
						now: () => at,
					}),
				},
				report: (report) => reports.push(report),
			});
			return reports;
		},
	};
}

it("starts nothing for an approval without a trial", async () => {
	const plain = await project({});
	expect(await plain.begin()).toEqual({ kind: "none" });
});

it("reserves one trial with one deadline when the start is retried", async () => {
	const trial = await project({ trialSeconds: 120 });
	const first = await trial.begin();
	expect(first).toMatchObject({ kind: "trial", trial: { endsAt: END } });
	trial.restart();
	expect(await trial.begin(START + 60_000)).toEqual(first);
	const { state } = await loadClaimState(
		trial.runtime(),
		await localTrialRef(trial.projectDir),
		START,
	);
	expect(state.provisionedSubjects).toHaveLength(1);
});

it("refuses a project whose data it did not create", async () => {
	const used = await project({ trialSeconds: 120 });
	used.docker.objects.push({
		kind: "volume",
		name: `${used.projectName}_state`,
		trial: "",
	});
	expect(await used.begin()).toMatchObject({
		refusal: { code: "HOBO_UP_TRIAL_PROJECT_IN_USE" },
	});
});

it("refuses an image that stores data in a volume it cannot find later", async () => {
	const hidden = await project({
		trialSeconds: 120,
		imageVolumes: { "/data/": {}, "/var/lib/hidden": {} },
	});
	expect(await hidden.begin()).toMatchObject({
		refusal: { code: "HOBO_UP_TRIAL_DATA_UNTRACKED" },
	});
});

it("refuses a service that can create objects outside the trial", async () => {
	const socket = await project({ trialSeconds: 120 });
	expect(
		await socket.begin(START, undefined, { socketService: "app" }),
	).toMatchObject({ refusal: { code: "HOBO_UP_TRIAL_DOCKER_ACCESS" } });
});

it("cuts access to the trial's containers and leaves its data and others", async () => {
	const drifted = await project({ trialSeconds: 120 });
	const { id } = await drifted.start();
	const foreign = {
		kind: "container",
		name: `${drifted.projectName}-other-1`,
		trial: "",
	};
	drifted.docker.objects.push(foreign);
	await stopTrialContainers(drifted.projectDir, id, drifted.docker.run);
	expect(
		drifted.docker.objects.filter(({ kind }) => kind === "container"),
	).toEqual([foreign]);
	expect(drifted.docker.objects.some(({ kind }) => kind === "volume")).toBe(
		true,
	);
});

it("never takes or deletes a volume the owner adopts", async () => {
	const destination = { minFreeDiskMib: 0, adoptedVolumes: ["state"] };
	const adopting = await project({ trialSeconds: 120 });
	expect(await adopting.begin(START, undefined, { destination })).toMatchObject(
		{ refusal: { code: "HOBO_UP_TRIAL_ADOPTED_DATA" } },
	);
	await adopting.start();
	await adopting.approve({ destination });
	expect(await adopting.sweep(END)).toMatchObject([{ outcome: "removed" }]);
	expect(adopting.docker.objects.map(({ kind }) => kind)).toEqual(["volume"]);
});

it("removes containers but keeps volumes when the approval is gone or unreadable", async () => {
	for (const damage of ["missing", "malformed"] as const) {
		const lost = await project({ trialSeconds: 120 });
		await lost.start();
		await lost.damageApproval(damage);
		expect(await lost.sweep(END)).toMatchObject([{ outcome: "failed" }]);
		expect(lost.docker.objects.map(({ kind }) => kind)).toEqual(["volume"]);
	}
});

it("finds a recorded trial for a caller that has no claim store", async () => {
	const trial = await project({ trialSeconds: 120 });
	await trial.start();
	expect(
		await trial.beginWithoutStore({ trialSeconds: undefined }),
	).toMatchObject({ refusal: { code: "HOBO_UP_TRIAL_CHANGED" } });
});

it("starts no trial for a caller that cannot tell the owner when it ends", async () => {
	const unseen = await project({ trialSeconds: 120 });
	expect(await unseen.beginWithoutStore({})).toMatchObject({
		refusal: { code: "HOBO_UP_TRIAL_UNAVAILABLE" },
	});
});

it("deletes nothing for a trial that is no longer due", async () => {
	const kept = await project({ trialSeconds: 120 });
	const { id } = await kept.start();
	await kept.finalize(() => START);
	expect(await kept.remove(id, END)).toBe("claimed");
	expect(kept.docker.objects).toHaveLength(3);
});

it("refuses a home that is not checked for ended trials", async () => {
	const elsewhere = await project({ trialSeconds: 120 });
	expect(await elsewhere.begin(START, "/srv/other-home")).toMatchObject({
		refusal: { code: "HOBO_UP_TRIAL_HOME_UNSUPPORTED" },
	});
});

it("deletes only the trial's own objects at the deadline and refuses a restart", async () => {
	const lost = await project({ trialSeconds: 120 });
	await lost.start();
	lost.docker.objects.push({ kind: "volume", name: "other_state", trial: "x" });
	expect(await lost.sweep(END - 1)).toEqual([]);
	expect(
		await readLocalTrial(lost.runtime(), lost.projectDir, END - 1),
	).toMatchObject({ state: "running", endsAt: END });
	expect(lost.docker.objects).toHaveLength(4);
	lost.docker.objects.pop();
	expect(await lost.sweep(END)).toMatchObject([{ outcome: "removed" }]);
	expect(lost.docker.objects).toEqual([]);
	expect(await lost.sweep(END + 3_600_000)).toEqual([]);
	expect(
		await readLocalTrial(lost.runtime(), lost.projectDir, END),
	).toMatchObject({ state: "ended" });
	expect(await lost.begin(END)).toMatchObject({
		refusal: { code: "CLAIM_EXPIRED" },
	});
});

it("reports a failure and keeps an object the trial did not label", async () => {
	const mixed = await project({ trialSeconds: 120 });
	await mixed.start();
	const foreign = {
		kind: "volume",
		name: `${mixed.projectName}_added`,
		trial: "",
	};
	mixed.docker.objects.push(foreign);
	expect(await mixed.sweep(END)).toMatchObject([
		{
			outcome: "failed",
			reason: expect.stringContaining("UNLABELLED_OBJECTS"),
		},
	]);
	expect(mixed.docker.objects).toEqual([foreign]);
});

it("finishes a cleanup that stopped between the containers and the data", async () => {
	const stopped = await project({ trialSeconds: 120 });
	await stopped.start();
	stopped.docker.failOn("volume");
	expect(await stopped.sweep(END)).toMatchObject([{ outcome: "failed" }]);
	expect(stopped.docker.objects.map(({ kind }) => kind)).toEqual(["volume"]);
	stopped.restart();
	expect(await stopped.sweep(END + 900_000)).toMatchObject([
		{ outcome: "removed" },
	]);
	expect(stopped.docker.objects).toEqual([]);
});

it("deletes the data when only the network cannot be removed", async () => {
	const attached = await project({ trialSeconds: 120 });
	await attached.start();
	attached.docker.failOn("network");
	expect(await attached.sweep(END)).toMatchObject([
		{
			outcome: "failed",
			reason: expect.stringContaining("TRIAL_OBJECTS_REMAIN"),
		},
	]);
	expect(attached.docker.objects.map(({ kind }) => kind)).toEqual(["network"]);
});

it("still deletes a trial whose owner check finished after the deadline", async () => {
	const late = await project({ trialSeconds: 120 });
	await late.start();
	let at = END - 1;
	expect(
		await late.finalize(
			() => at,
			undefined,
			() => {
				at = END;
			},
		),
	).toMatchObject({ code: "CLAIM_EXPIRED" });
	expect(await late.sweep(END)).toMatchObject([{ outcome: "removed" }]);
});

it("refuses a start whose approval no longer consents to the running trial", async () => {
	const changed = await project({ trialSeconds: 120 });
	await changed.start();
	for (const trialSeconds of [undefined, 240])
		expect(
			await changed.begin(START, undefined, { trialSeconds }),
		).toMatchObject({ refusal: { code: "HOBO_UP_TRIAL_CHANGED" } });
	await changed.finalize(() => START);
	expect(
		await changed.begin(END, undefined, { trialSeconds: undefined }),
	).toMatchObject({ kind: "trial", trial: { endsAt: undefined } });
});

it("keeps a trial its owner finalized, and never sweeps it", async () => {
	const kept = await project({ trialSeconds: 120 });
	const { id } = await kept.start();
	expect(await kept.finalize(() => END - 1)).toMatchObject({
		code: "HOBO_CLAIM_FINALIZED",
	});
	expect(await localTrialState(kept.runtime(), kept.projectDir, id, END)).toBe(
		"kept",
	);
	expect(
		await readLocalTrial(kept.runtime(), kept.projectDir, END),
	).toMatchObject({ state: "kept" });
	expect(await kept.sweep(END)).toEqual([]);
	expect(kept.docker.objects).toHaveLength(3);
	expect(await kept.begin(END)).toEqual({
		kind: "trial",
		trial: { id, endsAt: undefined },
	});
});

it.each([
	["an agent session", "agent session", (_: FakeObject[]) => {}, "agent-1"],
	[
		"missing data",
		"volumes are missing",
		(objects: FakeObject[]) => void objects.pop(),
		undefined,
	],
	[
		"foreign objects",
		"did not create",
		(objects: FakeObject[]) =>
			void objects.push({ kind: "volume", name: "x", trial: "" }),
		undefined,
	],
])("does not keep a trial for %s", async (_name, message, change, agent) => {
	const refused = await project({ trialSeconds: 120 });
	await refused.start();
	change(refused.docker.objects);
	expect(await refused.finalize(() => END - 1, agent)).toMatchObject({
		ok: false,
		code: "CLAIM_NOT_VERIFIED",
		message: expect.stringContaining(message),
	});
	const types: string[] = [];
	for await (const { type } of refused
		.runtime()
		.store.read(claimStreamFor(await localTrialRef(refused.projectDir))))
		types.push(type);
	expect(types).not.toContain("claim.OwnershipVerified");
});

it("cleans up only an ended trial, and retries a failed removal later", async () => {
	const over = await project({ trialSeconds: 120 });
	await over.start();
	await over.cleanUp(END - 1);
	expect(over.docker.objects).toHaveLength(3);
	over.docker.failOn("network");
	await over.cleanUp(END + 1);
	expect(over.docker.objects.map(({ kind }) => kind)).toEqual(["network"]);
	await over.cleanUp(END + 900_002);
	expect(over.docker.objects).toEqual([]);
});

it("deletes nothing of a kept trial after its old end", async () => {
	const kept = await project({ trialSeconds: 120 });
	await kept.start();
	expect((await kept.finalize(() => END - 1)).ok).toBe(true);
	await kept.cleanUp(END + 1);
	expect(kept.docker.objects).toHaveLength(3);
});
