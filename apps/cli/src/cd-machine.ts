import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { ApplicationBundle, ApplicationSpec } from "./cd-application.js";
import {
	checkMachineRoot,
	collect,
	digest,
	intact,
	machinePointer,
	type Pointer,
	readState,
	type State,
	stage,
	undrifted,
	update,
} from "./cd-machine-files.js";
import {
	type MachineServices,
	startService,
	systemServices,
} from "./cd-machine-service.js";
import { acquireLocalStateLock } from "./local-state-lock.js";

export { systemServices };

const service = z.strictObject({
	name: z.string().regex(/^[a-zA-Z0-9][\w.-]{0,99}$/u),
	port: z.number().int().min(1).max(65535),
});
export const machineTarget = z.strictObject({
	type: z.literal("machine"),
	root: z.string().refine(isAbsolute),
	service: service.optional(),
	stagingBytes: z.number().int().min(0).safe().optional(),
	rollbackHolds: z.array(digest).max(512).optional(),
});
export type MachineTarget = z.infer<typeof machineTarget>;
export type MachineRelease = Readonly<{
	app: ApplicationBundle;
	owner: string;
	build: string;
	fence: bigint;
	write: boolean;
	approved?: boolean;
	signal: AbortSignal;
}>;
export type RecoveryDecision = "approved" | "pending" | "revoked";
export type MachineAuthority = Readonly<{
	current(): Promise<boolean>;
	restore(build: string): Promise<RecoveryDecision>;
	checkpoint?(
		phase: "before-switch" | "after-switch" | "during-health",
	): Promise<void>;
}>;

export async function checkMachine(
	target: MachineTarget,
	spec: ApplicationSpec,
	{ owner, build, fence }: Pick<MachineRelease, "owner" | "build" | "fence">,
	services: MachineServices,
	enrolled: boolean,
) {
	const { platform, arch, kind } = spec;
	const { root, service } = target;
	if (
		!owner ||
		!digest.safeParse(build).success ||
		fence < 1n ||
		(platform !== "portable" && platform !== process.platform) ||
		(arch !== "universal" && arch !== process.arch) ||
		!(service
			? kind === "native" || kind === "service"
			: kind === "native" || kind === "static")
	)
		throw new Error("Incompatible machine target.");
	await checkMachineRoot(root);
	if (
		service &&
		((enrolled && !services.available) ||
			(services.available && !(await services.available(service.name))))
	)
		throw new Error("Service supervisor unavailable.");
}

export async function installMachine(
	raw: MachineTarget,
	release: MachineRelease,
	services: MachineServices = systemServices,
	authority?: MachineAuthority,
) {
	const target = machineTarget.parse(raw);
	const { app, build, fence, owner, write, approved = true, signal } = release;
	const { root, service } = target;
	const next = machinePointer(root, build, app);
	const guard = async () => {
		signal.throwIfAborted();
		if (authority && !(await authority.current()))
			throw new Error("Machine lease or enrollment expired.");
		signal.throwIfAborted();
	};
	await guard();
	await checkMachine(target, app.spec, release, services, !!authority);
	const statePath = join(root, "active.json");
	const unlock = write
		? acquireLocalStateLock(join(root, "lease.sqlite"))
		: undefined;
	const persist = async (saved: State) => {
		await guard();
		await update(statePath, saved);
	};
	const decide = async (candidate: Pointer) =>
		authority ? await authority.restore(candidate.build) : "approved";
	const expected = (candidate: Pointer) =>
		decide(candidate).catch((): RecoveryDecision => "pending");
	const restore = async (saved: State, candidate: Pointer | null) => {
		await guard();
		const decision = candidate ? await decide(candidate) : "approved";
		if (decision === "pending")
			throw new Error("Recovery approval unavailable.");
		const prior = decision === "approved" ? candidate : null;
		if (prior) await intact(root, prior);
		const restoring = {
			...saved,
			active: prior ?? undefined,
			recovery: prior,
			fence: String(fence),
		};
		await persist(restoring);
		if (service) {
			await guard();
			if (prior) await startService(service, prior.build, signal, services);
			else await services.change(service.name, "stop");
		}
		await persist({ ...restoring, recovery: undefined });
		return prior;
	};
	const finish = async (saved: State, changed = true) => {
		if (changed) await persist(saved);
		const installed = await collect(
			root,
			saved,
			target.rollbackHolds ?? [],
			guard,
		);
		if (installed.length !== saved.installed?.length)
			await persist({ ...saved, installed });
	};
	try {
		let previous = await readState(statePath, owner);
		if (BigInt(previous.fence) > fence)
			throw new Error("Stale installation fence.");
		if (!approved && previous.recovery === undefined)
			throw new Error("Release is not approved.");
		if (previous.recovery !== undefined) {
			if (!write) return false;
			const { active: serving, recovery } = previous;
			const finished =
				(!recovery || (await expected(recovery)) === "revoked") &&
				service &&
				serving &&
				((approved && serving.build === build) ||
					(await expected(serving)) === "approved") &&
				(await services.healthy(service.port, serving.build, signal)) &&
				(await intact(root, serving).then(
					() => true,
					() => false,
				));
			if (!finished) {
				const restored = await restore(previous, recovery);
				return restored?.build === build;
			}
			previous = { ...previous, fence: String(fence), recovery: undefined };
			await persist(previous);
			if (!approved) throw new Error("Release is not approved.");
		}
		const active =
			previous.active?.build === build && previous.active.entry === next.entry;
		if (active) await undrifted(root, next);
		const ready =
			active &&
			(!service || (await services.healthy(service.port, build, signal)));
		if (!write) return ready;
		await guard();
		const retained: State = {
			...previous,
			fence: String(fence),
			active: active ? next : previous.active,
			installed: [...new Set([...(previous.installed ?? []), build])],
		};
		if (ready) {
			await finish(
				retained,
				previous.fence !== retained.fence || !previous.active?.files,
			);
			return true;
		}
		const restorable =
			retained.active &&
			service &&
			(await expected(retained.active)) !== "revoked"
				? retained.active
				: null;
		if (restorable) await intact(root, restorable);
		await stage(root, next, app, target.stagingBytes);
		await persist(retained);
		await authority?.checkpoint?.("before-switch");
		const predecessor = active ? previous.predecessor : retained.active;
		const pending: State = {
			...retained,
			active: next,
			predecessor: service ? previous.predecessor : predecessor,
			recovery: service ? restorable : undefined,
		};
		await persist(pending);
		await authority?.checkpoint?.("after-switch");
		let interrupted = false;
		try {
			if (service) {
				await guard();
				await startService(service, build, signal, services, async () => {
					interrupted = true;
					await authority?.checkpoint?.("during-health");
					interrupted = false;
				});
			}
			await intact(root, next);
			await guard();
		} catch (error) {
			if (!interrupted && service) await restore(pending, restorable);
			throw error;
		}
		await finish({ ...pending, predecessor, recovery: undefined }, !!service);
		return true;
	} finally {
		unlock?.();
	}
}
