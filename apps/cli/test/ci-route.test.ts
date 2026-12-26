import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHoboCli } from "@hobo/commands";
import { afterEach, describe, expect, it } from "vitest";
import { createCanDeployCommand } from "../src/can-deploy-command.js";
import { createCiCommand } from "../src/ci-command.js";
import { runCiRoute } from "../src/ci-route.js";

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(
		directories
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	);
});

async function repository(
	files: Readonly<{ project?: string; facts?: string }> = {},
) {
	const root = await mkdtemp(join(tmpdir(), "hobo-ci-route-"));
	directories.push(root);
	await mkdir(join(root, ".hobo"));
	if (files.project !== undefined)
		await writeFile(join(root, ".hobo", "ci.json"), files.project);
	if (files.facts !== undefined)
		await writeFile(join(root, "facts.json"), files.facts);
	const cli = createHoboCli({
		commands: {
			"can-deploy": createCanDeployCommand(),
			ci: createCiCommand({
				env: {},
				git: async (args) => {
					if (args[0] === "rev-parse") return root;
					return "git@github.com:acme/app.git";
				},
			}),
		},
	});
	const route = async (...args: readonly string[]) => {
		const result = await cli.run(["ci", "route", ...args, "--json"], {
			cwd: root,
		});
		return { exitCode: result.exitCode, envelope: JSON.parse(result.stdout) };
	};
	return { root, cli, route };
}

const order = (...steps: readonly string[]): string =>
	JSON.stringify({ runnerOrder: { steps: steps.map((key) => ({ key })) } });

const STUDIO = {
	id: "m1",
	name: "studio",
	runsOn: "hobo-machine-m1",
	labels: ["self-hosted"],
	online: true,
	paused: false,
	slots: 1,
	busy: 0,
	sharing: "anyone",
	ownerId: "42",
	ownerCanRead: true,
	lastPickedAtMs: 0,
};
const USED_UP = { usedMinutes: 2000, includedMinutes: 2000 };
const LIMITED_ORDER = [
	{ key: "machine" },
	{ key: "github", minutesLimitPercent: 100 },
	{ key: "depot", spendLimitUsd: 50 },
];
const ASKS = [
	"--machine",
	"self-hosted",
	"--github",
	"ubuntu-24.04",
	"--depot",
	"depot-ubuntu-24.04",
];
const NO_MACHINE = {
	key: "machine",
	reason: "no_machine",
	detail: "self-hosted",
};
const NO_MINUTES = {
	key: "github",
	reason: "minutes_limit",
	detail: "2000 of 2000 included minutes used; the limit is 100%",
};
const VENDOR_DEPOT = {
	status: "vendor-list",
	provider: "depot",
	usdPerMinute: "0.006",
	billing: "per-second",
};

type PreviewCase = Readonly<{
	name: string;
	steps: readonly object[];
	facts: object;
	asks: readonly string[];
	winner: Readonly<{ step: string; runner: string }> | undefined;
	skipped: readonly Readonly<{
		key: string;
		reason: string;
		detail?: string;
	}>[];
	reasons: readonly string[];
	listPrice: object;
	priceText: string;
}>;

const PREVIEWS: readonly PreviewCase[] = [
	{
		name: "a machine is available",
		steps: LIMITED_ORDER,
		facts: { machines: [STUDIO], minutes: USED_UP, spendUsd: { depot: 1 } },
		asks: ASKS,
		winner: { step: "machine", runner: "hobo-machine-m1" },
		skipped: [],
		reasons: [],
		listPrice: {
			status: "unknown",
			reason: expect.stringContaining("(machine) is unmetered here"),
		},
		priceText: "its cost is unknown, not zero",
	},
	{
		name: "the included minutes are used up",
		steps: LIMITED_ORDER,
		facts: { minutes: USED_UP, spendUsd: { depot: 12.5 } },
		asks: ASKS,
		winner: { step: "depot", runner: "depot-ubuntu-24.04" },
		skipped: [NO_MACHINE, NO_MINUTES],
		reasons: ["2000 of 2000 included minutes used"],
		listPrice: VENDOR_DEPOT,
		priceText: "$0.006 a minute on depot, the vendor's list price",
	},
	{
		name: "a paid provider is at its cap and a later modeled one is not",
		steps: [...LIMITED_ORDER, { key: "blacksmith", spendLimitUsd: 20 }],
		facts: { minutes: USED_UP, spendUsd: { depot: 50, blacksmith: 3 } },
		asks: [...ASKS, "--blacksmith", "blacksmith-4vcpu-ubuntu-2404"],
		winner: { step: "blacksmith", runner: "blacksmith-4vcpu-ubuntu-2404" },
		skipped: [
			NO_MACHINE,
			NO_MINUTES,
			{
				key: "depot",
				reason: "spend_limit",
				detail: "$50.00 of $50 spent this month",
			},
		],
		reasons: ["$50.00 of $50 spent this month"],
		listPrice: {
			status: "modeled",
			provider: "blacksmith",
			usdPerMinute: "0.008",
			billing: "per-second",
		},
		priceText: "modeled by HoBo, not a price the vendor prints",
	},
	{
		name: "no runner is affordable",
		steps: LIMITED_ORDER,
		facts: { minutes: USED_UP, spendUsd: { depot: 61.2 } },
		asks: ASKS,
		winner: undefined,
		skipped: [
			NO_MACHINE,
			NO_MINUTES,
			{
				key: "depot",
				reason: "spend_limit",
				detail: "$61.20 of $50 spent this month",
			},
		],
		reasons: ["$61.20 of $50 spent this month"],
		listPrice: { status: "unknown", reason: "no runner can take the job" },
		priceText: "unknown: no runner can take the job",
	},
	{
		name: "a capped provider's bill is unknown and an unmetered label takes the job",
		steps: [{ key: "depot", spendLimitUsd: 50 }, { key: "tuist" }],
		facts: {},
		asks: ["--depot", "depot-ubuntu-24.04", "--tuist", "tuist-macos"],
		winner: { step: "tuist", runner: "tuist-macos" },
		skipped: [
			{
				key: "depot",
				reason: "spend_limit",
				detail: "spend is unknown; the limit is $50",
			},
		],
		reasons: ["spend is unknown; the limit is $50"],
		listPrice: {
			status: "unknown",
			reason:
				"tuist-macos (tuist) is unmetered here: the hosted per-minute price list has no entry for it, so its cost is unknown, not zero",
		},
		priceText: "tuist-macos (tuist) is unmetered here",
	},
];

describe("hobo ci route preview", () => {
	it.each(PREVIEWS)(
		"explains every step when $name",
		async ({
			steps,
			facts,
			asks,
			winner,
			skipped,
			reasons,
			listPrice,
			priceText,
		}) => {
			const { root, cli, route } = await repository({
				project: JSON.stringify({ runnerOrder: { steps } }),
				facts: JSON.stringify(facts),
			});
			const args = [...asks, "--facts", "facts.json"];
			const { exitCode, envelope } = await route(...args);
			const text = await cli.run(["ci", "route", ...args], { cwd: root });
			expect(text.exitCode).toBe(exitCode);
			expect(text.stdout + text.stderr).toContain(envelope.message);

			const { decision, receipt } = envelope.data;
			if (winner) {
				expect(exitCode).toBe(0);
				expect(decision).toMatchObject({ outcome: "routed", ...winner });
				expect(envelope.message).toContain(
					`Routed to ${winner.runner} (${winner.step}).`,
				);
			} else {
				expect(exitCode).not.toBe(0);
				expect(envelope.code).toBe("HOBO_CI_NO_RUNNER");
				expect(decision.outcome).toBe("none");
				expect(decision.runner).toBeUndefined();
				expect(envelope.message).toContain("No runner available.");
			}
			expect(decision.skipped ?? []).toEqual(skipped);
			for (const { key } of skipped)
				expect(envelope.message).toContain(`\n  ${key}: `);
			for (const reason of reasons) expect(envelope.message).toContain(reason);

			expect(receipt.listPrice).toEqual(listPrice);
			expect(envelope.message).toContain(priceText);
			expect(receipt).toMatchObject({
				mode: "preview",
				jobsStarted: 0,
				reservationsCreated: 0,
				reconciliation: "unknown",
				actualJobChargeUsd: null,
			});
			expect(envelope.message).toContain(
				"Preview started zero jobs and created zero reservations. Actual job charge and reconciliation are unknown.",
			);
		},
	);
});

describe("hobo ci route", () => {
	it("accepts new hosted provider flags and follows the committed order", async () => {
		const { route } = await repository({ project: order("tuist", "jog") });
		const { exitCode, envelope } = await route(
			"--jog",
			"auto",
			"--tuist",
			"tuist-macos",
		);
		expect(exitCode).toBe(0);
		expect(envelope.data.decision).toMatchObject({
			outcome: "routed",
			step: "tuist",
			runner: "tuist-macos",
		});
	});

	it("walks the default order when the repository has committed none", async () => {
		const { route } = await repository();
		const { exitCode, envelope } = await route(
			"--machine",
			"self-hosted",
			"--github",
			"ubuntu-24.04",
		);
		expect(exitCode).toBe(0);
		expect(envelope.data.source).toBe("default");
		expect(envelope.data.request.repository).toBe("acme/app");
		expect(envelope.data.decision).toEqual({
			outcome: "routed",
			runner: "ubuntu-24.04",
			step: "github",
			skipped: [
				{ key: "fleet", reason: "not_configured" },
				{ key: "machine", reason: "no_machine", detail: "self-hosted" },
			],
		});
		expect(envelope.message).toContain(
			"Runner order (default): fleet → machine → github",
		);
		expect(envelope.message).toContain("Routed to ubuntu-24.04 (github).");
		expect(envelope.message).toContain(
			"machine: no connected machine has those labels (self-hosted)",
		);
		expect(envelope.message).toContain("No --facts given");
	});

	it("routes Jog by declared size and falls through on malformed sizes and forks", async () => {
		const { route } = await repository({
			project: order("jog", "github"),
			facts: JSON.stringify({
				repositoryAccess: ["jog", "jog-4vcpu"].map((label) => ({
					provider: "jog",
					label,
					repository: "acme/app",
					visibility: "private",
					ownerType: "user",
					enabled: true,
					installed: true,
					repositorySelected: true,
					previouslyPublic: false,
					creditsAvailable: true,
					sizeAvailable: true,
					observedAt: new Date().toISOString(),
				})),
			}),
		});
		const choose = (label: string, ...flags: string[]) =>
			route(
				"--jog",
				label,
				"--github",
				"ubuntu-24.04",
				"--facts",
				"facts.json",
				...flags,
			);
		expect((await choose("auto")).envelope.data.decision).toMatchObject({
			outcome: "routed",
			step: "jog",
			runner: "jog",
		});
		expect((await choose("jog-4vcpu")).envelope.data.decision).toMatchObject({
			step: "jog",
			runner: "jog-4vcpu",
		});
		expect((await choose("jog-3vcpu")).envelope.data.decision.step).toBe(
			"github",
		);
		expect((await choose("jog", "--fork")).envelope.data.decision.step).toBe(
			"github",
		);
	});

	it("walks the committed order and shows its limits", async () => {
		const { route } = await repository({
			project: JSON.stringify({
				runnerOrder: {
					steps: [
						{ key: "github", minutesLimitPercent: 80 },
						{ key: "depot", spendLimitUsd: 50 },
					],
				},
			}),
			facts: JSON.stringify({
				minutes: { usedMinutes: 1900, includedMinutes: 2000 },
				spendUsd: { depot: 12.5 },
			}),
		});
		const { exitCode, envelope } = await route(
			"--github",
			"ubuntu-24.04",
			"--depot",
			"auto",
			"--facts",
			"facts.json",
		);
		expect(exitCode).toBe(0);
		expect(envelope.data.source).toBe("committed");
		expect(envelope.data.decision).toMatchObject({
			outcome: "routed",
			runner: "depot-ubuntu-24.04",
			step: "depot",
			skipped: [{ key: "github", reason: "minutes_limit" }],
		});
		expect(envelope.message).toContain(
			"Runner order (.hobo/ci.json): github (under 80% of included minutes) → depot (under $50 a month)",
		);
		expect(envelope.data.receipt).toMatchObject({
			mode: "preview",
			quotedUsage: {
				includedMinutes: 2000,
				usedMinutes: 1900,
				monthlySpendUsd: { depot: 12.5 },
			},
			jobsStarted: 0,
			reservationsCreated: 0,
			reconciliation: "unknown",
			actualJobChargeUsd: null,
		});
		expect(envelope.message).toContain("Included minutes: 1900 used of 2000.");
		expect(envelope.message).toContain(
			"Reported monthly spend (USD): depot 12.5.",
		);
		expect(envelope.message).toContain(
			"Actual job charge and reconciliation are unknown.",
		);
		expect(envelope.message).not.toContain("No --facts given");
	});

	it("accepts an absolute facts path", async () => {
		const { root, route } = await repository({ facts: "{}" });
		const { exitCode, envelope } = await route(
			"--github",
			"ubuntu-24.04",
			"--facts",
			join(root, "facts.json"),
		);
		expect(exitCode).toBe(0);
		expect(envelope.data.decision).toMatchObject({
			outcome: "routed",
			step: "github",
		});
		expect(envelope.data.request.runId).toBe("1");
	});

	it("refuses boolean and array values where route text is required", async () => {
		const { root } = await repository();
		for (const options of [
			{ event: true },
			{ facts: ["facts.json"] },
			{ github: ["ubuntu-24.04"] },
		]) {
			const result = await runCiRoute({
				cwd: root,
				repository: "acme/app",
				options,
			});
			expect(result).toMatchObject({ ok: false, code: "HOBO_CLI_USAGE" });
			expect(result.message).toContain("takes a text value");
		}
	});

	it("uses machines, the fleet and a retry from the facts file", async () => {
		const machine = {
			id: "m1",
			name: "studio",
			runsOn: "hobo-local-host",
			labels: ["self-hosted", "macOS", "ARM64"],
			online: true,
			paused: false,
			slots: 1,
			busy: 0,
			sharing: "anyone",
			ownerId: "42",
			ownerCanRead: true,
			lastPickedAtMs: 0,
		};
		const { route } = await repository({
			project: order("fleet", "machine"),
			facts: JSON.stringify({
				fleet: { enabled: true, taking: true, isolated: true },
				machines: [machine],
				first: "machine",
			}),
		});
		const { exitCode, envelope } = await route(
			"--fleet",
			"hobo",
			"--machine",
			"self-hosted,macOS",
			"--facts",
			"facts.json",
		);
		expect(exitCode).toBe(0);
		expect(envelope.data.decision).toEqual({
			outcome: "routed",
			runner: "hobo-local-host",
			step: "machine",
			machineId: "m1",
		});
		expect(envelope.message).toContain("Routed to hobo-local-host (machine).");
	});

	it("fails with the reason when nothing can take the job", async () => {
		const { route } = await repository({ project: order("machine") });
		const { exitCode, envelope } = await route(
			"--machine",
			"self-hosted",
			"--depot",
			"depot-ubuntu-24.04",
			"--public",
		);
		expect(exitCode).not.toBe(0);
		expect(envelope.ok).toBe(false);
		expect(envelope.code).toBe("HOBO_CI_NO_RUNNER");
		expect(envelope.message).toContain(
			"No runner available. machine: the repository is public. Not in the runner order, so never tried: depot.",
		);
		expect(envelope.message).toContain(
			"Passed over:\n  machine: the repository is public",
		);
		expect(envelope.message).toContain(
			"Not in the runner order, so never tried: depot.\nNo --facts given:",
		);
		expect(envelope.data.decision.outcome).toBe("none");
		expect(envelope.data.request.private).toBeUndefined();
	});

	it("accepts the route parser's array form of --runs-on", async () => {
		const { route } = await repository({ project: order("runs-on") });
		const { exitCode, envelope } = await route(
			"--runs-on",
			"runs-on=7/runner=2cpu-linux-x64",
		);
		expect(exitCode).toBe(0);
		expect(envelope.data.request.inputs).toEqual([
			{ key: "runs-on", labels: ["runs-on=7/runner=2cpu-linux-x64"] },
		]);
		expect(envelope.data.decision).toMatchObject({
			outcome: "routed",
			runner: "runs-on=7/runner=2cpu-linux-x64",
			step: "runs-on",
		});
	});

	it("treats a relay with no inputs as any runner type", async () => {
		const { route } = await repository({ project: order("runs-on", "github") });
		const { envelope } = await route();
		expect(envelope.data.decision).toMatchObject({
			outcome: "routed",
			runner: "runs-on=1/runner=2cpu-linux-x64",
			step: "runs-on",
		});
		expect(envelope.message).toContain("Relay: no inputs");
	});

	it("refuses an existing project configuration that cannot be read", async () => {
		const { root, route } = await repository();
		await mkdir(join(root, ".hobo", "ci.json"));
		const { exitCode, envelope } = await route("--github", "ubuntu-24.04");
		expect(exitCode).not.toBe(0);
		expect(envelope.code).toBe("HOBO_CI_RUNNER_ORDER_INVALID");
		expect(envelope.message).toContain("cannot read .hobo/ci.json");
	});

	it("refuses a non-object project document instead of using the default order", async () => {
		const { route } = await repository({ project: "[]" });
		const { exitCode, envelope } = await route("--github", "ubuntu-24.04");
		expect(exitCode).not.toBe(0);
		expect(envelope.code).toBe("HOBO_CI_RUNNER_ORDER_INVALID");
		expect(envelope.message).toContain("the project file is not a JSON object");
	});

	it.skipIf(process.platform === "win32")(
		"refuses a dangling project configuration link",
		async () => {
			const { root, route } = await repository();
			await symlink("missing.json", join(root, ".hobo", "ci.json"));
			const { exitCode, envelope } = await route("--github", "ubuntu-24.04");
			expect(exitCode).not.toBe(0);
			expect(envelope.code).toBe("HOBO_CI_RUNNER_ORDER_INVALID");
		},
	);

	it("refuses to route on a committed order that is broken", async () => {
		const { route } = await repository({
			project: order("machine", "machine"),
		});
		const { exitCode, envelope } = await route("--github", "ubuntu-24.04");
		expect(exitCode).not.toBe(0);
		expect(envelope.code).toBe("HOBO_CI_RUNNER_ORDER_INVALID");
		expect(envelope.message).toContain(
			"the machine step appears more than once",
		);
		expect(envelope.data.decision).toBeUndefined();
	});

	it.each([
		[["--facts", "missing.json"], "cannot read missing.json"],
		[["--event", "Pull Request"], "--event takes a GitHub event name"],
		[["--github", " , "], "--github needs at least one runner label"],
		[["extra"], "takes no positional arguments"],
	])("reports a usage error for %j", async (args, message) => {
		const { route } = await repository();
		const { exitCode, envelope } = await route(...args);
		expect(exitCode).not.toBe(0);
		expect(envelope.code).toBe("HOBO_CLI_USAGE");
		expect(envelope.message).toContain(message);
	});

	it.each([
		["{not json", "is not JSON"],
		['{"fleet":{"enabled":true}}', "is not a facts document (fleet.taking"],
		['{"surprise":1}', "is not a facts document"],
	])("refuses a facts file holding %s", async (facts, message) => {
		const { route } = await repository({ facts });
		const { envelope } = await route("--facts", "facts.json");
		expect(envelope.code).toBe("HOBO_CLI_USAGE");
		expect(envelope.message).toContain(message);
	});

	it("lists the command in help", async () => {
		const { cli, root } = await repository();
		const help = await cli.run(["ci"], { cwd: root });
		expect(help.stdout).toContain("hobo ci route");
	});
});
describe("can-deploy runner", () => {
	it("runs the installed preflight without a writable Yard or a Bindle", async () => {
		const { root } = await repository({ facts: JSON.stringify({ request }) });
		const launcher = fileURLToPath(
			new URL("../dist/bin/hobo-launcher.js", import.meta.url),
		);
		const result = spawnSync(
			process.execPath,
			[launcher, "can-deploy", "runner", "facts.json", "--json"],
			{
				cwd: root,
				env: {
					...process.env,
					HOBO_HOME: join(root, "facts.json", "unavailable"),
				},
				encoding: "utf8",
				timeout: 30000,
			},
		);
		expect(result.status).not.toBe(0);
		expect(result.stdout, result.stderr).toContain("HOBO_CI_RUNNER_UNKNOWN");
		expect(JSON.parse(result.stdout).data.reasons).toContain("evidence.scope");
	}, 35000);
	it.each([
		{ argv: ["can-deploy"], mode: "required" },
		{ argv: ["can-deploy", "runners", "facts.json"], mode: "required" },
		{
			argv: ["can-deploy", "runner", "facts.json", "unexpected"],
			mode: "required",
		},
		{ argv: ["can-deploy", "runner", "facts.json"], mode: "unrecognized" },
		{ argv: ["ci", "verify-runner", "--permissions-only"], mode: "required" },
	])(
		"keeps the session gate for $argv with mode $mode",
		async ({ argv, mode }) => {
			const { root } = await repository({ facts: JSON.stringify({ request }) });
			const launcher = fileURLToPath(
				new URL("../dist/bin/hobo-launcher.js", import.meta.url),
			);
			const result = spawnSync(
				process.execPath,
				[launcher, ...argv, "--json"],
				{
					cwd: root,
					env: {
						...process.env,
						CI: "true",
						HOBO_SESSION_MODE: mode,
						HOBO_HOME: join(root, "empty-home"),
					},
					encoding: "utf8",
					timeout: 30000,
				},
			);
			expect(result.status).toBe(1);
			expect(JSON.parse(result.stdout).code).toBe("HOBO_SESSION_REQUIRED");
		},
		35000,
	);
	const request = {
		provider: "jog",
		label: "jog-4vcpu",
		repository: "acme/app",
		event: "merge_group",
		visibility: "public",
		fork: false,
		runId: "94",
		attempt: 1,
	};
	const row = {
		provider: "jog",
		label: "jog-4vcpu",
		repository: "ACME/App",
		ownerType: "organization",
		visibility: "public",
		installed: true,
		enabled: true,
		repositorySelected: true,
		creditsAvailable: true,
		sizeAvailable: true,
		waitlisted: false,
		runnerGroup: { allowPublic: true, repositories: "all", workflows: "all" },
		run: {
			event: "merge_group",
			runId: "94",
			attempt: 1,
			actor: "write",
			triggeringActor: "admin",
		},
	};
	it("requires a job for scoped machines in route and admission checks", async () => {
		const { root, cli, route } = await repository({
			project: JSON.stringify({ jobs: { build: { machine: { vcpus: 8 } } } }),
			facts: JSON.stringify({
				request,
				repositoryAccess: [{ ...row, observedAt: new Date().toISOString() }],
			}),
		});
		const preview = await route(
			"--public",
			"--event",
			"merge_group",
			"--facts",
			"facts.json",
		);
		expect(preview.exitCode).not.toBe(0);
		expect(preview.envelope.message).toContain("job name");
		const checked = await cli.run(
			["can-deploy", "runner", "facts.json", "--json"],
			{ cwd: root },
		);
		expect(checked.exitCode).not.toBe(0);
		expect(checked.stdout).toContain("job name");
	});

	it("resolves one Bindle manifest for route and can-deploy with no runner order", async () => {
		const workflow = ".github/workflows/ci.yml";
		const labels = { vcpus: "4", memoryGb: "16", arch: "x64", os: "linux" };
		const { root, cli, route } = await repository({
			project: JSON.stringify({
				definitions: { machines: { standard: { requirements: { labels } } } },
				workflows: {
					[workflow]: {
						jobs: {
							build: { machine: { $ref: "#/definitions/machines/standard" } },
						},
					},
					".github/workflows/mobile.yml": {
						jobs: { build: { machine: { arch: "arm64" } } },
					},
				},
			}),
			facts: JSON.stringify({
				request,
				workflow,
				job: "build",
				repositoryAccess: [{ ...row, observedAt: new Date().toISOString() }],
			}),
		});
		const args = [
			"--public",
			"--event",
			"merge_group",
			"--facts",
			"facts.json",
		];
		const preview = await route(...args);
		expect(preview.envelope.data.decision).toMatchObject({
			step: "jog",
			runner: "jog-4vcpu",
		});
		expect(preview.envelope.data.machineManifest.requirements.labels).toEqual(
			labels,
		);
		const checked = await cli.run(
			["can-deploy", "runner", "facts.json", "--json"],
			{ cwd: root },
		);
		expect(checked.exitCode, checked.stdout).toBe(0);
		expect(JSON.parse(checked.stdout).data.machineManifest).toEqual(
			preview.envelope.data.machineManifest,
		);
		expect(
			(await route(...args, "--workflow", ".github/workflows/mobile.yml"))
				.exitCode,
		).not.toBe(0);
	});
	const project = JSON.stringify({
		runnerOrder: {
			steps: [{ key: "jog" }, { key: "github" }],
			machine: { vcpus: 4, memoryGb: 16 },
		},
	});
	it.each([
		[{}, "allowed"],
		[{ repositorySelected: false }, "denied"],
		[{ repository: "acme/other" }, "unknown"],
		[{ waitlisted: true }, "denied"],
		[{ creditsAvailable: false }, "denied"],
		[{ runnerGroup: { ...row.runnerGroup, allowPublic: false } }, "denied"],
	] as const)("aligns preflight and route for %j", async (patch, expected) => {
		const facts = JSON.stringify({
			request,
			repositoryAccess: [
				{ ...row, observedAt: new Date().toISOString(), ...patch },
			],
		});
		const { root, cli, route } = await repository({ project, facts });
		const result = await cli.run(
			["can-deploy", "runner", "facts.json", "--json"],
			{ cwd: root },
		);
		const envelope = JSON.parse(result.stdout);
		expect(envelope.data?.outcome, result.stdout).toBe(expected);
		expect(result.exitCode === 0).toBe(expected === "allowed");
		const preview = await route(
			"--public",
			"--event",
			"merge_group",
			"--facts",
			"facts.json",
		);
		expect(preview.envelope.data.decision.step).toBe(
			expected === "allowed" ? "jog" : "github",
		);
		if (expected !== "allowed")
			expect(preview.envelope.data.decision.skipped[0].detail).toContain(
				envelope.data.reasons[0],
			);
	});
	it("will not let a project or global toggle grant service", async () => {
		const { route } = await repository({
			project,
			facts: JSON.stringify({ publicOptIn: ["jog"] }),
		});
		expect(
			(await route("--public", "--facts", "facts.json")).envelope.data.decision
				.step,
		).toBe("github");
	});
	it("fails closed on invalid snapshots and misspelled subcommands", async () => {
		const { root, cli } = await repository({
			facts: JSON.stringify({
				request,
				repositoryAccess: [{ ...row, secret: "never echo" }],
			}),
		});
		for (const args of [
			["runner", "facts.json"],
			["runners", "facts.json"],
			["runner", "absent.json"],
		]) {
			const result = await cli.run(["can-deploy", ...args, "--json"], {
				cwd: root,
			});
			expect(result.exitCode).not.toBe(0);
			expect(result.stdout).not.toContain("never echo");
		}
	});
	it("selects an unknown label for a probe and uses the learned capacity on the next walk", async () => {
		const { route, root } = await repository({
			project: JSON.stringify({
				runnerOrder: {
					steps: [{ key: "fleet" }, { key: "github" }],
					jobMachines: { build: { vcpus: 8, unknown: "probe" } },
				},
			}),
			facts: JSON.stringify({
				fleet: { enabled: true, taking: true, isolated: true },
			}),
		});
		const run = () => route("--facts", "facts.json", "--job", "build");
		const first = await run();
		expect(first.envelope.data.decision.skipped[0]).toMatchObject({
			key: "fleet",
			reason: "machine_probe",
			detail: "hobo",
		});
		expect(first.exitCode).not.toBe(0);
		await writeFile(
			join(root, "facts.json"),
			JSON.stringify({
				fleet: { enabled: true, taking: true, isolated: true },
				machineInventory: [
					{
						repository: "acme/app",
						provider: "fleet",
						label: "hobo",
						observedAt: new Date().toISOString(),
						capacity: { vcpus: 8, memoryGb: 32, arch: "x64", os: "linux" },
					},
				],
			}),
		);
		expect((await run()).envelope.data.decision.step).toBe("fleet");
	});
});
