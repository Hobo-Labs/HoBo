import {
	MAX_RUNNER_ORDER_STEPS,
	MachineDeclarationSchema,
	MachineRequirementSchema,
	type ParsedRunnerOrder,
	parseCiProjectDocument,
	RUNNER_AUTO_SIZES,
	RUNNER_RETRY_TARGETS,
	resolveMachineDeclaration,
} from "@hobo/ci-core";
import {
	DEFAULT_RUNNER_ORDER,
	HOSTED_RUNNER_PROVIDERS,
	parseRunnerOrder,
	RUNNER_STEP_KEYS,
} from "@hobo/ci-runner-catalog/runner-order";
import { z } from "zod";

const whole = (min: number, max: number) => z.number().int().min(min).max(max);

function orderProblem(json: string): string {
	try {
		parseRunnerOrder(json);
		return "";
	} catch (error) {
		return error instanceof Error ? error.message : "invalid runner order";
	}
}

export const RunnerOrderDocumentSchema = z
	.object({
		steps: z
			.array(
				z
					.object({
						key: z.enum(RUNNER_STEP_KEYS),

						minutesLimitPercent: whole(1, 100).optional(),

						spendLimitUsd: whole(1, 100_000).optional(),
					})
					.strict(),
			)
			.min(1)
			.max(MAX_RUNNER_ORDER_STEPS),

		skipUnhealthy: z.boolean().optional(),
		retry: z
			.object({
				enabled: z.boolean().optional(),
				runner: z.enum(RUNNER_RETRY_TARGETS),
				max: z.union([z.literal(1), z.literal(2)]),
			})
			.strict()
			.optional(),

		machine: MachineRequirementSchema.optional(),
		jobMachines: z
			.record(z.string().min(1).max(200), MachineRequirementSchema)
			.optional(),
		autoSizeVcpus: z
			.union(RUNNER_AUTO_SIZES.map((size) => z.literal(size)))
			.optional(),
	})
	.strict()
	.superRefine((order, context) => {
		const problem = orderProblem(JSON.stringify(order));
		if (problem.length > 0)
			context.addIssue({ code: "custom", message: problem });
	})
	.meta({ id: "RunnerOrder" });

const MachineReference = z.strictObject({
	$ref: z
		.string()
		.regex(/^#\/definitions\/machines\/[A-Za-z][A-Za-z0-9_-]{0,63}$/u),
});
const MachineRequest = z.union([MachineDeclarationSchema, MachineReference]);
const validKey = (key: string) =>
	!["constructor", "prototype", "__proto__"].includes(key) &&
	key.trim().length > 0;

export const MachineDefinitionsSchema = z
	.record(
		z
			.string()
			.regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u)
			.refine(validKey),
		MachineDeclarationSchema,
	)
	.refine((entries) => Object.keys(entries).length <= 32)
	.meta({ maxProperties: 32 });
const machineFields = {
	machine: MachineRequest.optional(),
	jobs: z
		.record(
			z.string().min(1).max(200).refine(validKey),
			z.strictObject({ machine: MachineRequest }),
		)
		.refine(
			(entries) =>
				Object.keys(entries).length > 0 && Object.keys(entries).length <= 256,
		)
		.meta({ minProperties: 1, maxProperties: 256 })
		.optional(),
};
export const WorkflowPath = z
	.string()
	.max(300)
	.regex(/^\.github\/workflows\/[^@/\r\n]+\.ya?ml$/u);
const ScopedMachine = z
	.strictObject(machineFields)
	.refine((entry) => entry.machine || entry.jobs);
export const workflowMachineFields = {
	...machineFields,
	workflows: z
		.record(WorkflowPath, ScopedMachine)
		.refine(
			(entries) =>
				Object.keys(entries).length > 0 && Object.keys(entries).length <= 128,
		)
		.meta({ maxProperties: 128, minProperties: 1 })
		.optional(),
};
const Machines = z.looseObject({
	...workflowMachineFields,
	definitions: z
		.looseObject({ machines: MachineDefinitionsSchema.optional() })
		.optional(),
});

export function workflowMachines(
	input: z.infer<typeof Machines>,
	order?: z.infer<typeof RunnerOrderDocumentSchema>,
	workflow?: string,
) {
	if (!input.machine && !input.jobs && !input.workflows) return undefined;
	if (order?.machine || order?.jobMachines)
		throw new Error(
			"Declare machines at the project level or in runnerOrder, never both.",
		);
	const definitions = input.definitions?.machines ?? {};
	const resolve = (value: z.infer<typeof MachineRequest>) => {
		if (!("$ref" in value)) return resolveMachineDeclaration(value);
		const name = value.$ref.slice("#/definitions/machines/".length);
		const defined = Object.hasOwn(definitions, name)
			? definitions[name]
			: undefined;
		if (!defined) throw new Error(`Missing machine definition ${name}`);
		return resolveMachineDeclaration(defined);
	};
	const compile = (scope: z.infer<typeof ScopedMachine>) => ({
		machine: scope.machine && resolve(scope.machine),
		jobMachines: Object.fromEntries(
			Object.entries(scope.jobs ?? {}).map(([job, value]) => [
				job,
				resolve(value.machine),
			]),
		),
	});
	const root = compile(input);
	for (const [path, scope] of Object.entries(input.workflows ?? {})) {
		const scoped = compile(scope);
		if (path === workflow) {
			root.jobMachines = scoped.machine
				? scoped.jobMachines
				: { ...root.jobMachines, ...scoped.jobMachines };
			root.machine = scoped.machine ?? root.machine;
		}
	}
	return root;
}

const Envelope = z.looseObject({ runnerOrder: z.json().optional() });

export type CommittedRunnerOrder =
	| Readonly<{
			order: ParsedRunnerOrder;
			source: "committed" | "default";
			problem: "";
	  }>
	| Readonly<{
			order: undefined;
			source: "invalid";
			problem: string;
	  }>;

export function parseCiRunnerOrder(
	json: string,
	workflow?: string,
	job?: string,
): CommittedRunnerOrder {
	const missing: CommittedRunnerOrder = {
		order: DEFAULT_RUNNER_ORDER,
		source: "default",
		problem: "",
	};
	let value: z.infer<ReturnType<typeof z.json>>;
	try {
		value = z.json().parse(parseCiProjectDocument(json));
	} catch {
		return {
			order: undefined,
			source: "invalid",
			problem: "the project file is not JSON",
		};
	}
	const envelope = Envelope.safeParse(value);
	if (!envelope.success)
		return {
			order: undefined,
			source: "invalid",
			problem: "the project file is not a JSON object",
		};
	const declaration = Machines.safeParse(value);
	if (!declaration.success) {
		const field = declaration.error.issues[0]?.path.join(".");
		return {
			order: undefined,
			source: "invalid",
			problem: `Invalid machine declaration at ${field}`,
		};
	}
	const runnerOrder = envelope.data.runnerOrder;
	if (declaration.data.workflows && !WorkflowPath.safeParse(workflow).success)
		return {
			order: undefined,
			source: "invalid",
			problem: "Provide the workflow path .github/workflows/<file>.yml.",
		};
	if (
		runnerOrder === undefined &&
		!declaration.data.machine &&
		!declaration.data.jobs &&
		!declaration.data.workflows
	)
		return missing;
	const committed = JSON.stringify(runnerOrder);
	const parsed = RunnerOrderDocumentSchema.safeParse(
		runnerOrder === undefined
			? {
					steps: ["fleet", "machine", ...HOSTED_RUNNER_PROVIDERS, "github"].map(
						(key) => ({ key }),
					),
				}
			: runnerOrder,
	);
	if (!parsed.success) {
		const problem =
			orderProblem(committed) ||
			parsed.error.issues.map((issue) => issue.message).join("; ");
		return { order: undefined, source: "invalid", problem };
	}
	try {
		const machines = workflowMachines(declaration.data, parsed.data, workflow);
		const overrides = machines?.jobMachines ?? parsed.data.jobMachines ?? {};
		if (job !== undefined && !job.trim() && Object.keys(overrides).length)
			throw new Error("Provide the GitHub job name to select a machine.");
		if (
			runnerOrder === undefined &&
			!machines?.machine &&
			(job === undefined
				? !Object.keys(overrides).length
				: !Object.hasOwn(overrides, job))
		)
			return missing;
		return {
			order: parseRunnerOrder(JSON.stringify({ ...parsed.data, ...machines })),
			source: "committed",
			problem: "",
		};
	} catch (error) {
		return {
			order: undefined,
			source: "invalid",
			problem:
				error instanceof Error ? error.message : "Invalid machine declaration.",
		};
	}
}
