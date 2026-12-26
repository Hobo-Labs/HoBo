import type { CommandResult } from "@hobo/cli-shell";
import type { ExecutionEvidence } from "@hobo/core/execution-evidence";
import { parseExecutionEvidence } from "@hobo/core/execution-evidence-schemas";
import { afterEach, describe, expect, it, vi } from "vitest";
import { componentHostExecution, withExecution } from "../src/index.js";

type Input = Parameters<Parameters<typeof withExecution<"up">>[1]["run"]>[0];
const input = {} as Input;

const label = async (
	verb: "plan" | "up" | "down" | "dev",
	result: CommandResult,
	execution?: ExecutionEvidence,
) =>
	withExecution(verb, { run: async () => result }, () =>
		execution ? parseExecutionEvidence(execution) : undefined,
	).run(input as never);

const run = {
	url: "https://github.com/hobo-labs/hobo/actions/runs/42",
	revision: "a".repeat(40),
	target: "disposable-stage",
	date: "2026-12-01",
	outcome: "passed",
} as const;
const done = { ok: true, code: "HOBO_OK", message: "done" };

afterEach(() => vi.useRealTimers());

describe("execution labels in command output", () => {
	it.each<[ExecutionEvidence, string]>([
		[{ mode: "simulation", availability: "available" }, "Simulation"],
		[{ mode: "live", availability: "available" }, "Live, not verified"],
		[{ mode: "unknown", availability: "unknown" }, "Not known"],
	])("labels a finished up with %o", async (execution, text) => {
		expect(await label("up", done, execution)).toMatchObject({
			message: `done\nExecution: ${text}.`,
			data: { execution },
		});
	});

	it("drops the verified label from the output once the run expires", async () => {
		vi.useFakeTimers({ now: Date.parse("2026-12-30T12:00:00Z") });
		const live = { mode: "live", availability: "available", run } as const;
		expect((await label("up", done, live)).message).toContain("Live, verified");
		vi.setSystemTime(Date.parse("2026-12-31T00:00:00Z"));
		expect((await label("up", done, live)).message).toContain(
			"Live, last check expired",
		);
	});

	it("says a plan and a what-if changed nothing", async () => {
		const local = { mode: "local", availability: "available" } as const;
		const preview =
			"done\nPreview only, nothing changed. Execution: Runs on this computer.";
		expect((await label("plan", done, local)).message).toBe(preview);
		expect(
			(await label("down", { ...done, data: { whatIf: true } }, local)).message,
		).toBe(preview);
	});

	it("reports the account a hosted plan still needs", async () => {
		const refused = {
			ok: false,
			code: "HOBO_HOSTING_SESSION_REQUIRED",
			message: "Log in",
		};
		expect((await label("plan", refused)).message).toContain(
			"Execution: Needs your account.",
		);
	});

	it("leaves a refusal and an already labelled result alone", async () => {
		const refused = { ok: false, code: "HOBO_USAGE", message: "no" };
		const simulation = {
			mode: "simulation",
			availability: "available",
		} as const;
		expect(await label("up", refused, simulation)).toBe(refused);
		const labelled = await label("up", done, simulation);
		expect(await label("up", labelled, componentHostExecution("oci"))).toBe(
			labelled,
		);
	});

	it("adds no label when the caller does not say where it runs", async () => {
		expect(await label("up", done)).toBe(done);
	});

	it("separates containers on this computer from an emulated host", () => {
		expect(componentHostExecution("oci").mode).toBe("local");
		expect(componentHostExecution("cloud-native").mode).toBe("emulator");
	});
});
