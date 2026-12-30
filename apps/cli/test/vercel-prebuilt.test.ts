import "../../../test/setup/isolated-git-environment.js";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
	VercelClient,
	VercelProjectDeployment,
} from "@hobo/cloud-vercel/deployment-client";
import { describe, expect, it } from "vitest";
import { verifyCheckout } from "../src/owner-device-operations.js";
import {
	promoteStagedBuild,
	servesProduction,
	stageVercelBuild,
	VERCEL_PREBUILT_REFUSAL,
	type VercelBuildRunner,
	vercelBuildEnvironment,
} from "../src/vercel-prebuilt.js";
import { fixtureCheckout } from "./support/prebuilt-vercel.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const BUILD = "frt_relay_0123";
const PROJECT_ID = "prj_relay";

function fakeClient(state: {
	deployments: VercelProjectDeployment[];
	production?: string;
	promoteRefusal?: Error;
}) {
	const calls: string[] = [];
	const client: VercelClient = {
		async getProductionDeploymentId() {
			if (!state.production) throw new Error("No production deployment");
			return state.production;
		},
		async readProject(project) {
			calls.push(`read ${project}`);
			return {
				id: PROJECT_ID,
				...(state.production !== undefined
					? { productionDeploymentId: state.production }
					: undefined),
			};
		},
		async listProjectDeployments(input) {
			calls.push(`list ${input.project} ${input.target ?? "any"}`);
			return state.deployments;
		},
		async promoteDeployment(project, deploymentId) {
			calls.push(`promote ${project} ${deploymentId}`);
			if (state.promoteRefusal) throw state.promoteRefusal;
			state.production = deploymentId;
		},
		async rollbackProduction(project, deploymentId) {
			calls.push(`rollback ${project} ${deploymentId}`);
			state.production = deploymentId;
		},
		async getDeployment() {
			throw new Error("not used");
		},
		async deleteDeployment() {
			throw new Error("not used");
		},
		async createDeployment() {
			throw new Error(
				"not used: a prebuilt delivery never asks Vercel to build",
			);
		},
		async setProjectEnv() {
			throw new Error("not used");
		},
		async createProject() {
			throw new Error("not used");
		},
	};
	return { client, calls };
}

function staged(
	overrides: Partial<VercelProjectDeployment> = {},
): VercelProjectDeployment {
	return {
		id: "dpl_staged",
		url: "https://hobo-ci-staged.vercel.app",
		readyState: "READY",
		target: "production",
		createdAt: 2,
		meta: { hoboBuild: BUILD, hoboSha: SHA },
		...overrides,
	};
}

function recordingRunner(
	exitCodes: Readonly<Record<string, number>> = {},
	onDeploy?: () => void,
	printed = `${staged().url}\n`,
) {
	const runs: { args: readonly string[]; cwd: string }[] = [];
	const run: VercelBuildRunner = async (args, options) => {
		runs.push({ args, cwd: options.cwd });
		const code = exitCodes[args[0] ?? ""] ?? 0;
		if (args[0] === "deploy" && code === 0) onDeploy?.();
		return {
			code,
			stdout: args[0] === "deploy" ? printed : "",
			stderr: code === 0 ? "" : `${args[0]} exploded\nline two`,
		};
	};
	return { run, runs };
}

describe("staging a build's build", () => {
	it("pulls, builds and uploads a staged production build in the checkout, tagged with the build", async () => {
		const deployments: VercelProjectDeployment[] = [];
		const state = { deployments };
		const { client } = fakeClient(state);
		const runner = recordingRunner({}, () => state.deployments.push(staged()));
		const result = await stageVercelBuild({
			checkout: fixtureCheckout,
			authorizePublication: async () => undefined,
			run: runner.run,
			client,
			project: "hobo-ci",
			cwd: "/repo",
			head: `${SHA}\n`,
			buildId: BUILD,
			sha: SHA,
			emit: () => {},
		});
		expect(result).toEqual({ ok: true, deployment: staged() });
		expect(runner.runs.map((r) => r.args)).toEqual([
			["pull", "--yes", "--environment=production"],
			["build", "--prod", "--yes"],
			[
				"deploy",
				"--prebuilt",
				"--prod",
				"--skip-domain",
				"--yes",
				"--env",
				`HOBO_CI_SOURCE_SHA=${SHA}`,
				"--meta",
				`hoboBuild=${BUILD}`,
				"--meta",
				`hoboSha=${SHA}`,
			],
		]);
		expect(runner.runs.every((r) => r.cwd === "/repo")).toBe(true);
	});

	it("refuses to build a checkout that is not at the build's commit, running nothing", async () => {
		const { client } = fakeClient({ deployments: [] });
		const runner = recordingRunner();
		const result = await stageVercelBuild({
			checkout: fixtureCheckout,
			authorizePublication: async () => undefined,
			run: runner.run,
			client,
			project: "hobo-ci",
			cwd: "/repo",
			head: "f".repeat(40),
			buildId: BUILD,
			sha: SHA,
			emit: () => {},
		});
		expect(result).toMatchObject({
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.checkoutMismatch,
		});
		expect(runner.runs).toHaveLength(0);
	});

	it("stops at the first failing step and says which, with the end of its output", async () => {
		const { client } = fakeClient({ deployments: [] });
		const runner = recordingRunner({ build: 2 });
		const result = await stageVercelBuild({
			checkout: fixtureCheckout,
			authorizePublication: async () => undefined,
			run: runner.run,
			client,
			project: "hobo-ci",
			cwd: "/repo",
			head: SHA,
			buildId: BUILD,
			sha: SHA,
			emit: () => {},
		});
		expect(result).toMatchObject({
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.buildFailed,
		});
		expect(result.ok ? "" : result.message).toContain("build exploded");
		expect(runner.runs.map((r) => r.args[0])).toEqual(["pull", "build"]);
	});

	it("takes the build at the URL vercel deploy printed, not a newer build staged for the same build elsewhere", async () => {
		const elsewhere = staged({
			id: "dpl_elsewhere",
			url: "https://hobo-ci-elsewhere.vercel.app",
			createdAt: 3,
		});
		const state = { deployments: [elsewhere] };
		const { client } = fakeClient(state);
		const runner = recordingRunner({}, () => state.deployments.push(staged()));
		const result = await stageVercelBuild({
			checkout: fixtureCheckout,
			authorizePublication: async () => undefined,
			run: runner.run,
			client,
			project: "hobo-ci",
			cwd: "/repo",
			head: SHA,
			buildId: BUILD,
			sha: SHA,
			emit: () => {},
		});
		expect(result).toEqual({ ok: true, deployment: staged() });
	});

	it("fails when vercel deploy prints no deployment URL, whatever builds the build has", async () => {
		const { client } = fakeClient({ deployments: [staged()] });
		const result = await stageVercelBuild({
			checkout: fixtureCheckout,
			authorizePublication: async () => undefined,
			run: recordingRunner({}, undefined, "").run,
			client,
			project: "hobo-ci",
			cwd: "/repo",
			head: SHA,
			buildId: BUILD,
			sha: SHA,
			emit: () => {},
		});
		expect(result).toMatchObject({
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.stageFailed,
		});
	});

	it("fails when the build at the printed URL names another build or commit", async () => {
		for (const meta of [
			{ hoboBuild: "frt_other", hoboSha: SHA },
			{ hoboBuild: BUILD, hoboSha: "f".repeat(40) },
		]) {
			const { client } = fakeClient({ deployments: [staged({ meta })] });
			const result = await stageVercelBuild({
				checkout: fixtureCheckout,
				authorizePublication: async () => undefined,
				run: recordingRunner().run,
				client,
				project: "hobo-ci",
				cwd: "/repo",
				head: SHA,
				buildId: BUILD,
				sha: SHA,
				emit: () => {},
			});
			expect(result).toMatchObject({
				ok: false,
				code: VERCEL_PREBUILT_REFUSAL.stageFailed,
			});
		}
	});

	it("fails when the upload reports success but no build carries the build", async () => {
		const { client } = fakeClient({ deployments: [] });
		const runner = recordingRunner();
		const result = await stageVercelBuild({
			checkout: fixtureCheckout,
			authorizePublication: async () => undefined,
			run: runner.run,
			client,
			project: "hobo-ci",
			cwd: "/repo",
			head: SHA,
			buildId: BUILD,
			sha: SHA,
			emit: () => {},
		});
		expect(result).toMatchObject({
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.stageFailed,
		});
	});
});

describe("promoting the staged build", () => {
	it("points production at the newest build staged for the build, by the canonical project id, and names what it replaced", async () => {
		const state = {
			deployments: [
				staged({ id: "dpl_older", createdAt: 1 }),
				staged(),
				staged({
					id: "dpl_other",
					meta: { hoboBuild: "frt_other", hoboSha: SHA },
				}),
			],
			production: "dpl_live",
		};
		const { client, calls } = fakeClient(state);
		const result = await promoteStagedBuild({
			authorizePublication: async () => undefined,
			client,
			project: "hobo-ci",
			buildId: BUILD,
			sha: SHA,
			emit: () => {},
		});
		expect(result).toEqual({
			ok: true,
			deployment: staged(),
			projectId: PROJECT_ID,
			alreadyLive: false,
			previousDeploymentId: "dpl_live",
		});
		expect(calls).toContain(`list ${PROJECT_ID} production`);
		expect(calls).toContain(`promote ${PROJECT_ID} dpl_staged`);
		expect(await servesProduction(client, "hobo-ci", "dpl_staged")).toBe(true);
	});

	it("does nothing when production already serves the staged build", async () => {
		const { client, calls } = fakeClient({
			deployments: [staged()],
			production: "dpl_staged",
		});
		const result = await promoteStagedBuild({
			authorizePublication: async () => undefined,
			client,
			project: "hobo-ci",
			buildId: BUILD,
			sha: SHA,
			emit: () => {},
		});
		expect(result).toMatchObject({ ok: true, projectId: PROJECT_ID });
		expect(result.ok && "previousDeploymentId" in result).toBe(false);
		expect(calls.some((call) => call.startsWith("promote"))).toBe(false);
	});

	it("refuses to promote when nothing was staged for the build: production never builds", async () => {
		const { client, calls } = fakeClient({ deployments: [] });
		const result = await promoteStagedBuild({
			authorizePublication: async () => undefined,
			client,
			project: "hobo-ci",
			buildId: BUILD,
			sha: SHA,
			emit: () => {},
		});
		expect(result).toMatchObject({
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.notStaged,
		});
		expect(calls.some((call) => call.startsWith("promote"))).toBe(false);
	});

	it("refuses a staged build of another commit, or one not READY", async () => {
		const wrongCommit = fakeClient({
			deployments: [
				staged({ meta: { hoboBuild: BUILD, hoboSha: "e".repeat(40) } }),
			],
		});
		expect(
			await promoteStagedBuild({
				authorizePublication: async () => undefined,
				client: wrongCommit.client,
				project: "hobo-ci",
				buildId: BUILD,
				sha: SHA,
				emit: () => {},
			}),
		).toMatchObject({ ok: false, code: VERCEL_PREBUILT_REFUSAL.notStaged });
		const building = fakeClient({
			deployments: [staged({ readyState: "BUILDING" })],
		});
		expect(
			await promoteStagedBuild({
				authorizePublication: async () => undefined,
				client: building.client,
				project: "hobo-ci",
				buildId: BUILD,
				sha: SHA,
				emit: () => {},
			}),
		).toMatchObject({
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.stagedNotReady,
		});
	});

	it("reports Vercel's refusal to promote as a typed failure", async () => {
		const { client } = fakeClient({
			deployments: [staged()],
			production: "dpl_live",
			promoteRefusal: new Error("409 deployment_not_ready"),
		});
		const result = await promoteStagedBuild({
			authorizePublication: async () => undefined,
			client,
			project: "hobo-ci",
			buildId: BUILD,
			sha: SHA,
			emit: () => {},
		});
		expect(result).toMatchObject({
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.promoteFailed,
		});
	});
});

describe("the CLI's environment", () => {
	it("drops every credential-looking variable and Vercel's own, then adds the deploy coordinates", () => {
		const env = vercelBuildEnvironment(
			{
				PATH: "/bin",
				HOME: "/home/runner",
				PNPM_HOME: "/pnpm",
				GITHUB_TOKEN: "ghs_secret",
				NPM_AUTH: "x",
				SOME_API_KEY: "k",
				ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc",
				VERCEL_TOKEN: "stale",
				UNDEFINED: undefined,
			},
			{ VERCEL_TOKEN: "fresh", VERCEL_PROJECT_ID: "hobo-ci" },
		);
		expect(env).toEqual({
			PATH: "/bin",
			HOME: "/home/runner",
			PNPM_HOME: "/pnpm",
			NO_COLOR: "1",
			CI: "1",
			VERCEL_TOKEN: "fresh",
			VERCEL_PROJECT_ID: "hobo-ci",
		});
	});
});

describe("the staging checkout's Vercel output", () => {
	it("is staged by one delivery at a time, so a concurrent one cannot remove the bundle mid-build", async () => {
		const checkout = mkdtempSync(path.join(tmpdir(), "hobo-stage-"));
		mkdirSync(path.join(checkout, "deploy"));
		const file = path.join(checkout, "deploy", "secret-store.binding.json");
		writeFileSync(
			path.join(checkout, "vercel.json"),
			JSON.stringify({ functions: { "api/relay.ts": {} } }),
		);
		const output = path.join(
			checkout,
			".vercel/output/functions/api/relay.func/deploy",
		);
		const built: string[] = [];
		const stage = (text: string) => {
			const run: VercelBuildRunner = async (args) => {
				if (args[0] === "build") {
					await new Promise((resolve) => setTimeout(resolve, 20));
					built.push(existsSync(file) ? readFileSync(file, "utf8") : "missing");
					mkdirSync(output, { recursive: true });
					writeFileSync(path.join(output, path.basename(file)), text);
				}
				return {
					code: 0,
					stdout: args[0] === "deploy" ? staged().url : "",
					stderr: "",
				};
			};
			return stageVercelBuild({
				checkout: fixtureCheckout,
				authorizePublication: async () => undefined,
				run,
				client: fakeClient({ deployments: [staged()] }).client,
				project: "hobo-ci",
				cwd: checkout,
				head: SHA,
				buildId: BUILD,
				sha: SHA,
				emit: () => {},
				bundle: { file, text },
				removeOutput: () => {},
			});
		};
		try {
			const results = await Promise.all([stage("first"), stage("second")]);
			expect(results.every((result) => result.ok)).toBe(true);
			expect(built.sort()).toEqual(["first", "second"]);
			expect(existsSync(file)).toBe(false);
		} finally {
			rmSync(checkout, { recursive: true, force: true });
		}
	});

	it("retains a verified upload receipt if cleanup fails", async () => {
		const events: string[] = [];
		const runner = recordingRunner();
		let removed = false;
		const result = await stageVercelBuild({
			checkout: async (cwd) => ({
				cwd,
				unchanged: async () => true,
				close: async () => {
					throw Error("private detail");
				},
			}),
			authorizePublication: async () => undefined,
			run: runner.run,
			client: fakeClient({ deployments: [staged()] }).client,
			project: "hobo-ci",
			cwd: "/repo",
			head: SHA,
			buildId: BUILD,
			sha: SHA,
			emit: (message) => events.push(message),
			removeOutput: () => {
				if (removed) throw Error("private detail");
				removed = true;
			},
		});
		expect(result).toEqual({ ok: true, deployment: staged() });
		expect(runner.runs.map((run) => run.args[0])).toEqual([
			"pull",
			"build",
			"deploy",
		]);
		expect(
			events.filter((line) => line.includes("cleanup failed")),
		).toHaveLength(2);
		expect(events.join(" ")).not.toContain("private detail");
	});

	it("is removed before and after staging, whatever the outcome", async () => {
		for (const exitCodes of [{}, { build: 1 }]) {
			const removed: string[] = [];
			const { client } = fakeClient({ deployments: [staged()] });
			await stageVercelBuild({
				checkout: fixtureCheckout,
				authorizePublication: async () => undefined,
				run: recordingRunner(exitCodes).run,
				client,
				project: "hobo-ci",
				cwd: "/repo",
				head: SHA,
				buildId: BUILD,
				sha: SHA,
				emit: () => {},
				removeOutput: (directory) => removed.push(directory),
			});
			expect(removed).toEqual(["/repo/.vercel", "/repo/.vercel"]);
		}
	});

	it("marks a build production already serves as already live, with no rollback target", async () => {
		const { client } = fakeClient({
			deployments: [staged()],
			production: "dpl_staged",
		});
		expect(
			await promoteStagedBuild({
				authorizePublication: async () => undefined,
				client,
				project: "hobo-ci",
				buildId: BUILD,
				sha: SHA,
				emit: () => {},
			}),
		).toEqual({
			ok: true,
			deployment: staged(),
			projectId: PROJECT_ID,
			alreadyLive: true,
		});
	});
});

function committedSource(cwd: string) {
	const git = (directory: string, ...args: string[]) =>
		execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
	const commit = (directory: string) => {
		git(
			directory,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.test",
			"commit",
			"-qm",
			"fixture",
		);
		return git(directory, "rev-parse", "HEAD");
	};
	const module = path.join(cwd, "external/lib");
	const relay = path.join(cwd, "apps/relay");
	mkdirSync(module, { recursive: true });
	mkdirSync(path.join(relay, "deploy"), { recursive: true });
	git(cwd, "init", "-q");
	git(module, "init", "-q");
	writeFileSync(path.join(module, "source"), "library");
	git(module, "add", "source");
	const linked = commit(module);
	writeFileSync(
		path.join(relay, "vercel.json"),
		JSON.stringify({ functions: { "api/relay.ts": {} } }),
	);
	writeFileSync(path.join(relay, "deploy/yard.ts"), "export {};");
	writeFileSync(path.join(cwd, ".gitignore"), ".vercel/local\n");
	git(cwd, "add", ".gitignore", "apps");
	git(
		cwd,
		"update-index",
		"--add",
		"--cacheinfo",
		`160000,${linked},external/lib`,
	);
	return commit(cwd);
}

describe("publication from a pinned Git checkout", () => {
	it.each([
		"clean",
		"owner changed",
		"scratch changed",
		"submodule changed",
		"uninitialized",
		"build failed",
		"outside",
	])(
		"isolates generated files and verifies both checkouts: %s",
		async (scenario) => {
			const cwd = mkdtempSync(path.join(tmpdir(), "hobo-owner-source-"));
			const relay = path.join(cwd, "apps/relay");
			const relative = "apps/relay/deploy/secret-store.binding.json";
			const local = path.join(cwd, ".vercel/local");
			const calls: string[] = [];
			let scratch = "";
			try {
				const sha = committedSource(cwd);
				mkdirSync(path.dirname(local));
				writeFileSync(local, "preserve");
				await verifyCheckout(relay, sha);
				if (scenario === "uninitialized")
					rmSync(path.join(cwd, "external/lib"), { recursive: true });
				const run: VercelBuildRunner = async (args, options) => {
					scratch = options.cwd;
					expect(scratch).not.toBe(cwd);
					expect(existsSync(path.join(scratch, ".vercel/local"))).toBe(false);
					expect(
						readFileSync(path.join(scratch, "external/lib/source"), "utf8"),
					).toBe("library");
					calls.push(args[0] ?? "");
					if (args[0] === "build") {
						const binding = path.join(scratch, relative);
						expect(readFileSync(binding, "utf8")).toBe("binding");
						for (const name of [
							`.vercel/output/functions/api/relay.func/${relative}`,
							"apps/relay/.vercel/node/package-manifest.json",
							"external/lib/.turbo/turbo-build.log",
						]) {
							const target = path.join(scratch, name);
							mkdirSync(path.dirname(target), { recursive: true });
							writeFileSync(target, "binding");
						}
						if (scenario === "owner changed")
							writeFileSync(path.join(cwd, "external/lib/untracked"), "other");
						if (scenario === "scratch changed")
							writeFileSync(
								path.join(scratch, "apps/relay/deploy/yard.ts"),
								"other",
							);
						if (scenario === "submodule changed")
							writeFileSync(path.join(scratch, "external/lib/source"), "other");
					}
					return {
						code: args[0] === "build" && scenario === "build failed" ? 1 : 0,
						stdout: staged().url,
						stderr: "",
					};
				};
				const result = await stageVercelBuild({
					cwd,
					sha,
					head: sha,
					run,
					project: PROJECT_ID,
					buildId: BUILD,
					client: fakeClient({
						deployments: [staged({ meta: { hoboBuild: BUILD, hoboSha: sha } })],
					}).client,
					emit: () => {},
					bundle: {
						file: path.join(
							cwd,
							scenario === "outside" ? "../outside.json" : relative,
						),
						text: "binding",
					},
					authorizePublication: async () => {
						calls.push("authorize");
						expect(readFileSync(local, "utf8")).toBe("preserve");
						try {
							await verifyCheckout(relay, sha);
						} catch {
							return { ok: false, code: "owner_changed", message: "Stop" };
						}
						return undefined;
					},
				});
				if (scenario === "clean") {
					expect(result.ok).toBe(true);
					expect(calls).toEqual(["pull", "build", "authorize", "deploy"]);
				} else {
					const code =
						scenario === "build failed"
							? VERCEL_PREBUILT_REFUSAL.buildFailed
							: scenario === "owner changed"
								? "owner_changed"
								: VERCEL_PREBUILT_REFUSAL.checkoutMismatch;
					expect(result).toMatchObject({ ok: false, code });
					expect(calls).not.toContain("deploy");
					if (scenario === "uninitialized" || scenario === "outside")
						expect(calls).toEqual([]);
				}
				if (scratch) expect(existsSync(scratch)).toBe(false);
				expect(readFileSync(local, "utf8")).toBe("preserve");
				expect(existsSync(path.join(cwd, relative))).toBe(false);
				if (scenario !== "owner changed" && scenario !== "uninitialized")
					await verifyCheckout(relay, sha);
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		},
	);
});
