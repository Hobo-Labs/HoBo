import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CommandResult,
	createFixtureSession,
	persistSession,
} from "@hobo/commands";
import { createRuntimeLocalEventStore } from "@hobo-labs/platform-sdk/runtimes/local";
import { assert, expect, it, type TestContext, vi } from "vitest";
import { openLocalApplication } from "../src/local-application.js";
import {
	containerProjectIdentity,
	fingerprint,
} from "../src/local-container-plan.js";
import {
	type DeployLocally,
	deployWithUp,
	type LocalInstallation,
	openLocalInstallation,
} from "../src/local-installation.js";
import type { LocalTrialReader } from "../src/local-trial.js";
import { holdLocalDeployment } from "../src/project-ownership.js";
import { startControlServer } from "../src/serve-control-command.js";

const done: CommandResult = {
	ok: true,
	status: "ok",
	code: "HOBO_UP",
	message: "Ready",
};
const refused = (code: string, message: string): CommandResult => ({
	ok: false,
	status: "blocked",
	code,
	message,
});

async function world({ onTestFinished }: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "hobo-local-installation-"));
	const projectDir = join(root, "project");
	const hoboHome = join(root, "home");
	const { id, projectName } = containerProjectIdentity(projectDir);
	const approvals = join(hoboHome, "local-containers");
	await mkdir(join(projectDir, ".hobo"), { recursive: true });
	await mkdir(approvals, { recursive: true, mode: 0o700 });
	const state = {
		docker: true,
		containers: "",
		refuseRecord: "",
		prepared: 0,
		deployed: 0,
		results: [] as CommandResult[],
		preparing: Promise.resolve(),
		deploying: Promise.resolve(),
		reports: [] as string[],
		trial: undefined as Awaited<ReturnType<LocalTrialReader>>,
	};
	const run = async (args: readonly string[]) => {
		if (args[0] === "info" && !state.docker) throw new Error("no engine");
		return args[0] === "ps" ? state.containers : "";
	};
	const approve = (trial: { trialSeconds?: number } = {}) =>
		writeFile(
			join(approvals, `${id}.json`),
			JSON.stringify({
				schemaVersion: "hobo.local-containers/v1",
				projectDir,
				composeSha256: "f".repeat(64),
				images: { web: `sha256:${fingerprint("web")}` },
				assets: {},
				files: {},
				secrets: {},
				...trial,
			}),
			{ mode: 0o600 },
		);
	const installation: LocalInstallation = {
		name: "Sample",
		terms: ["It runs on this computer."],
		async prepare({ signal }) {
			state.prepared++;
			await Promise.race([
				state.preparing,
				new Promise((_, reject) =>
					signal.addEventListener("abort", () => reject(signal.reason)),
				),
			]);
			await approve();
		},
	};
	const deploy: DeployLocally = async ({ onPhase }) => {
		onPhase("Preparing");
		onPhase("Starting");
		await state.deploying;
		const result = state.results.shift() ?? done;
		if (!result.ok) return result;
		onPhase("Checking");
		await started(`lease-${++state.deployed}`);
		return result;
	};
	async function started(leaseId: string) {
		state.containers = "one";
		await writeFile(
			join(projectDir, ".hobo/local-deployment.json"),
			JSON.stringify({
				schemaVersion: "hobo.local-deployment/v1",
				projectDir,
				leaseId,
				pid: process.pid,
				controlUrl: `http://127.0.0.1:1/lease/${leaseId}`,
			}),
		);
	}
	const closers: (() => Promise<void>)[] = [];
	onTestFinished(async () => {
		for (const close of closers) await close();
		await rm(root, { recursive: true, force: true });
	});
	function host() {
		const store = createRuntimeLocalEventStore({
			dataDir: join(approvals, `${id}.operations`),
		});
		const installer = openLocalInstallation({
			id,
			projectName,
			projectDir,
			hoboHome,
			installation,
			store: {
				...store,
				append: async (...input: Parameters<typeof store.append>) => {
					if (input[1][0]?.type === state.refuseRecord) {
						state.refuseRecord = "";
						throw new Error("The disk is full.");
					}
					return store.append(...input);
				},
			},
			deploy,
			run,
			trialOf: async () => state.trial,
			report: (line) => state.reports.push(line),
		});
		let open = true;
		const close = async () => {
			if (!open) return;
			open = false;
			await installer.close();
			store.close();
		};
		closers.push(close);
		return { ...installer, close };
	}
	return { approve, deploy, hoboHome, host, projectDir, run, started, state };
}
type Host = ReturnType<Awaited<ReturnType<typeof world>>["host"]>;

const reaches = (host: Host, state: string) =>
	vi.waitFor(async () => {
		const seen = await host.progress();
		expect(seen.state).toBe(state);
		return seen;
	}, 5_000);
const states = ({ steps }: Awaited<ReturnType<Host["progress"]>>) =>
	steps.map(({ state }) => state);

it("installs for a new owner and gives a returning owner the same deployment", async (context) => {
	const { host, state } = await world(context);
	const first = host();
	expect(await first.progress()).toMatchObject({
		name: "Sample",
		state: "ready",
		charges: expect.stringMatching(/^None\./u),
	});
	expect(await first.install()).toMatchObject({ state: "running" });
	expect(states(await reaches(first, "installed"))).toEqual(
		Array(4).fill("done"),
	);
	await first.close();
	const second = host();
	expect((await second.progress()).state).toBe("installed");
	expect((await second.install()).state).toBe("installed");
	expect(state).toMatchObject({ prepared: 1, deployed: 1 });
});

it("says that data is still stored only until the owner deletes it", async (context) => {
	const { hoboHome, host, projectDir } = await world(context);
	const page = host();
	await page.install();
	await reaches(page, "installed");
	await rm(join(projectDir, ".hobo/local-deployment.json"));
	expect((await reaches(page, "ready")).next).toContain("still stored");
	const { id } = containerProjectIdentity(projectDir);
	await writeFile(
		join(hoboHome, "local-containers", `${id}.deleted`),
		new Date(Date.now() + 1).toISOString(),
	);
	expect((await page.progress()).next).not.toContain("still stored");
});

it("starts one install for a double-click and for two running hosts", async (context) => {
	const { host, state } = await world(context);
	const held = Promise.withResolvers<void>();
	state.deploying = held.promise;
	const [first, second] = [host(), host()];
	await Promise.all([first.install(), first.install()]);
	expect(await second.install()).toMatchObject({ state: "running" });
	await vi.waitFor(async () =>
		expect(states(await second.progress())).toEqual([
			"done",
			"done",
			"current",
			"waiting",
		]),
	);
	held.resolve();
	await reaches(first, "installed");
	await reaches(second, "installed");
	expect(state).toMatchObject({ prepared: 1, deployed: 1 });
});

it("continues the same install after HoBo stopped in the middle", async (context) => {
	const { host, state } = await world(context);
	state.preparing = new Promise(() => {});
	const first = host();
	await first.install();
	await vi.waitFor(() => expect(state.prepared).toBe(1));
	await first.close();
	expect(state.deployed).toBe(0);
	state.preparing = Promise.resolve();
	const second = host();
	expect(await second.progress()).toMatchObject({
		state: "interrupted",
		next: expect.stringContaining("Nothing was charged"),
	});
	await second.install();
	await reaches(second, "installed");
	expect(state).toMatchObject({ prepared: 2, deployed: 1 });
});

it("names the next action while Docker is unavailable, then installs once", async (context) => {
	const { host, state } = await world(context);
	state.docker = false;
	const page = host();
	await page.install();
	const failed = await reaches(page, "failed");
	expect(failed.next).toBe(
		"Docker is not answering on this computer. Start Docker, then try again. Nothing was charged. Finished steps are kept.",
	);
	expect(states(failed)[0]).toBe("failed");
	expect(state.reports.join()).toContain("Start Docker");
	state.docker = true;
	await page.install();
	await reaches(page, "installed");
	expect(state).toMatchObject({ prepared: 1, deployed: 1 });
});

it("keeps finished preparation when the start fails", async (context) => {
	const { host, state } = await world(context);
	state.results = [refused("HOBO_LOCAL_START_FAILED", "Port 4312 is in use.")];
	const page = host();
	await page.install();
	const failed = await reaches(page, "failed");
	expect(states(failed)).toEqual(["done", "done", "failed", "waiting"]);
	expect(failed.next).toContain("Port 4312 is in use.");
	await page.install();
	await reaches(page, "installed");
	expect(state).toMatchObject({ prepared: 1, deployed: 1 });
});

it("keeps finished preparation when Docker stops before the next try", async (context) => {
	const { approve, host, state } = await world(context);
	await approve();
	state.docker = false;
	const page = host();
	await page.install();
	const failed = await reaches(page, "failed");
	expect(states(failed)).toEqual(["done", "failed", "waiting", "waiting"]);
	state.docker = true;
	await page.install();
	await reaches(page, "installed");
	expect(state).toMatchObject({ prepared: 0, deployed: 1 });
});

it("prepares again when the approval cannot be read", async (context) => {
	const { approve, host, hoboHome, projectDir, state } = await world(context);
	await approve();
	const { id } = containerProjectIdentity(projectDir);
	await writeFile(join(hoboHome, "local-containers", `${id}.json`), "{");
	const page = host();
	await page.install();
	await reaches(page, "installed");
	expect(state).toMatchObject({ prepared: 1, deployed: 1 });
});

it("offers the install when only containers of an interrupted start exist", async (context) => {
	const { host, state } = await world(context);
	state.containers = "created";
	expect((await host().progress()).state).toBe("ready");
});

it("shows a later terminal deployment instead of an old failure", async (context) => {
	const { host, started, state } = await world(context);
	state.results = [refused("HOBO_LOCAL_START_FAILED", "Port 4312 is in use.")];
	const page = host();
	await page.install();
	await reaches(page, "failed");
	await started("terminal");
	expect((await page.progress()).state).toBe("installed");
	await page.install();
	expect(state.deployed).toBe(0);
});

it("keeps running and reports a progress record that cannot be written", async (context) => {
	const { approve, host, state } = await world(context);
	await approve();
	const held = Promise.withResolvers<void>();
	state.deploying = held.promise;
	state.refuseRecord = "application.InstallAdvanced";
	const page = host();
	await page.install();
	await vi.waitFor(() => expect(state.refuseRecord).toBe(""));
	expect((await page.progress()).state).toBe("running");
	held.resolve();
	await reaches(page, "installed");
	await vi.waitFor(() =>
		expect(state.reports.join()).toContain("The disk is full."),
	);
});

it("prepares again when the project no longer matches its approval", async (context) => {
	const { approve, host, state } = await world(context);
	await approve();
	state.results = [
		refused("HOBO_LOCAL_APPROVAL_CHANGED", "The project changed."),
	];
	const page = host();
	await page.install();
	expect(states(await reaches(page, "failed"))[0]).toBe("failed");
	expect(state.prepared).toBe(0);
	await page.install();
	await reaches(page, "installed");
	expect(state).toMatchObject({ prepared: 1, deployed: 1 });
});

it("starts no local copy without the admission that hobo up needs", async (context) => {
	const { approve, hoboHome, projectDir } = await world(context);
	await approve();
	await writeFile(join(projectDir, "package.json"), '{"type":"module"}');
	vi.stubEnv("HOBO_BROKER", "https://broker.example");
	context.onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const result = await deployWithUp()({
		projectDir,
		hoboHome,
		approval: `sha256:${"0".repeat(64)}`,
		onPhase: () => {},
	});
	expect(result).toMatchObject({
		ok: false,
		code: "HOBO_LOCAL_INSTALL_REFUSED",
	});
});

it("runs the code of an unapproved project only for its owner and a container Bindle", async (context) => {
	const { hoboHome, projectDir, run } = await world(context);
	await Promise.all([
		writeFile(
			join(projectDir, "application.mjs"),
			'throw new Error("The project ran.");',
		),
		writeFile(
			join(projectDir, "package.json"),
			'{"type":"module","exports":{"./application":"./application.mjs"}}',
		),
	]);
	const open = (ownerPresent: boolean) =>
		openLocalApplication({ projectDir, hoboHome, ownerPresent }, run);
	expect(await open(true)).toBeUndefined();
	await writeFile(join(projectDir, "local.compose.json"), "{}");
	expect(await open(false)).toBeUndefined();
	await expect(open(true)).rejects.toThrow("The project ran.");
	const signInAs = (subject: string) =>
		persistSession(projectDir, createFixtureSession({ subject }));
	await signInAs("alice");
	await holdLocalDeployment(projectDir);
	await signInAs("bob");
	expect(await open(true)).toBeUndefined();
});

it("installs only for a signed-in owner, whose session ends with the host", async (context) => {
	const { deploy, hoboHome, projectDir, run, state } = await world(context);
	await mkdir(join(projectDir, "src"));
	await Promise.all([
		writeFile(join(projectDir, "local.compose.json"), "{}"),
		writeFile(
			join(projectDir, "src/bindle.js"),
			`export default { name: "sample", resources: { web: {} }, edges: [] };`,
		),
		writeFile(
			join(projectDir, "application.mjs"),
			`export const localObserver = () => ({ clock: { now: () => new Date().toISOString() }, observe: async () => { throw new Error("offline"); } });
			export const localInstallation = { name: "Sample", terms: ["Local"], prepare: async () => { throw new Error("Free 2 GB of disk."); } };`,
		),
		writeFile(
			join(projectDir, "package.json"),
			'{"type":"module","exports":{"./application":"./application.mjs"}}',
		),
	]);
	async function serve() {
		const local = await openLocalApplication(
			{ projectDir, hoboHome, ownerPresent: true },
			run,
			undefined,
			deploy,
		);
		assert(local);
		const server = await startControlServer(
			{ hoboHome, host: "127.0.0.1", port: 0 },
			{ operations: local.operations },
		);
		const post = async (
			path: string,
			body: Record<string, string | undefined>,
			session = "",
		) => {
			const reply = await fetch(server.url + path, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-hobo-operations-session": session,
				},
				body: JSON.stringify(body),
			});
			return { status: reply.status, body: await reply.json() };
		};
		const code = local.invitation(server.port).split("#")[1];
		return {
			install: (session: string, intent = "install") =>
				post("/v1/operations/install", { intent }, session),
			signIn: async (): Promise<string> =>
				(await post("/operations/sign-in", { code })).body.session,
			async close() {
				await server.close();
				await local.close();
			},
		};
	}
	const first = await serve();
	expect((await first.install("")).status).toBe(403);
	const expired = await first.signIn();
	expect((await first.install(expired)).status).toBe(200);
	await vi.waitFor(async () =>
		expect((await first.install(expired, "progress")).body).toMatchObject({
			state: "failed",
			next: expect.stringMatching(/^Free 2 GB of disk\. Nothing was charged/u),
		}),
	);
	await first.close();
	const second = await serve();
	expect((await second.install(expired)).status).toBe(403);
	expect(
		(await second.install(await second.signIn(), "progress")).body,
	).toMatchObject({ state: "failed" });
	await second.close();
	expect(state.deployed).toBe(0);
});

it("says when a trial ends before the owner starts it, and stops once it is kept", async (context) => {
	const { approve, host, state } = await world(context);
	const { progress } = host();
	const terms = async () => (await progress()).terms?.slice(1).join();
	expect(await terms()).toBe("");
	await approve({ trialSeconds: 3600 });
	expect(await terms()).toMatch(
		/ends 60 minutes after it starts: .*deletes its containers and all their data.*hobo claim finalize trial/u,
	);
	const endsAt = Date.now() + 3_600_000;
	state.trial = { id: "trial", endsAt, state: "running" };
	expect(await terms()).toContain(
		`ends at ${new Date(endsAt).toISOString()}: `,
	);
	state.trial = { id: "trial", endsAt, state: "kept" };
	expect(await terms()).toBe("");
});
