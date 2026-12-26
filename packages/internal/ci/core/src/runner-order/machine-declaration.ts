import { hashBindleRequirements, parseBindleRequirements } from "@hobo/bindles";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import { z } from "zod";
import {
	type MachineRequirement,
	MachineRequirementSchema,
	machineDimensions,
} from "./machine-spec.js";

export function parseCiProjectDocument(
	json: string,
): ReturnType<typeof parseBudgetPolicyDocumentJson> {
	if (new TextEncoder().encode(json).byteLength > 262144)
		throw new Error("project configuration too large");
	return parseBudgetPolicyDocumentJson(json);
}

const integer = z.string().regex(/^[1-9][0-9]{0,4}$/u);
const labels = z.strictObject({
	vcpus: integer.optional(),
	memoryGb: integer.optional(),
	arch: machineDimensions.arch.optional(),
	os: machineDimensions.os.optional(),
});
const empty = z.array(z.string()).max(0).optional();
const bindleMachine = z.strictObject({
	requirements: z.strictObject({
		labels,
		require: empty,
		prefer: empty,
		runtimes: empty,
	}),
	unknown: z.enum(["skip", "probe"]).optional(),
});

const authoredMachine = z.union([MachineRequirementSchema, bindleMachine]);

function bindleRequirements(requirement: MachineRequirement) {
	const { vcpus, memoryGb, arch, os } = requirement;
	const labels: Record<string, string> = {};
	if (vcpus !== undefined) labels.vcpus = String(vcpus);
	if (memoryGb !== undefined) labels.memoryGb = String(memoryGb);
	if (arch !== undefined) labels.arch = arch;
	if (os !== undefined) labels.os = os;
	return parseBindleRequirements({ labels });
}

type MachineManifest = Readonly<{
	requirements: ReturnType<typeof parseBindleRequirements>;
	hash: ReturnType<typeof hashBindleRequirements>;
	unknown: string;
}>;

export function machineManifest(
	requirement: MachineRequirement,
): MachineManifest {
	const requirements = bindleRequirements(requirement);
	return {
		requirements,
		hash: hashBindleRequirements(requirements),
		unknown: requirement.unknown ?? "skip",
	};
}

function normalizeMachine(input: z.infer<typeof authoredMachine>) {
	const requirements =
		"requirements" in input
			? parseBindleRequirements(input.requirements)
			: bindleRequirements(input);
	const { vcpus, memoryGb, arch, os } = requirements.labels;
	const spec: Record<string, number | string> = {};
	if (vcpus !== undefined) spec.vcpus = Number(vcpus);
	if (memoryGb !== undefined) spec.memoryGb = Number(memoryGb);
	if (arch !== undefined) spec.arch = arch;
	if (os !== undefined) spec.os = os;
	if (input.unknown !== undefined) spec.unknown = input.unknown;
	return MachineRequirementSchema.parse(spec);
}

export function resolveMachineDeclaration(
	raw: z.input<typeof authoredMachine>,
) {
	return normalizeMachine(authoredMachine.parse(raw));
}

export const MachineDeclarationSchema = authoredMachine
	.superRefine((value, ctx) => {
		try {
			normalizeMachine(value);
		} catch {
			ctx.addIssue({
				code: "custom",
				message: "Declare at least one valid machine dimension.",
			});
		}
	})
	.meta({ id: "MachineDeclaration" });
