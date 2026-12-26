export type RunnerMachineClass = Readonly<{ vcpus: number; memoryGb: number }>;
export type RunnerMachineNeeds = Readonly<{
	vcpus?: number | undefined;
	memoryGb?: number | undefined;
}>;

export function machineShortfall(
	needs: RunnerMachineNeeds | undefined,
	machine: RunnerMachineClass,
): string | undefined {
	if (needs?.vcpus !== undefined && needs.vcpus > machine.vcpus)
		return `job needs ${needs.vcpus} vCPU; this machine class has ${machine.vcpus}`;
	if (needs?.memoryGb !== undefined && needs.memoryGb > machine.memoryGb)
		return `job needs ${needs.memoryGb} GB; this machine class has ${machine.memoryGb}`;
	return undefined;
}
