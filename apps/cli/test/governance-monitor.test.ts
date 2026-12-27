import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ComplianceState, ReconcileStatus } from "@hobo/cd-core";
import { createHoboCli } from "@hobo/commands";
import type { JsonObject } from "@hobo/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { CdGovernanceProposal } from "../src/_generated/cue/hobo/types.js";
import {
	createGovernanceMonitor,
	GOVERNANCE_SOURCES,
	governanceOpener,
} from "../src/governance-monitor.js";
import { monitorTargetOf } from "../src/local-observations.js";
import { localOperatorAuth } from "../src/mcp-stdio.js";
import {
	GOVERNED,
	governanceHome,
	openGovernanceJournal,
	QUIET,
	seedGovernance,
} from "./support/governance-journal.js";

const OWNER = "Platform team";
const MINUTE = 60000;
const HANGS = new Map([
	[5000, 1000],
	[15000, 1000],
	[MINUTE, 2000],
]);
type Place = Awaited<ReturnType<typeof governanceHome>>;
const bin = (name: string) =>
	fileURLToPath(new URL(`../dist/bin/${name}.js`, import.meta.url));
const environment = ({ home, topology }: Place) => ({
	PATH: process.env.PATH ?? "",
	HOME: home,
	HOBO_HOME: home,
	HOBO_CD_TOPOLOGY: topology,
});

function campShow(place: Place, camp: string = GOVERNED) {
	const shown = spawnSync(
		process.execPath,
		[bin("hobo"), "cd", "camp", "show", camp, "--format", "json"],
		{ cwd: place.home, env: environment(place), encoding: "utf8" },
	);
	expect(shown.status, shown.stderr + shown.stdout).toBe(0);
	const { data }: { data: { proposals: CdGovernanceProposal[] } } = JSON.parse(
		shown.stdout,
	);
	return data.proposals;
}

function serve(place: Place, ...flags: string[]) {
	const child = spawn(
		process.execPath,
		[
			bin("hobo-mcp"),
			"--monitor",
			place.home,
			"--camp",
			flags.length ? GOVERNED : "prod",
			...flags,
		],
		{ cwd: place.home, env: environment(place) },
	);
	onTestFinished(() => {
		child.kill("SIGKILL");
	});
	let errors = "";
	child.stderr.on("data", (chunk) => {
		errors += String(chunk);
	});
	const lines = createInterface({ input: child.stdout })[
		Symbol.asyncIterator
	]();
	async function nextLine() {
		const line = await lines.next();
		if (line.done) throw new Error("The MCP server closed before replying");
		return line.value;
	}
	let id = 0;
	return {
		child,
		errors: () => errors,
		async request(method: string, params: JsonObject = {}) {
			id += 1;
			child.stdin.write(
				`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
			);
			const value = await nextLine();
			return JSON.parse(value);
		},
		async overHttp() {
			const value = await nextLine();
			const { url, bearer }: { url: string; bearer: string } =
				JSON.parse(value);
			return async (method: string, params: JsonObject = {}) => {
				id += 1;
				const answer = await fetch(url, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: `Bearer ${bearer}`,
					},
					body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
				});
				return JSON.parse(await answer.text());
			};
		},
		async end() {
			child.stdin.end();
			expect(await once(child, "exit")).toEqual([0, null]);
		},
	};
}

const auditOf = ({ home }: Place) => join(home, "governance-audit.jsonl");
const audited = (place: Place) =>
	existsSync(auditOf(place))
		? readFileSync(auditOf(place), "utf8").trim().split("\n").length
		: 0;
const scanned = (place: Place, reads: number) =>
	vi.waitFor(() => expect(audited(place)).toBeGreaterThanOrEqual(reads), {
		timeout: 30000,
		interval: 100,
	});

describe("the built hobo-mcp with --govern", () => {
	it("records each finding once across a kill, a restart and a second observer", async () => {
		const place = await governanceHome();
		await seedGovernance(place);
		const first = serve(place, "--govern", OWNER);
		await vi.waitFor(() => expect(campShow(place)).toHaveLength(4), {
			timeout: 40000,
			interval: 250,
		});
		first.child.kill("SIGKILL");
		await once(first.child, "exit");
		const recorded = campShow(place);
		expect(recorded.map(({ source }) => source).sort()).toEqual(
			[...GOVERNANCE_SOURCES].sort(),
		);
		expect(new Set(recorded.map(({ owner }) => owner))).toEqual(
			new Set([OWNER]),
		);
		expect(first.errors().match(/new governance proposal/g)).toHaveLength(4);
		expect(statSync(auditOf(place)).mode & 0o777).toBe(0o600);

		const reads = audited(place);
		const again = [
			serve(place, "--govern", OWNER),
			serve(place, "--govern", OWNER),
		];
		await scanned(place, reads + 8);
		await Promise.all(again.map(({ end }) => end()));
		expect(campShow(place)).toEqual(recorded);
		for (const { errors } of again)
			expect(errors()).not.toContain("new governance proposal");
	}, 120000);

	it.each([
		["standard streams", []],
		["HTTP", ["--listen", "0"]],
	])(
		"serves only the governance sources, and refuses budget, over %s",
		async (_transport, listen) => {
			const place = await governanceHome();
			await seedGovernance(place);
			const host = serve(place, "--govern", OWNER, ...listen);
			const request = listen.length ? await host.overHttp() : host.request;
			const listed = await request("tools/list");
			const names: string[] = listed.result.tools.map(
				({ name }: { name: string }) => name,
			);
			expect(names.filter((name) => name !== "cd").sort()).toEqual(
				[...GOVERNANCE_SOURCES].sort(),
			);
			const read = async (name: string) =>
				(await request("tools/call", { name, arguments: {} })).result;
			const states = [];
			for (const source of GOVERNANCE_SOURCES) {
				const { content, isError } = await read(source);
				expect(isError, content[0].text).not.toBe(true);
				const [row] = JSON.parse(content[0].text).rows;
				states.push([row.state, row.amount]);
			}
			expect(states).toEqual([
				["unhealthy", 2],
				["unhealthy", undefined],
				["unhealthy", 1],
				["pending", undefined],
			]);
			for (const denied of ["governance-budget", "monitoring-health"])
				expect((await read(denied)).isError).toBe(true);
			await host.end();
		},
		60000,
	);

	it("observes and records nothing unless the operator asks", async () => {
		const place = await governanceHome();
		await seedGovernance(place);
		const host = serve(place);
		const { result } = await host.request("tools/list");
		expect(JSON.stringify(result)).not.toContain("governance-");
		await host.end();
		expect(campShow(place)).toEqual([]);
		expect(existsSync(auditOf(place))).toBe(false);
	}, 60000);
});

async function world() {
	const place = await governanceHome();
	let clock = Date.parse("2026-12-26T03:00:00.000Z");
	const journal = await openGovernanceJournal(place, () => clock);
	onTestFinished(() => journal.close());
	const warnings: string[] = [];
	const open = vi.fn(async () => ({
		governance: journal.governance,
		close: async () => {},
	}));
	const monitor = (camp: string = GOVERNED, cwd = place.home, tenant = "") =>
		createGovernanceMonitor({
			target: { cwd, camp, govern: OWNER },
			owner: OWNER,
			operator: localOperatorAuth(tenant ? { HOBO_MCP_TENANT: tenant } : {}),
			subjects: [],
			open,
			cli: createHoboCli(),
			audit: () => {},
			now: () => clock,
			sleep: async (ms, signal) => {
				await delay(HANGS.get(ms) ?? 100, undefined, { signal });
				clock += ms;
			},
			warn: (line) => warnings.push(line),
		});
	const { signal } = new AbortController();
	return {
		journal,
		open,
		monitor,
		warnings,
		scan: () => monitor().scan(signal),
		signal,
		advance: (ms: number) => {
			clock += ms;
		},
		proposals: async () =>
			(await journal.governance.proposals(GOVERNED)).proposals.map(
				({ source }) => source,
			),
	};
}

describe("what counts as the same finding", () => {
	it("keeps drift one finding while it lasts, and raises it again after it clears or changes", async () => {
		const { journal, scan, advance, proposals } = await world();
		await journal.observe(["web"]);
		await scan();
		advance(MINUTE);
		await journal.observe(["web"], "2");
		await scan();
		expect(await proposals()).toHaveLength(1);
		advance(MINUTE);
		await journal.observe(["web", "worker"], "2");
		await scan();
		expect(await proposals()).toHaveLength(2);
		advance(MINUTE);
		await journal.observe([], "2");
		await scan();
		expect(await proposals()).toHaveLength(2);
		advance(MINUTE);
		await journal.observe(["web"], "2");
		await scan();
		expect(await proposals()).toHaveLength(3);
		advance(MINUTE);
		await journal.observe(["stale"], "1");
		await scan();
		expect(await proposals()).toHaveLength(3);
	});

	it("keeps a violation one finding while it lasts, and ignores candidate posture", async () => {
		const { journal, scan, advance, proposals } = await world();
		await journal.comply(["bucket"]);
		await scan();
		advance(MINUTE);
		await journal.comply(["bucket"]);
		await journal.comply(["other"], true);
		await scan();
		expect(await proposals()).toEqual(["governance-violations"]);
		advance(MINUTE);
		await journal.comply([]);
		advance(MINUTE);
		await journal.comply(["bucket"]);
		await scan();
		expect(await proposals()).toHaveLength(2);
	});

	it("raises an unhealthy Camp again only after it recovers", async () => {
		const { journal, scan, advance, proposals } = await world();
		await journal.ready(false);
		await scan();
		advance(MINUTE);
		await journal.ready(false);
		await scan();
		expect(await proposals()).toEqual(["governance-health"]);
		advance(MINUTE);
		await journal.ready(true);
		await scan();
		expect(await proposals()).toHaveLength(1);
		advance(MINUTE);
		await journal.ready(false);
		await scan();
		expect(await proposals()).toHaveLength(2);
	});

	it("records one proposal for observers of the same journal in different project directories or MCP tenants", async () => {
		const { journal, monitor, signal, proposals } = await world();
		await journal.observe(["web"]);
		await monitor().scan(signal);
		await monitor(GOVERNED, "/work/other").scan(signal);
		await monitor(GOVERNED, undefined, "team-a").scan(signal);
		expect(await proposals()).toHaveLength(1);
	});

	it("treats a pass that inspected nothing as unknown, not as recovery", async () => {
		const { journal, scan, advance, proposals } = await world();
		const { CONVERGING, BLOCKED } = ReconcileStatus;
		const drift = async () => {
			const state = await journal.governance.read(GOVERNED);
			return state.drift?.(new AbortController().signal);
		};
		await journal.observe(["web"]);
		await scan();
		for (const status of [CONVERGING, BLOCKED]) {
			advance(MINUTE);
			await journal.observe([], "2", status);
			expect(await drift()).toBeUndefined();
			await scan();
			advance(MINUTE);
			await journal.observe(["web"], "2", status);
			expect((await drift())?.resources).toHaveLength(1);
			await scan();
		}
		expect(await proposals()).toHaveLength(1);
	});

	it("treats posture it could not evaluate as unknown, and counts only violations", async () => {
		const { journal, scan, advance, proposals } = await world();
		const compliance = async () => {
			const state = await journal.governance.read(GOVERNED);
			return state.compliance?.(new AbortController().signal);
		};
		await journal.comply(["bucket"]);
		expect((await compliance())?.findings).toHaveLength(1);
		await scan();
		advance(MINUTE);
		await journal.comply([], false, ComplianceState.UNKNOWN);
		expect(await compliance()).toBeUndefined();
		await scan();
		advance(MINUTE);
		await journal.comply(["bucket"]);
		await scan();
		expect(await proposals()).toHaveLength(1);
	});

	it("treats posture of a pass that inspected nothing as unknown, and of an emptied Camp as recovery", async () => {
		const { journal, scan, advance, proposals } = await world();
		const { NONCOMPLIANT, NOT_APPLICABLE } = ComplianceState;
		const passes = [
			{ status: ReconcileStatus.BLOCKED, proposed: 1 },
			{ status: ReconcileStatus.CONVERGED, proposed: 2 },
		];
		await journal.comply(["bucket"]);
		await scan();
		for (const { status, proposed } of passes) {
			advance(MINUTE);
			await journal.observe([], "1", status);
			await journal.comply(
				[],
				false,
				NOT_APPLICABLE,
				await journal.observedAt(),
			);
			await scan();
			advance(MINUTE);
			await journal.comply(["bucket"], false, NONCOMPLIANT);
			await scan();
			expect(await proposals()).toHaveLength(proposed);
		}
	});

	it("reports only this Camp's own approval, from when it was asked for", async () => {
		const { journal, advance } = await world();
		const approvals = async (camp = GOVERNED) => {
			const state = await journal.governance.read(camp);
			return (await state.approvals?.(new AbortController().signal)) ?? [];
		};
		const promotionId = await journal.propose([QUIET]);
		expect(await approvals()).toEqual([]);
		const [asked] = await approvals(QUIET);
		expect(asked?.requestId).toBe(promotionId);
		const wait = 3 * 24 * 60 * MINUTE;
		const delayed = await journal.replay(promotionId, async () => {
			expect(await approvals()).toEqual([]);
			advance(wait);
		});
		expect(await approvals()).toEqual([
			{
				status: "pending",
				requestId: delayed,
				requestedAtMs: (asked?.requestedAtMs ?? 0) + wait,
			},
		]);
	});

	it("records one proposal when two observers find it at the same time", async () => {
		const { journal, scan, proposals, warnings } = await world();
		await journal.observe(["web"]);
		await Promise.all([scan(), scan(), scan()]);
		expect(await proposals()).toEqual(["governance-drift"]);
		expect(warnings).toHaveLength(1);
	});

	it("raises an approval once it has waited 12 hours, before it expires", async () => {
		const { journal, scan, advance, proposals } = await world();
		await journal.propose();
		await scan();
		expect(await proposals()).toEqual([]);
		advance(12 * 60 * MINUTE);
		await journal.cd.promotions.tick(journal.ctx);
		await scan();
		await scan();
		expect(await proposals()).toEqual(["governance-approvals"]);
	});
});

it("keeps its tools listed and refuses their reads while the journal is unreadable", async () => {
	const place = await governanceHome();
	const host = serve(
		{ ...place, topology: join(place.home, "absent.json") },
		"--govern",
		OWNER,
	);
	expect(JSON.stringify(await host.request("tools/list"))).toContain(
		"governance-drift",
	);
	const { result } = await host.request("tools/call", {
		name: "governance-drift",
		arguments: {},
	});
	expect(result.isError).toBe(true);
	await host.end();
	expect(host.errors()).toContain("governance observation failed");
}, 60000);

it("proposes nothing for a Camp with no evidence, and refuses one the journal does not have", async () => {
	const { monitor, journal, signal } = await world();
	await monitor(QUIET).scan(signal);
	expect(await journal.governance.proposals(QUIET)).toEqual({ proposals: [] });
	await expect(monitor("deploy/absent").scan(signal)).rejects.toThrow(
		"no Camp deploy/absent",
	);
	const absent = monitor("deploy/absent");
	expect(absent.isCurrent(await absent.version())).toBe(true);
});

it("answers without evidence while the journal hangs, and does not retry a failure on every message", async () => {
	const { monitor, open, advance } = await world();
	open.mockReturnValueOnce(new Promise(() => {}));
	const hung = monitor();
	expect(hung.isCurrent(await hung.version())).toBe(true);
	const askedAt = performance.now();
	await hung.version();
	expect(performance.now() - askedAt).toBeLessThan(90);
	await vi.waitFor(
		async () => {
			advance(MINUTE);
			expect(await hung.version()).not.toBe("unavailable");
		},
		{ timeout: 10000 },
	);
	open.mockClear();
	open.mockRejectedValueOnce(new Error("down"));
	const failing = monitor();
	const unavailable = await failing.version();
	expect(await failing.version()).toBe(unavailable);
	expect(open).toHaveBeenCalledTimes(1);
	advance(MINUTE);
	expect(await failing.version()).not.toBe(unavailable);
});

it("gives up on a journal that hangs, reports it, and scans again", async () => {
	const { journal, monitor, open, warnings, proposals } = await world();
	await journal.observe(["web"]);
	const late = vi.fn(async () => {});
	let answer = () => {};
	open.mockReturnValueOnce(
		new Promise((resolve) => {
			answer = () => resolve({ governance: journal.governance, close: late });
		}),
	);
	open.mockResolvedValueOnce({
		governance: { ...journal.governance, read: () => new Promise(() => {}) },
		close: async () => {},
	});
	const stop = new AbortController();
	const watching = monitor().watch(stop.signal);
	await vi.waitFor(async () => expect(await proposals()).toHaveLength(1), {
		timeout: 10000,
	});
	await vi.waitFor(() => expect(warnings).toHaveLength(3));
	expect(warnings[0]).toContain("did not answer in 60 seconds");
	expect(warnings.at(-1)).toContain("working again");
	answer();
	await vi.waitFor(() => expect(late).toHaveBeenCalledTimes(1));
	open.mockReturnValue(new Promise(() => {}));
	open.mockClear();
	await vi.waitFor(() => expect(open).toHaveBeenCalled());
	const stoppedAt = performance.now();
	stop.abort();
	await watching;
	expect(performance.now() - stoppedAt).toBeLessThan(1000);
}, 20000);

it("uses the answer of a slow journal once it arrives, and closes it", async () => {
	const { journal, monitor, open, warnings } = await world();
	const close = vi.fn(async () => {});
	open.mockResolvedValueOnce({
		governance: {
			...journal.governance,
			read: async (camp) => {
				await delay(1500);
				return journal.governance.read(camp);
			},
		},
		close,
	});
	const slow = monitor();
	expect(await slow.version()).toBe("unavailable");
	await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
	expect(await slow.version()).not.toBe("unavailable");
	expect(open).toHaveBeenCalledTimes(1);
	expect(warnings).toEqual([]);
});

it("names a proposal that is recorded late, and keeps a scan whose host does not close", async () => {
	const { journal, monitor, open, signal, warnings } = await world();
	await journal.observe(["web"]);
	const waits = [2500, 1000];
	open.mockResolvedValueOnce({
		governance: {
			...journal.governance,
			propose: async (camp, proposal) => {
				await delay(waits.shift());
				return journal.governance.propose(camp, proposal);
			},
		},
		close: () => new Promise(() => {}),
	});
	await monitor().scan(signal);
	const named = warnings.filter((line) => line.includes("has a new"));
	expect(named).toHaveLength(1);
	expect(warnings.at(-1)).toContain("did not close");
}, 20000);

it("evaluates a TypeScript topology once for every scan, and again after it failed to load", async () => {
	const { home } = await governanceHome();
	const topology = join(home, "topology.mts");
	const evaluated = vi.fn();
	vi.stubGlobal("topologyEvaluated", evaluated);
	onTestFinished(() => {
		vi.unstubAllGlobals();
	});
	const open = governanceOpener(home, {
		HOBO_HOME: home,
		HOBO_CD_TOPOLOGY: topology,
	});
	await expect(open()).rejects.toThrow("could not be opened");
	writeFileSync(
		topology,
		`declare const topologyEvaluated: () => void;
topologyEvaluated();
export const camps = [
	{ campId: "deploy/prod", yardId: "deploy", provider: "simulated", envType: "production" },
];
`,
	);
	for (let scans = 0; scans < 3; scans += 1) await (await open()).close();
	expect(evaluated).toHaveBeenCalledTimes(1);
}, 60000);

it("keeps showing the proposals it can read beside one it cannot", async () => {
	const { journal, scan } = await world();
	await journal.observe(["web"]);
	await scan();
	const [known] = (await journal.governance.proposals(GOVERNED)).proposals;
	await journal.append(`cd-governance-${GOVERNED}`, [
		{ type: "governance.FindingProposed", data: { ...known, v: 2 } },
	]);
	expect(await journal.governance.proposals(GOVERNED)).toEqual({
		proposals: [known],
		unreadableProposals: 1,
	});
});

it("reports a journal it cannot open once, and says when it works again", async () => {
	const { monitor, open, warnings } = await world();
	open.mockRejectedValueOnce(new Error("The CD journal could not be opened"));
	open.mockRejectedValueOnce(new Error("The CD journal could not be opened"));
	const stop = new AbortController();
	const watching = monitor().watch(stop.signal);
	await vi.waitFor(() => expect(warnings).toHaveLength(2));
	stop.abort();
	await watching;
	expect(warnings).toEqual([
		"hobo: governance observation failed: The CD journal could not be opened",
		"hobo: governance observation is working again",
	]);
});

it("takes a journal Camp and an owner, and keeps signal evidence separate", () => {
	const govern = ["--monitor", "/work/shop", "--camp", GOVERNED];
	expect(monitorTargetOf([...govern, "--govern", OWNER])).toEqual({
		cwd: "/work/shop",
		camp: GOVERNED,
		govern: OWNER,
	});
	for (const camp of ["deploy/eu/prod", "fleet-east"])
		expect(
			monitorTargetOf([
				"--monitor",
				"/work/shop",
				"--camp",
				camp,
				"--govern",
				OWNER,
			]),
		).toMatchObject({ camp });
	expect(() => monitorTargetOf(govern)).toThrow("Camp name");
	expect(() => monitorTargetOf(["--govern", OWNER])).toThrow("--monitor");
	for (const owner of [" ", "--listen"])
		expect(() => monitorTargetOf([...govern, "--govern", owner])).toThrow(
			"owner",
		);
	expect(() =>
		monitorTargetOf(["--monitor", "/work/shop", "--govern", OWNER]),
	).toThrow("--camp");
	expect(() =>
		monitorTargetOf([...govern, "--govern", OWNER, "--signals", "/s.json"]),
	).toThrow("separate");
	expect(() =>
		monitorTargetOf([
			"--monitor",
			"/work/shop",
			"--camp",
			"a/../b",
			"--govern",
			OWNER,
		]),
	).toThrow("Camp name");
});
