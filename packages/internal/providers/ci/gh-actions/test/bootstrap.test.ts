import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import {
	guardBridgeJob,
	runHostProcess,
	runnerEnvironment,
} from "../src/bootstrap.js";

it.each(["allow", "deny", "unreachable", "skipped", "reused"])(
	"guards the bridge before the first job step when the check is %s",
	async (mode) => {
		const work = await mkdtemp(join(tmpdir(), "hobo 'hook "));
		let checks = 0;
		try {
			const guarded = guardBridgeJob(
				work,
				async () => {
					checks++;
					if (mode === "unreachable") throw new Error("offline");
					return mode === "allow" || mode === "reused";
				},
				async (hook) => {
					if (mode === "skipped") return;
					const execute = () =>
						runHostProcess(
							"bash",
							["-c", 'bash "$ACTIONS_RUNNER_HOOK_JOB_STARTED" && touch ran'],
							work,
							{ PATH: process.env.PATH, ACTIONS_RUNNER_HOOK_JOB_STARTED: hook },
							5000,
						);
					await execute();
					if (mode === "reused") await execute();
				},
			);
			if (mode === "allow") await guarded;
			else await expect(guarded).rejects.toThrow();
			expect(existsSync(join(work, "ran"))).toBe(
				mode === "allow" || mode === "reused",
			);
			expect(checks).toBe(mode === "skipped" ? 0 : 1);
		} finally {
			await rm(work, { recursive: true, force: true });
		}
	},
);

it("passes a minimal host environment without outer GitHub context or credentials", () => {
	expect(
		runnerEnvironment({
			PATH: "/bin",
			HOME: "/tmp/test",
			GITHUB_TOKEN: "secret",
			GITHUB_WORKSPACE: "outer",
			RUNNER_TRACKING_ID: "outer",
			ACTIONS_ID_TOKEN_REQUEST_TOKEN: "secret",
			AWS_ACCESS_KEY_ID: "secret",
			HOBO_CI_WEBHOOK_SECRET: "secret",
		}),
	).toEqual({ PATH: "/bin", HOME: "/tmp/test" });
});
it("terminates a timed-out process group and removes cancellation listeners", async () => {
	const term = process.listenerCount("SIGTERM");
	await expect(
		runHostProcess(
			process.execPath,
			["-e", "setInterval(()=>{},1000)"],
			process.cwd(),
			runnerEnvironment(process.env),
			50,
		),
	).rejects.toThrow(/timed out/);
	expect(process.listenerCount("SIGTERM")).toBe(term);
});
it("allows a persistent listener without timing out based on registration age", async () => {
	await expect(
		runHostProcess(
			process.execPath,
			["-e", "setTimeout(() => {}, 75)"],
			process.cwd(),
			runnerEnvironment(process.env),
			undefined,
		),
	).resolves.toBeUndefined();
});
it("cancels a running host through its abort signal before its execution deadline", async () => {
	const controller = new AbortController();
	const started = Date.now();
	const abort = setTimeout(() => controller.abort(), 50);
	try {
		await expect(
			runHostProcess(
				process.execPath,
				["-e", "setInterval(()=>{},1000)"],
				process.cwd(),
				runnerEnvironment(process.env),
				2000,
				controller.signal,
			),
		).rejects.toThrow();
		expect(Date.now() - started).toBeLessThan(1500);
	} finally {
		clearTimeout(abort);
	}
});
it("does not launch a host when its signal is already aborted", async () => {
	await expect(
		runHostProcess(
			"/hobo-missing-command",
			[],
			process.cwd(),
			{},
			undefined,
			AbortSignal.abort(new Error("cancelled before launch")),
		),
	).rejects.toThrow("cancelled before launch");
});
it("forwards parent cancellation to the detached child and waits for shutdown", async () => {
	const child = spawn(
		process.execPath,
		["--experimental-strip-types", "test/fixtures/cancel-host.ts"],
		{ cwd: process.cwd(), env: process.env, stdio: ["ignore", "pipe", "pipe"] },
	);
	let output = "";
	const stopped = once(child, "exit");
	const ready = new Promise<void>((resolve, reject) => {
		child.stdout.on("data", (chunk) => {
			output += String(chunk);
			if (output.includes("READY")) resolve();
		});
		child.once("error", reject);
		child.once("exit", () => {
			if (!output.includes("READY"))
				reject(new Error("host fixture exited before ready"));
		});
	});
	try {
		await ready;
		child.kill("SIGTERM");
		expect((await stopped)[0]).toBe(1);
		expect(output).toContain("STOPPED");
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
	}
});

const TERM_IGNORING_DESCENDANT = `
		process.on("SIGTERM", () => {});
		require("node:fs").writeFileSync(process.argv[1], String(process.pid));
		setInterval(() => {}, 1000);
	`;
const TERM_HONOURING_PARENT = `
		process.on("SIGTERM", () => process.exit(0));
		require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(TERM_IGNORING_DESCENDANT)}, process.argv[1]], {stdio:"ignore"});
		setInterval(() => {
			if (process.argv[2] === "success" && require("node:fs").existsSync(process.argv[1])) process.exit(0);
		}, 10);
	`;
// Production waits 10s before SIGKILL; the escalation is the same at any grace.
const TEST_SHUTDOWN = { graceMs: 300 };

async function withTermIgnoringGroup(
	run: (marker: string, directory: string) => Promise<void>,
): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "hobo-host-group-"));
	const marker = join(directory, "descendant");
	const term = process.listenerCount("SIGTERM");
	const interrupt = process.listenerCount("SIGINT");
	try {
		await run(marker, directory);
		const pid = Number(await readFile(marker, "utf8"));
		const status = await readFile(`/proc/${pid}/stat`, "utf8").catch(
			() => undefined,
		);
		// Killed orphan zombies cannot execute; some container PID 1 processes reap them later.
		if (status)
			expect(
				status.slice(status.lastIndexOf(")") + 2, status.lastIndexOf(")") + 3),
			).toMatch(/[ZX]/);
		expect(process.listenerCount("SIGTERM")).toBe(term);
		expect(process.listenerCount("SIGINT")).toBe(interrupt);
	} finally {
		const pid = Number(await readFile(marker, "utf8").catch(() => "0"));
		if (pid > 0) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				/* Already stopped. */
			}
		}
		await rm(directory, { recursive: true, force: true });
	}
}

async function waitForDescendant(marker: string): Promise<void> {
	const deadline = performance.now() + 15000;
	while (!existsSync(marker) && performance.now() < deadline) await sleep(10);
}

it("waits for TERM-ignoring descendants after parent timeout", () =>
	withTermIgnoringGroup(async (marker, directory) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const operation = runHostProcess(
				process.execPath,
				["-e", TERM_HONOURING_PARENT, marker, "timeout"],
				directory,
				runnerEnvironment(process.env),
				1000,
				undefined,
				TEST_SHUTDOWN,
			);
			const settled = expect(operation).rejects.toThrow(/timed out/);
			await waitForDescendant(marker);
			vi.setTimerTickMode("interval");
			vi.advanceTimersByTime(1000);
			await settled;
		} finally {
			vi.useRealTimers();
		}
	}));

it("waits for TERM-ignoring descendants after parent success", () =>
	withTermIgnoringGroup((marker, directory) =>
		runHostProcess(
			process.execPath,
			["-e", TERM_HONOURING_PARENT, marker, "success"],
			directory,
			runnerEnvironment(process.env),
			15000,
			undefined,
			TEST_SHUTDOWN,
		),
	));

it("confirms the killed group even when the event loop stalls across SIGKILL", () =>
	withTermIgnoringGroup(async (marker, directory) => {
		const cancel = new AbortController();
		const operation = runHostProcess(
			process.execPath,
			["-e", TERM_HONOURING_PARENT, marker, "cancel"],
			directory,
			runnerEnvironment(process.env),
			undefined,
			cancel.signal,
			TEST_SHUTDOWN,
		);
		const settled = expect(operation).rejects.toThrow(/timed out/);
		await waitForDescendant(marker);
		cancel.abort(new Error("cancelled"));
		// A CPU-starved or paused host: no timer runs until both the SIGKILL and
		// the confirmation window have expired, so they come due in one turn.
		const stalledUntil = performance.now() + TEST_SHUTDOWN.graceMs + 2500;
		while (performance.now() < stalledUntil) {
			/* Block the event loop. */
		}
		await settled;
	}));

it("cleans up cancellation handlers when spawning fails", async () => {
	const term = process.listenerCount("SIGTERM");
	const interrupt = process.listenerCount("SIGINT");
	await expect(
		runHostProcess("/hobo-missing-command", [], process.cwd(), {}, 30000),
	).rejects.toThrow(/ENOENT/);
	expect(process.listenerCount("SIGTERM")).toBe(term);
	expect(process.listenerCount("SIGINT")).toBe(interrupt);
});

it("keeps handling repeated cancellation signals until shutdown is acknowledged", async () => {
	const target =
		'const {existsSync}=require("node:fs");process.on("SIGTERM",()=>{process.stdout.write("STOPPING");setInterval(()=>existsSync(process.argv[1])&&process.exit(0),5)});process.stdout.write("READY");setInterval(()=>{},1000)';
	const directory = await mkdtemp(join(tmpdir(), "hobo-ci-shutdown-"));
	const release = join(directory, "release");
	const program = `
		import {runHostProcess, runnerEnvironment} from "./src/bootstrap.ts";
		try { await runHostProcess(process.execPath, ["-e", ${JSON.stringify(target)}, ${JSON.stringify(release)}], process.cwd(), runnerEnvironment(process.env), 30000); }
		catch { process.stdout.write("ACK"); process.exitCode = 1; }
	`;
	const child = spawn(
		process.execPath,
		["--experimental-strip-types", "--input-type=module", "-e", program],
		{ cwd: process.cwd(), env: process.env, stdio: ["ignore", "pipe", "pipe"] },
	);
	let output = "";
	const stopped = once(child, "exit");
	const ready = new Promise<void>((resolve, reject) => {
		child.stdout.on("data", (chunk) => {
			output += String(chunk);
			if (output.includes("READY")) resolve();
		});
		child.once("error", reject);
		child.once("exit", () => {
			if (!output.includes("READY"))
				reject(new Error("host exited before ready"));
		});
	});
	try {
		await ready;
		child.kill("SIGTERM");
		await vi.waitFor(() => expect(output).toContain("STOPPING"), {
			timeout: 10_000,
		});
		child.kill("SIGTERM");
		await writeFile(release, "");
		expect((await stopped)[0]).toBe(1);
		expect(output).toContain("ACK");
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await rm(directory, { recursive: true, force: true });
	}
});
