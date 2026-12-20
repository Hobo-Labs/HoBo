import { readFile } from "node:fs/promises";
import { arch, availableParallelism, platform, totalmem } from "node:os";
import { resolve } from "node:path";
import {
	evaluateRunnerAccess,
	MachineObservationSchema,
	machineForJob,
	machineManifest,
	machineVerdict,
	type RunnerAccessObservation,
	RunnerAccessObservationsSchema,
	RunnerAccessRequestSchema,
	runnerAccessResult,
} from "@hobo/ci-core";
import {
	customLabel,
	parseCiRunnerIntegrations,
	parseCiRunnerOrder,
} from "@hobo/ci-gh-actions/cli-serve";
import {
	githubMachineTypes,
	HOSTED_RUNNER_PROVIDERS,
	isProviderLabel,
	RUNNER_PROVIDER_CATALOG,
	runnerAccessPolicies,
} from "@hobo/ci-gh-actions/runner-order-catalog";
import type { CommandResult } from "@hobo/commands";
import { z } from "zod";

export const MAX_FACTS_BYTES = 256 * 1024;
const CheckFile = z.strictObject({
	request: RunnerAccessRequestSchema,
	job: z.string().min(1).max(200).optional(),
	workflow: z.string().min(1).max(300).optional(),
	machineInventory: z.array(MachineObservationSchema).max(256).default([]),
	repositoryAccess: RunnerAccessObservationsSchema.default([]),
});

export function configuredAccess(
	project: string,
	observations: readonly RunnerAccessObservation[],
) {
	const integrations = parseCiRunnerIntegrations(project);
	return observations.map((row) => {
		const declared = integrations.filter((i) => i.provider === row.provider);
		if (!declared.length) return row;
		const owner = row.repository.split("/")[0]?.toLowerCase();
		const matching = declared.filter(
			(i) =>
				(!i.organization || i.organization.toLowerCase() === owner) &&
				i.runsOn.includes(row.label.toLowerCase()),
		);
		if (matching.length !== 1 || matching[0]?.enabled === false)
			return { ...row, enabled: false };
		return row;
	});
}

function invalid(message: string): CommandResult {
	return {
		ok: false,
		status: "invalid",
		code: "HOBO_CI_RUNNER_INPUT_INVALID",
		message,
	};
}

export async function checkRunnerFile(
	cwd: string,
	file: string,
): Promise<CommandResult> {
	let raw: unknown;
	try {
		const text = await readFile(resolve(cwd, file), "utf8");
		if (Buffer.byteLength(text) > MAX_FACTS_BYTES)
			return invalid("Runner facts exceed 256 KiB.");
		raw = JSON.parse(text);
	} catch {
		return invalid(
			"Give a readable JSON file with request and repositoryAccess.",
		);
	}
	const parsed = CheckFile.safeParse(raw);
	if (!parsed.success)
		return invalid(
			"Invalid runner facts at " +
				(parsed.error.issues[0]?.path.join(".") || "root") +
				".",
		);
	const { request, repositoryAccess } = parsed.data;
	const provider = HOSTED_RUNNER_PROVIDERS.find(
		(key) => key === request.provider,
	);
	if (!provider && request.provider !== "custom")
		return invalid(
			"Use a hosted runner provider or custom with its native label.",
		);
	const valid = provider
		? isProviderLabel(provider, request.label)
		: customLabel(request.label);
	let observations: ReturnType<typeof configuredAccess>;
	let requirement: ReturnType<typeof machineForJob>;
	try {
		const project = await readFile(
			resolve(cwd, ".hobo", "ci.json"),
			"utf8",
		).catch((cause: unknown) => {
			if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
				return "{}";
			throw cause;
		});
		observations = configuredAccess(project, repositoryAccess);
		const order = parseCiRunnerOrder(
			project,
			parsed.data.workflow,
			parsed.data.job ?? "",
		);
		if (order.source === "invalid") return invalid(order.problem);
		requirement = machineForJob(order.order, parsed.data.job ?? "relay");
	} catch {
		return invalid("Check .hobo/ci.json and its integrations.");
	}
	const policy = runnerAccessPolicies[provider ?? "custom"];
	let result = valid
		? evaluateRunnerAccess(policy, request, { observations, nowMs: Date.now() })
		: runnerAccessResult([
				{
					code: "provider.label",
					result: "denied",
					fix: "Use a supported native label owned by this provider.",
				},
			]);
	if (requirement && valid) {
		const flavors = githubMachineTypes(
			request.provider,
			request.visibility === "private",
			request.runId ?? "",
		);
		const fit = machineVerdict(requirement, request, flavors, {
			nowMs: Date.now(),
			observations: parsed.data.machineInventory,
		});
		const probe =
			fit === "unknown" && requirement.unknown === "probe" && result.allowed;
		result = runnerAccessResult([
			...result.checks,
			{
				code: probe ? "machine.probe" : "machine.capacity",
				result:
					fit === "fit" ? "allowed" : fit === "unknown" ? "unknown" : "denied",
				fix:
					fit === "fit"
						? ""
						: fit === "mismatch"
							? "Select a machine meeting the manifest."
							: "Measure the target with hobo ci measure and refresh machineInventory.",
			},
		]);
	}
	const entry = provider ? RUNNER_PROVIDER_CATALOG.get(provider) : undefined;
	const subject =
		request.provider +
		" " +
		request.label +
		" for " +
		request.repository +
		" on " +
		request.event;
	const verdict = {
		command: "can-deploy",
		scope: "native-runner",
		request,
		source: entry?.source,
		...result,
	};
	return {
		ok: result.allowed,
		status: result.outcome,
		code: result.allowed
			? "HOBO_CI_RUNNER_ALLOWED"
			: result.outcome === "denied"
				? "HOBO_CI_RUNNER_DENIED"
				: "HOBO_CI_RUNNER_UNKNOWN",
		message: [
			`${subject} — ${result.outcome}`,
			...result.checks
				.filter((c) => c.result !== "allowed")
				.map((c) => `${c.code} (${c.result}) ${c.fix}`),
		].join("\n"),
		remediation: result.suggestedFixes,
		data: requirement
			? {
					...verdict,
					requirement,
					machineManifest: machineManifest(requirement),
				}
			: verdict,
	};
}

export async function measureRunner(
	repository: string,
	provider: string,
	label: string,
): Promise<CommandResult> {
	const os = platform();
	const hostOs = os === "darwin" ? "macos" : os === "win32" ? "windows" : os;
	let memory = totalmem();
	let vcpus = availableParallelism();
	if (os === "linux") {
		const limit = Number(
			await readFile("/sys/fs/cgroup/memory.max", "utf8").catch(() => "max"),
		);
		if (Number.isFinite(limit) && limit > 0) memory = Math.min(memory, limit);
		const [quota, period] = (
			await readFile("/sys/fs/cgroup/cpu.max", "utf8").catch(() => "max")
		)
			.trim()
			.split(/\s+/u)
			.map(Number);
		if (quota && period) vcpus = Math.min(vcpus, Math.floor(quota / period));
	}
	const result = MachineObservationSchema.safeParse({
		repository,
		provider,
		label,
		observedAt: new Date().toISOString(),
		capacity: {
			vcpus,
			memoryGb: Math.floor(memory / 1e9),
			arch: arch(),
			os: hostOs,
		},
	});
	if (!result.success)
		return invalid(
			"This host cannot report a supported machine configuration.",
		);
	return {
		ok: true,
		message: JSON.stringify(result.data),
		data: { machineInventory: [result.data] },
	};
}
