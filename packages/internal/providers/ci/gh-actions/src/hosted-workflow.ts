import { parseBindleRequirements } from "@hobo/bindles";
import { parseDocument } from "yaml";
import { z } from "zod";
import { providerWorkflow } from "./provider-workflow.js";
import { RUNNER_INTEGRATION_PROVIDERS } from "./runner-integrations.js";

const Machine = z.strictObject({
	vcpus: z.number().int().min(1).max(4096).optional(),
	memoryGb: z.number().int().min(1).max(4096).optional(),
	os: z.enum(["linux", "windows", "macos"]).optional(),
	arch: z.enum(["x64", "arm64"]).optional(),
});
const discovery = z.enum(["skip", "probe"]).optional();
const Declaration = z.union([
	Machine.extend({ unknown: discovery }),
	z.strictObject({
		requirements: z.record(z.string(), z.json()),
		unknown: discovery,
	}),
]);
export type HostedMachine = z.input<typeof Declaration>;
const Request = z.strictObject({
	machine: Declaration.optional(),
	label: z
		.string()
		.regex(/^[a-z0-9][a-z0-9=./_-]{0,199}$/u)
		.optional(),
});
const JobKey = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_-]{0,90}$/u);
const Needs = z.union([JobKey, z.array(JobKey)]);

function machineRequest(input: HostedMachine) {
	const { unknown = "skip", ...spec } = Declaration.parse(input);
	const parsed = parseBindleRequirements(
		"requirements" in spec
			? spec.requirements
			: {
					labels: Object.fromEntries(
						Object.entries(spec).map(([k, v]) => [k, String(v)]),
					),
				},
	);
	if (parsed.require.length || parsed.prefer.length || parsed.runtimes.length)
		throw new Error("Hosted runners accept only machine labels");
	const { vcpus, memoryGb, ...rest } = parsed.labels;
	const count = z
		.string()
		.regex(/^[1-9][0-9]{0,3}$/u)
		.transform(Number)
		.optional();
	const size = Machine.parse({
		...rest,
		vcpus: count.parse(vcpus),
		memoryGb: count.parse(memoryGb),
	});
	const platform = [
		size.os ?? "linux",
		size.arch ?? (size.os === "macos" ? "arm64" : "x64"),
	].join("-");
	return {
		PLATFORM: platform,
		HOBO_VCPUS: vcpus ?? "",
		HOBO_MEMORY_GB: memoryGb ?? "",
		HOBO_UNKNOWN: unknown,
	};
}

function target(label: string) {
	const pin = label.slice("hobo@".length);
	const integration = pin.startsWith("custom/")
		? z
				.string()
				.regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u)
				.parse(pin.slice(7))
		: "";
	const provider =
		label === "hobo" || integration
			? ""
			: z.enum(RUNNER_INTEGRATION_PROVIDERS).parse(pin);
	return { HOBO_PROVIDER: provider, HOBO_INTEGRATION: integration };
}

function verifyCapacity(
	route: string,
	env: ReturnType<typeof machineRequest>,
	uses: string,
) {
	return {
		name: "Measure the assigned HoBo machine",
		if: `needs.${route}.outputs.probe != 'false'`,
		uses,
		env,
		with: {
			script: `const os = require("node:os")
const platform = ({win32:"windows",darwin:"macos",linux:"linux"})[os.platform()] + "-" + os.arch()
const vcpus = os.availableParallelism()
const bytes = os.totalmem()
core.info(JSON.stringify({event:"hobo_ci_machine_observed",platform,vcpus,bytes}))
if(platform !== process.env.PLATFORM || vcpus < Number(process.env.HOBO_VCPUS) || bytes < Number(process.env.HOBO_MEMORY_GB) * 1e9) core.setFailed("The assigned machine does not meet the HoBo request")`,
		},
	};
}

export function compileHostedWorkflow(
	source: string,
	relayOrigin: string,
	machine: HostedMachine = {},
): string {
	const origin = new URL(relayOrigin);
	if (origin.protocol !== "https:" || origin.origin !== relayOrigin)
		throw new Error("Expected a canonical HTTPS relay origin");
	const doc = parseDocument(source);
	if (doc.errors.length || doc.warnings.length)
		throw new Error("Invalid workflow YAML");
	const { jobs } = z
		.object({ jobs: z.record(JobKey, z.looseObject({})) })
		.parse(doc.toJS({ maxAliasCount: 0 }));
	const ids = new Set(Object.keys(jobs).map((key) => key.toLowerCase()));
	let compiled = 0;
	for (const [id, job] of Object.entries(jobs)) {
		const runsOn = z.string().safeParse(job["runs-on"]).data;
		if (
			runsOn === undefined ||
			!(runsOn === "hobo" || runsOn.startsWith("hobo@"))
		) {
			if (Object.hasOwn(job, "hobo"))
				throw new Error("HoBo settings require a HoBo runner");
			continue;
		}
		const route = `hobo_${id}`;
		if (job.uses !== undefined || job["continue-on-error"] !== undefined)
			throw new Error("Hosted jobs must execute steps and enforce failures");
		if (ids.has(route.toLowerCase()))
			throw new Error("Reserved HoBo routing job already exists");
		const options = Request.parse(job.hobo === undefined ? {} : job.hobo);
		const env = machineRequest(
			options.machine === undefined ? machine : options.machine,
		);
		const steps = z.array(z.looseObject({})).min(1).parse(job.steps);
		if (
			job.if !== undefined &&
			/(?:always|failure|cancelled)\s*\(/iu.test(String(job.if))
		)
			throw new Error("A hosted job must require a successful route");
		const plan = parseDocument(
			providerWorkflow.replace("RELAY_ORIGIN", relayOrigin),
		);
		const path = ["jobs", "route", "steps", 0];
		plan.setIn([...path, "env"], {
			...env,
			...target(runsOn),
			HOBO_LABEL: options.label ?? "",
			HOBO_ROUTE: `${relayOrigin}/ci/providers/route`,
		});
		plan.setIn(["jobs", "route", "timeout-minutes"], 3);
		plan.setIn(
			["jobs", "route", "outputs", "probe"],
			"${{ steps.hobo.outputs.probe }}",
		);
		const needs = Needs.optional().parse(job.needs);
		if (needs) plan.setIn(["jobs", "route", "needs"], needs);
		if (job.if !== undefined) plan.setIn(["jobs", "route", "if"], job.if);
		if (env.HOBO_UNKNOWN === "probe") {
			if (
				steps.some(
					(step) =>
						step.if !== undefined &&
						/(?:always|failure|cancelled)\s*\(/iu.test(String(step.if)),
				)
			)
				throw new Error(
					"Discovery requires successful measurement before each step",
				);
			doc.setIn(
				["jobs", id, "steps"],
				[
					verifyCapacity(
						route,
						env,
						z.string().parse(plan.getIn([...path, "uses"])),
					),
					...steps,
				],
			);
		}
		doc.setIn(["jobs", route], plan.getIn(["jobs", "route"]));
		doc.deleteIn(["jobs", id, "hobo"]);
		doc.setIn(
			["jobs", id, "needs"],
			[...(Array.isArray(needs) ? needs : needs ? [needs] : []), route],
		);
		doc.setIn(["jobs", id, "runs-on"], `\${{ needs.${route}.outputs.runner }}`);
		compiled++;
	}
	if (!compiled) throw new Error("No hosted HoBo jobs to compile");
	return doc.toString({ lineWidth: 0 });
}
