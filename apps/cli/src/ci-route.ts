import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { create, toJson } from "@bufbuild/protobuf";
import {
	configuredRunnerLabels,
	decideRunnerRoute,
	describeDecision,
	describeSkip,
	MACHINE_SHARING,
	MachineObservationSchema,
	machineForJob,
	machineManifest,
	NO_ROUTE_FACTS,
	type ParsedRunnerOrder,
	type RouteFacts,
	RUNNER_RETRY_TARGETS,
	RunnerAccessObservationsSchema,
	RunnerAccessRequestSchema,
	type RunnerListPrice,
	RunnerOrderSchema,
	RunnerRouteDecisionSchema,
	type RunnerRouteRequest,
	RunnerRouteRequestSchema,
	relayInputLabels,
	runnerListPrice,
} from "@hobo/ci-core";
import { parseCiRunnerOrder } from "@hobo/ci-gh-actions/cli-serve";
import type { createCiRelayClient } from "@hobo/ci-gh-actions/client";
import { hostedListRate } from "@hobo/ci-gh-actions/runner-financial-catalog";
import {
	githubRunnerCatalog,
	HOSTED_RUNNER_PROVIDERS,
	RUNNER_STEP_KEYS,
} from "@hobo/ci-gh-actions/runner-order-catalog";
import type { CommandResult } from "@hobo/commands";
import { z } from "zod";
import { configuredAccess, MAX_FACTS_BYTES } from "./ci-runner-access.js";

export type CiRouteOptions = Readonly<
	Record<string, string | boolean | readonly string[] | undefined>
>;

const PROJECT_FILE = join(".hobo", "ci.json");

const stepKey = z.enum(RUNNER_STEP_KEYS);
const hosted = z.enum(HOSTED_RUNNER_PROVIDERS);

const FactsSchema = z
	.object({
		fleet: z
			.object({
				enabled: z.boolean(),
				taking: z.boolean(),
				isolated: z.boolean(),
			})
			.strict()
			.optional(),
		machines: z
			.array(
				z
					.object({
						id: z.string().min(1).max(200),
						name: z.string().min(1).max(200),
						runsOn: z.string().min(1).max(200),
						labels: z.array(z.string().min(1).max(200)).max(32),
						online: z.boolean(),
						paused: z.boolean(),
						slots: z.number().int().min(1).max(1000),
						busy: z.number().int().min(0).max(1000),
						sharing: z.enum(MACHINE_SHARING),
						ownerId: z.string().min(1).max(40),
						ownerCanRead: z.boolean(),
						lastPickedAtMs: z.number().int().min(0),
						repository: z.string().min(1).max(200).optional(),
					})
					.strict(),
			)
			.max(1000)
			.optional(),
		minutes: z
			.object({
				usedMinutes: z.number().min(0),
				includedMinutes: z.number().min(0),
				burnPerHour: z.number().min(0).optional(),
			})
			.strict()
			.optional(),
		spendUsd: z.partialRecord(hosted, z.number().min(0)).optional(),
		unhealthy: z.array(z.string().min(1).max(300)).max(1000).optional(),
		job: z.string().min(1).max(200).optional(),
		workflow: z.string().min(1).max(300).optional(),
		machineInventory: z.array(MachineObservationSchema).max(256).optional(),
		request: RunnerAccessRequestSchema.optional(),
		repositoryAccess: RunnerAccessObservationsSchema.optional(),
		publicOptIn: z.array(hosted).optional(),
		first: stepKey.optional(),
		retry: z
			.object({
				target: z.enum(RUNNER_RETRY_TARGETS),
				failedStep: stepKey.optional(),
				failedMachineId: z.string().min(1).max(200).optional(),
			})
			.strict()
			.optional(),
	})
	.strict();

function routeFacts(parsed: z.infer<typeof FactsSchema>): RouteFacts {
	const { minutes, retry } = parsed;
	const spendUsd = new Map<(typeof HOSTED_RUNNER_PROVIDERS)[number], number>();
	for (const provider of HOSTED_RUNNER_PROVIDERS) {
		const spent = parsed.spendUsd?.[provider];
		if (spent !== undefined) spendUsd.set(provider, spent);
	}
	return {
		fleet: parsed.fleet,
		machines: (parsed.machines ?? []).map((machine) => ({
			...machine,
			repository: machine.repository,
		})),
		minutes:
			minutes === undefined
				? undefined
				: minutes.burnPerHour === undefined
					? {
							usedMinutes: minutes.usedMinutes,
							includedMinutes: minutes.includedMinutes,
						}
					: {
							usedMinutes: minutes.usedMinutes,
							includedMinutes: minutes.includedMinutes,
							burnPerHour: minutes.burnPerHour,
						},
		spendUsd,
		unhealthy: new Set(
			(parsed.unhealthy ?? []).map((key) => key.trim().toLowerCase()),
		),
		publicOptIn: new Set(parsed.publicOptIn ?? []),
		first: parsed.first,
		retry:
			retry === undefined
				? undefined
				: {
						target: retry.target,
						failedStep: retry.failedStep,
						failedMachineId: retry.failedMachineId,
					},
	};
}

function usage(message: string): CommandResult {
	return { ok: false, status: "usage", code: "HOBO_CLI_USAGE", message };
}

function text(options: CiRouteOptions, name: string): string | undefined {
	return z.string().optional().parse(options[name]);
}

function routeLabels(
	options: CiRouteOptions,
	key: (typeof RUNNER_STEP_KEYS)[number],
): readonly string[] {
	const value = options[key];
	return relayInputLabels(
		Array.isArray(value) ? value.join(",") : (text(options, key) ?? ""),
	);
}

function stepText(step: ParsedRunnerOrder["steps"][number]): string {
	if (step.minutesLimitPercent > 0)
		return `${step.key} (under ${step.minutesLimitPercent}% of included minutes)`;
	if (step.spendLimitUsd > 0)
		return `${step.key} (under $${step.spendLimitUsd} a month)`;
	return step.key;
}

function relayText(request: RunnerRouteRequest): string {
	if (request.inputs.length === 0)
		return "no inputs: any runner type, at the order's size";
	return request.inputs
		.map((input) => `${input.key}=${input.labels.join(",")}`)
		.join(" ");
}

type ReadText = (path: string) => Promise<string | undefined>;

const readTextFile: ReadText = async (path) => {
	try {
		return await readFile(path, "utf8");
	} catch (cause) {
		if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
			try {
				await lstat(path);
			} catch (statError) {
				if (
					statError instanceof Error &&
					"code" in statError &&
					statError.code === "ENOENT"
				)
					return undefined;
				throw statError;
			}
		}
		throw cause;
	}
};

export async function runCiRoute(input: {
	cwd: string;
	repository: string | undefined;
	options: CiRouteOptions;
	readText?: ReadText;
	settings?:
		| Awaited<
				ReturnType<ReturnType<typeof createCiRelayClient>["providerSettings"]>
		  >
		| undefined;
}): Promise<CommandResult> {
	const { options } = input;
	const readText = input.readText ?? readTextFile;
	for (const name of ["public", "fork"] as const)
		if (options[name] !== undefined && options[name] !== true)
			return usage(`--${name} does not take a value.`);
	for (const name of ["event", "facts", "workflow", "job"])
		if (!z.string().optional().safeParse(options[name]).success)
			return usage(`--${name} takes a text value.`);
	for (const key of RUNNER_STEP_KEYS) {
		const schema =
			key === "runs-on"
				? z.union([z.string(), z.array(z.string())])
				: z.string();
		if (!schema.optional().safeParse(options[key]).success)
			return usage(`--${key} takes a text value.`);
		if (options[key] !== undefined && routeLabels(options, key).length === 0)
			return usage(`--${key} needs at least one runner label.`);
	}

	let project: string | undefined;
	try {
		project = await readText(join(input.cwd, PROJECT_FILE));
	} catch {
		return {
			ok: false,
			status: "invalid",
			code: "HOBO_CI_RUNNER_ORDER_INVALID",
			message: `cannot read ${PROJECT_FILE}.`,
			remediation: [
				`Make ${PROJECT_FILE} readable, or remove it to use the default order.`,
			],
		};
	}
	const inputs = RUNNER_STEP_KEYS.flatMap((key) => {
		const labels = routeLabels(options, key);
		return labels.length > 0 ? [{ key, labels: [...labels] }] : [];
	});
	const event = text(options, "event") ?? "push";
	if (!/^[a-z_]{1,60}$/u.test(event))
		return usage("--event takes a GitHub event name such as pull_request.");

	let facts = NO_ROUTE_FACTS;
	let job = text(options, "job");
	let workflow = text(options, "workflow");
	let runId = 1n;
	let runAttempt = 1;
	const factsPath = text(options, "facts");
	if (factsPath !== undefined) {
		let raw: string | undefined;
		try {
			raw = await readText(resolve(input.cwd, factsPath));
		} catch {
			return usage(`--facts: cannot read ${factsPath}.`);
		}
		if (raw === undefined) return usage(`--facts: cannot read ${factsPath}.`);
		if (Buffer.byteLength(raw) > MAX_FACTS_BYTES)
			return usage(`--facts: ${factsPath} is too large.`);
		let parsed: ReturnType<typeof FactsSchema.safeParse>;
		try {
			parsed = FactsSchema.safeParse(JSON.parse(raw));
		} catch {
			return usage(`--facts: ${factsPath} is not JSON.`);
		}
		if (!parsed.success) {
			const issue = parsed.error.issues[0];
			return usage(
				`--facts: ${factsPath} is not a facts document (${issue?.path.join(".") || "root"}: ${issue?.message ?? "invalid"}).`,
			);
		}
		facts = routeFacts(parsed.data);
		if (job && parsed.data.job && job !== parsed.data.job)
			return usage("The facts and --job must name the same job.");
		job ??= parsed.data.job;
		if (workflow && parsed.data.workflow && workflow !== parsed.data.workflow)
			return usage("The facts and --workflow must name the same workflow.");
		workflow ??= parsed.data.workflow;
		if (parsed.data.machineInventory)
			facts = {
				...facts,
				machineInventory: {
					nowMs: Date.now(),
					observations: parsed.data.machineInventory,
				},
			};
		const scope = parsed.data.request;
		if (
			scope &&
			(scope.repository.toLowerCase() !== input.repository?.toLowerCase() ||
				scope.event !== event ||
				scope.fork !== (options.fork === true) ||
				scope.visibility !== (options.public === true ? "public" : "private"))
		)
			return usage(
				"Match the facts request to this repository, visibility, fork status and event.",
			);
		if (scope?.runId && scope.attempt) {
			runId = BigInt(scope.runId);
			runAttempt = scope.attempt;
		}
		if (parsed.data.repositoryAccess || scope) {
			if (!input.repository)
				return usage(
					"Supply --repo owner/repository to check repository access.",
				);
			try {
				const observations = configuredAccess(
					project ?? "{}",
					parsed.data.repositoryAccess ?? [],
				);
				facts = {
					...facts,
					repositoryAccess: {
						observations: observations.map((row) =>
							scope?.runId ? row : { ...row, run: undefined },
						),
						nowMs: Date.now(),
					},
				};
			} catch {
				return usage("Check the integrations in .hobo/ci.json.");
			}
		}
	}

	const committed = parseCiRunnerOrder(project ?? "{}", workflow, job ?? "");
	if (committed.source === "invalid")
		return {
			ok: false,
			status: "invalid",
			code: "HOBO_CI_RUNNER_ORDER_INVALID",
			message: `Runner configuration in ${PROJECT_FILE} cannot be used: ${committed.problem}.`,
			remediation: [
				`Check the runner order and machine declarations in ${PROJECT_FILE}.`,
			],
		};

	const request = create(RunnerRouteRequestSchema, {
		repository: input.repository ?? "local/repository",
		private: options.public !== true,
		fork: options.fork === true,
		event,
		runId,
		runAttempt,
		job: job ?? "relay",
		inputs,
	});
	if (input.settings) {
		const hostedLabels = configuredRunnerLabels(
			input.settings,
			request.repository,
		);
		const aliases = hostedLabels.get("runs-on");
		if (aliases)
			hostedLabels.set(
				"runs-on",
				aliases.map(
					(label) =>
						`runs-on=${request.runId}/runner=${label.slice("runs-on-".length)}`,
				),
			);
		facts = { ...facts, hostedLabels };
	}
	const decision = decideRunnerRoute(committed.order, request, facts);

	const availableSlots = facts.machines.reduce(
		(total, machine) =>
			machine.online && !machine.paused
				? total + Math.max(0, machine.slots - machine.busy)
				: total,
		0,
	);
	const listPrice: RunnerListPrice =
		decision.runner === ""
			? { status: "unknown", reason: "no runner can take the job" }
			: runnerListPrice(
					githubRunnerCatalog,
					decision.step,
					decision.runner,
					hostedListRate,
				);
	const receipt = {
		mode: "preview",
		capacity: {
			fleetTaking: facts.fleet?.taking ?? null,
			reportedMachineSlots: factsPath === undefined ? null : availableSlots,
		},
		quotedUsage: {
			includedMinutes: facts.minutes?.includedMinutes ?? null,
			usedMinutes: facts.minutes?.usedMinutes ?? null,
			monthlySpendUsd: Object.fromEntries(facts.spendUsd),
		},
		listPrice,
		jobsStarted: 0,
		reservationsCreated: 0,
		reconciliation: "unknown",
		actualJobChargeUsd: null,
	};

	const lines = [
		...(input.settings ? [`Relay account ${input.settings.accountId}`] : []),
		`Runner order (${committed.source === "committed" ? PROJECT_FILE : "default"}): ${committed.order.steps.map(stepText).join(" → ")}`,
		`Relay: ${relayText(request)}`,
		describeDecision(decision),
		`Preview capacity: ${receipt.capacity.reportedMachineSlots ?? "unknown"} reported machine slots; fleet taking: ${receipt.capacity.fleetTaking ?? "unknown"}.`,
		`Included minutes: ${receipt.quotedUsage.usedMinutes ?? "unknown"} used of ${receipt.quotedUsage.includedMinutes ?? "unknown"}.`,
		`Reported monthly spend (USD): ${[...facts.spendUsd].map(([provider, amount]) => `${provider} ${amount}`).join(", ") || "unknown"}.`,
		`List price: ${listPrice.status === "unknown" ? `unknown: ${listPrice.reason}` : `$${listPrice.usdPerMinute} a minute on ${listPrice.provider}, ${listPrice.status === "modeled" ? "modeled by HoBo, not a price the vendor prints" : "the vendor's list price"}`}.`,
		"Preview started zero jobs and created zero reservations. Actual job charge and reconciliation are unknown.",
	];
	if (decision.skipped.length > 0)
		lines.push(
			"Passed over:",
			...decision.skipped.map((skipped) => `  ${describeSkip(skipped)}`),
		);
	if (decision.notInOrder.length > 0)
		lines.push(
			`Not in the runner order, so never tried: ${decision.notInOrder.join(", ")}.`,
		);
	if (factsPath === undefined)
		lines.push(
			"No --facts given: the fleet and machines are treated as absent, and no limit is measured.",
		);

	const requestedMachine = machineForJob(committed.order, request.job);
	const route = {
		source: committed.source,
		order: toJson(RunnerOrderSchema, committed.order),
		request: toJson(RunnerRouteRequestSchema, request),
		decision: toJson(RunnerRouteDecisionSchema, decision),
		receipt,
	};
	const data = requestedMachine
		? { ...route, machineManifest: machineManifest(requestedMachine) }
		: route;
	if (decision.outcome === "none")
		return {
			ok: false,
			status: "no-runner",
			code: "HOBO_CI_NO_RUNNER",
			message: lines.join("\n"),
			remediation: [
				"Name a runner type the order holds that can take the job, such as --github ubuntu-24.04.",
			],
			data,
		};
	return { message: lines.join("\n"), data };
}
