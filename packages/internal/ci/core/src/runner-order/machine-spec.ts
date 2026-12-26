import { z } from "zod";
import type {
	RunnerMachineRequirement,
	RunnerOrder,
} from "../_generated/runner_route_pb.js";

export const machineDimensions = {
	vcpus: z.number().int().min(1).max(1024),
	memoryGb: z.number().int().min(1).max(16384),
	arch: z.enum(["x64", "arm64"]),
	os: z.enum(["linux", "macos", "windows"]),
};
export const MachineCapacitySchema = z.strictObject(machineDimensions);
export type MachineCapacity = z.infer<typeof MachineCapacitySchema>;
export const MachineRequirementSchema = MachineCapacitySchema.partial()
	.extend({ unknown: z.enum(["skip", "probe"]).optional() })
	.refine(
		(m) =>
			m.vcpus !== undefined ||
			m.memoryGb !== undefined ||
			m.arch !== undefined ||
			m.os !== undefined,
		"Declare at least one machine requirement.",
	);
export type MachineRequirement = Pick<
	RunnerMachineRequirement,
	"vcpus" | "memoryGb" | "arch" | "os" | "unknown"
>;
export type MachineFlavor = Readonly<{
	label: string;
	capacity: Partial<MachineCapacity>;
	explicitOnly?: boolean;
}>;
export type MachineCatalog = (
	provider: string,
	isPrivate: boolean,
	runId: string,
) => readonly MachineFlavor[];

export function machineForJob(
	order: Pick<RunnerOrder, "machine" | "jobMachines">,
	job: string,
) {
	const override = Object.hasOwn(order.jobMachines, job)
		? order.jobMachines[job]
		: undefined;
	return override ?? order.machine;
}

export function machineFit(
	spec: MachineRequirement,
	capacity?: Partial<MachineCapacity>,
) {
	let missing = false;
	for (const key of ["vcpus", "memoryGb"] as const) {
		const min = spec[key];
		if (min === undefined) continue;
		const actual = capacity?.[key];
		if (actual === undefined) missing = true;
		else if (!Number.isFinite(actual) || actual < min) return "mismatch";
	}
	for (const key of ["os", "arch"] as const) {
		const expected = spec[key];
		if (expected === undefined) continue;
		const actual = capacity?.[key];
		if (actual === undefined) missing = true;
		else if (actual !== expected) return "mismatch";
	}
	return missing ? "unknown" : "fit";
}

export function nativeMachineLabel(
	flavors: readonly MachineFlavor[],
	spec: MachineRequirement,
	minCpu = 0,
) {
	const candidates = flavors.filter((f) => !f.explicitOnly);
	const want = {
		...spec,
		vcpus: Math.max(minCpu, spec.vcpus ?? 0) || undefined,
	};
	return (
		candidates.find((f) => machineFit(want, f.capacity) === "fit")?.label ??
		candidates.find((f) => machineFit(want, f.capacity) === "unknown")?.label
	);
}

export const MachineObservationSchema = z.strictObject({
	repository: z.string().min(3).max(140),
	provider: z.string().min(1).max(80),
	label: z.string().min(1).max(200),
	observedAt: z.iso.datetime({ offset: true }),
	capacity: MachineCapacitySchema,
});
export type MachineObservation = z.infer<typeof MachineObservationSchema>;
export type MachineTarget = Pick<
	MachineObservation,
	"provider" | "repository" | "label"
>;
export type MachineInventory = Readonly<{
	nowMs: number;
	observations: readonly MachineObservation[];
}>;
export const MACHINE_MAX_AGE_MS = 60 * 60 * 1000;

function sameTarget(a: MachineTarget, b: MachineTarget) {
	return (
		a.provider === b.provider &&
		a.repository.toLowerCase() === b.repository.toLowerCase() &&
		a.label.toLowerCase() === b.label.toLowerCase()
	);
}

export function machineVerdict(
	spec: MachineRequirement,
	target: MachineTarget,
	flavors: readonly MachineFlavor[],
	inventory?: MachineInventory,
) {
	const published = flavors.find(
		(f) => f.label.toLowerCase() === target.label.toLowerCase(),
	)?.capacity;
	const baseline = machineFit(spec, published);
	if (!inventory || baseline === "mismatch") return baseline;
	const rows = inventory.observations.filter((row) => sameTarget(row, target));
	if (rows.length === 0) return baseline;
	const observed = rows.length === 1 ? rows[0] : undefined;
	if (!observed) return "unknown";
	const age = inventory.nowMs - Date.parse(observed.observedAt);
	if (!(age >= 0 && age < MACHINE_MAX_AGE_MS)) return "unknown";
	return machineFit(spec, observed.capacity);
}

export type MachineProbe = (
	target: MachineTarget,
	signal: AbortSignal,
) => Promise<MachineCapacity | undefined>;

function targetKey(target: MachineTarget) {
	return JSON.stringify([
		target.repository.toLowerCase(),
		target.provider,
		target.label.toLowerCase(),
	]);
}

export class MachineDiscovery {
	private readonly history = new Map<
		string,
		{ at: number; row?: MachineObservation }
	>();
	constructor(
		private readonly probe: MachineProbe,
		private readonly timeoutMs = 3000,
	) {}
	async discover(targets: readonly MachineTarget[], nowMs: number) {
		const known = new Map<string, MachineObservation>();
		let next: MachineTarget | undefined;
		let oldest = Infinity;
		for (const target of targets) {
			const key = targetKey(target);
			const prior = this.history.get(key);
			if (
				prior &&
				nowMs >= prior.at &&
				nowMs - prior.at < (prior.row ? MACHINE_MAX_AGE_MS : 60_000)
			) {
				if (prior.row) known.set(key, prior.row);
				continue;
			}
			const at = prior && nowMs >= prior.at ? prior.at : -Infinity;
			if (at < oldest) {
				next = target;
				oldest = at;
			}
		}
		if (next) {
			const row = await this.measure(next, nowMs);
			if (row) known.set(targetKey(row), row);
		}
		return [...known.values()];
	}
	async learn(target: MachineTarget, nowMs: number) {
		return (await this.discover([target], nowMs))[0];
	}
	private async measure(
		target: MachineTarget,
		nowMs: number,
	): Promise<MachineObservation | undefined> {
		const key = targetKey(target);
		this.history.delete(key);
		if (this.history.size >= 512)
			this.history.delete(this.history.keys().next().value ?? "");
		this.history.set(key, { at: nowMs });
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const deadline = new Promise<undefined>((resolve) => {
				timer = setTimeout(
					() => {
						controller.abort();
						resolve(undefined);
					},
					Math.min(5000, Math.max(this.timeoutMs, 1)),
				);
			});
			const capacity = await Promise.race([
				this.probe({ ...target }, controller.signal),
				deadline,
			]);
			if (!capacity) return undefined;
			const row = MachineObservationSchema.parse({
				...target,
				capacity,
				observedAt: new Date(nowMs).toISOString(),
			});
			this.history.set(key, { at: nowMs, row });
			return row;
		} catch {
			return undefined;
		} finally {
			clearTimeout(timer);
		}
	}
}
