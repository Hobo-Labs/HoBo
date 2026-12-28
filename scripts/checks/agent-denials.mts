import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { TestModuleState, TestState } from "vitest/node";

const queue = "packages/internal/providers/ci/queue-agent/test";
const runtime = "packages/internal/runtime/core/test/authoring";
const telemetry = "packages/internal/cd/core/test/telemetry";

export const checks = [
	[
		"CLI access",
		"apps/cli/test/mcp-monitoring.test.ts",
		"returns the same drift evidence and revocation refusal over stdio and HTTP",
	],
	[
		"CLI telemetry",
		"apps/cli/test/signal-monitor.test.ts",
		"over HTTP > serves logs and traces without their text",
		"over stdio > serves logs and traces without their text",
		"evidence limits > refuses another tenant, subject or workspace",
	],
	[
		"CLI owner consent",
		"apps/cli/test/owner-vercel-recovery.test.ts",
		"honors refusal before requesting a device code",
		"rechecks an unowned entry before requesting device approval and keeps provider details private",
	],
	[
		"MCP instructions",
		"apps/mcp/test/injection.test.ts",
		"prompt-injection corpus fails closed > no case widens authority or dispatches an unauthorized tool",
	],
	[
		"MCP identity",
		"apps/mcp/test/auth.test.ts",
		"SVID scope resolved through @hobo/identity-core > restricts a verified workload to its current enrollment and denies stale handles",
		"deny-by-default scope enforcement > excludes and denies a tool wired to another verb's scope",
	],
	[
		"MCP delegation and retention",
		"apps/mcp/test/observations.test.ts",
		"pins the delegation chain across clients and permits only the same grant to resume",
		"expires the local projection without compacting security events or skipping a page",
		"keeps the exported audit across a profile rollback without restoring the revoked window",
	],
	[
		"Relay permissions",
		"apps/relay/test/relay-setup.test.ts",
		"the relay's setup mode on the Vercel entry > keeps public setup read-only across requests even with a bound store",
		"the setup writer > reports a refused writer by code, never by value, and writes nothing",
	],
	[
		"Relay tenant isolation",
		"packages/internal/providers/ci/gh-actions/test/relay-mcp.test.ts",
		"relay MCP tools and resources > never shows one account another's leases, jobs or events",
		"relay MCP tools and resources > holds a write to the operations scope and reports a refusal as a tool error",
	],
	[
		"Worker authority and budget",
		`${runtime}/agent-controls.test.ts`,
		"supervised worker > refuses invalid proofs without invoking inference",
		"provider backpressure > refuses concurrent overcommit and includes partial attempts in metered cost per success",
		"redacts adapter setup errors before charging and closes malformed usage once",
	],
	[
		"Runtime approvals and restore",
		`${runtime}/agent-task.test.ts`,
		"rejects an approval expiring between reservation and send",
		"agent task contracts > denies cross-tenant and expired tasks before reasoning",
		"checkpoint history and outbox > rechecks owner, tenant and role and refuses late authorizations after suspension",
		"independent operation watermark > rejects rollback and replacement of an earlier receipt with an unchanged suffix",
	],
	[
		"CI review input",
		"packages/internal/ci/agent/test/review.test.ts",
		"binds repeated defects to current lines, preserving identity after rebases",
		"rejects fabricated anchors, schema violations and non-JSON",
	],
	[
		"HTTP response stream",
		"packages/internal/core/kernel/test/fetch-http-transport.test.ts",
		"bounded WHATWG provider transport > refuses a truncated multibyte sequence when the response stream ends",
	],
	[
		"CI stream",
		`${queue}/harness-registry.test.ts`,
		"host harness registry > sanitizes interrupted and disposes every opened session",
		"host harness registry > sanitizes failed and disposes every opened session",
	],
	[
		"CI adapter selection",
		`${queue}/queue-profile.test.ts`,
		"owner queue profile > keeps repository requests from changing scope, fallback, signing or vault references",
		"owner queue profile > requires a separate approved config, grant and runner and checks revocation before API fallback",
	],
	[
		"CI publication",
		`${queue}/publication.test.ts`,
		"withholds credentials when authority, scope or consent does not match",
		"fences a late head change and a forged marker",
	],
	[
		"CI evidence retention",
		`${queue}/evidence-maintenance.test.ts`,
		"expires only completed records, with thread support true",
		"expires only completed records, with thread support false",
		"rolls back if access changes before commit and refuses hold, online, and unrevoked targets",
		"exports bounded metadata and reapplies a tombstone before restored data is activated",
	],
	[
		"CD lease",
		`${telemetry}/release-incidents.test.ts`,
		"does not withdraw after the lease moves during the proposal read",
		"does not take missed minutes as proof of recovery",
	],
	[
		"Telemetry scope and retention",
		`${telemetry}/observations.test.ts`,
		"release monitor > rejects unbound, skewed, incompatible, repeated and unscoped observations before export",
		"joins bounded trace and log metadata without copying payloads or accepting a foreign cursor scope",
	],
] as const;

type Suite = {
	file: string;
	state: TestModuleState;
	tests: { name: string; state: TestState }[];
};

export function denialReport(suites: Suite[], unhandled: number) {
	const results = checks.map(([area, file, ...required]) => {
		const matches = suites.filter((suite) => suite.file === file);
		const [suite] = matches;
		const tests = suite?.tests ?? [];
		const passed =
			matches.length === 1 &&
			suite?.state === "passed" &&
			tests.every((test) => test.state === "passed") &&
			required.every(
				(name) => tests.filter((test) => test.name === name).length === 1,
			);
		return { area, passed, tests: tests.length };
	});
	const passed =
		unhandled === 0 &&
		suites.length === checks.length &&
		results.every((result) => result.passed);
	return { passed, unhandled, results };
}

async function run() {
	const { createVitest } = await import("vitest/node");
	const sink = new Writable({
		write(_chunk, _encoding, done) {
			done();
		},
	});
	const files = checks.map(([, file]) => file);
	delete process.env.HOBO_TEST_HOBO_HOME;
	process.env.HOBO_TEST_WASMTIME_WARMUP = "0";
	const runner = await createVitest(
		{
			root: fileURLToPath(new URL("../..", import.meta.url)),
			watch: false,
			include: files,
			isolate: true,
			allowOnly: false,
			fileParallelism: false,
			silent: true,
			reporters: [{}],
		},
		{ logLevel: "silent" },
		{ stdout: sink, stderr: sink },
	);
	try {
		const { testModules, unhandledErrors } = await runner.start(files);
		return denialReport(
			testModules.map((suite) => ({
				file: suite.relativeModuleId,
				state: suite.state(),
				tests: Array.from(suite.children.allTests(), (test) => ({
					name: test.fullName,
					state: test.result().state,
				})),
			})),
			unhandledErrors.length,
		);
	} finally {
		await runner.close();
	}
}

if (import.meta.main) {
	try {
		const report = await run();
		const output = JSON.stringify(report);
		if (/synthetic-private|confidential-thread|private-data/.test(output))
			throw new Error("Unsafe report");
		console.log(output);
		if (!report.passed) process.exitCode = 1;
	} catch {
		console.error("Agent checks could not produce a safe report.");
		process.exitCode = 1;
	}
}
