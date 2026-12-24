import { createHash } from "node:crypto";
import { parseApplicationObservation } from "../_generated/cue/management/parse.js";
import type { ApplicationObservation } from "../_generated/cue/management/types.js";

const observationLifetimeMs = 300_000;
const fullDiskRatio = 0.95;

type Fault = Readonly<{
	reason:
		| "disk-full"
		| "tls-failed"
		| "service-unhealthy"
		| "install-failed"
		| "unexpected-response";
	service?: string;
	action: string;
}>;

export function diskFull(disk: ApplicationObservation["disk"]) {
	return disk && disk.usedMiB >= disk.totalMiB * fullDiskRatio;
}

function faults(seen: ApplicationObservation): readonly Fault[] {
	const found: Fault[] = [];
	if (diskFull(seen.disk))
		found.push({
			reason: "disk-full",
			action:
				"Free space on the data volume or plan a larger one. Keep the current volume until its copy is verified.",
		});
	if (seen.tls === "failed")
		found.push({
			reason: "tls-failed",
			action:
				"Do not sign in. Check that the domain points to this host, then plan a certificate renewal.",
		});
	if (seen.install === "failed")
		found.push({
			reason: "install-failed",
			action:
				"Check progress of the last change before planning a retry. Completed steps and stored data are kept.",
		});
	if (seen.install === "starting" || seen.install === "stopped") return found;
	for (const { name, state, recovery } of seen.services)
		if (state === "unhealthy" || state === "stopped")
			found.push({
				reason: "service-unhealthy",
				service: name,
				action:
					recovery ??
					`Check the ${name} service, then plan a retry of this revision.`,
			});
	if (seen.reachability === "unexpected-response")
		found.push({
			reason: "unexpected-response",
			action:
				"The address answered without the expected sign-in check. Confirm it belongs to this installation before signing in.",
		});
	return found;
}

function correlate(seen: ApplicationObservation, fault: Fault) {
	const { tenant, project, environment, resource } = seen.scope;
	return createHash("sha256")
		.update(
			JSON.stringify([
				tenant,
				project,
				environment,
				resource,
				seen.revision,
				seen.evidenceRef,
				seen.observedAtMs,
				fault.reason,
				fault.service ?? null,
			]),
		)
		.digest("hex")
		.slice(0, 24);
}

function secure({ address, tls }: ApplicationObservation) {
	return (
		tls === "valid" ||
		(tls === "loopback-only" &&
			(address === undefined || address.startsWith("http://127.0.0.1")))
	);
}

function verified(seen: ApplicationObservation) {
	return (
		seen.install === "complete" &&
		seen.reachability === "reachable" &&
		secure(seen) &&
		seen.services.every((service) => service.state === "healthy")
	);
}

function condition(seen: ApplicationObservation, first: Fault | undefined) {
	const { name } = seen;
	if (seen.install === "stopped")
		return {
			state: "stopped",
			next: `Plan a resume to use ${name} again. Stored data is kept.`,
		} as const;
	if (first) return { state: "degraded", next: first.action } as const;
	if (
		seen.install === "starting" ||
		seen.services.some((service) => service.state === "starting")
	)
		return {
			state: "starting",
			next: "Wait for the services to start, then refresh. Refreshing never restarts anything.",
		} as const;
	if (seen.reachability === "unreachable")
		return {
			state: "unknown",
			next: `${name} could not be reached. Check that its host is on and connected, then refresh.`,
		} as const;
	if (!verified(seen))
		return {
			state: "unknown",
			next: `Some checks for ${name} have no result. Refresh to check again before using it.`,
		} as const;
	if (seen.model === "needed")
		return {
			state: "model-needed",
			next: `Open ${name} and connect a model in its settings.`,
		} as const;
	if (seen.ownerAccess === "unknown" && seen.model !== "owner-confirmed")
		return {
			state: "ready-for-sign-in",
			next: `Open ${name} and sign in through its own page.`,
		} as const;
	return {
		state: "running",
		next:
			seen.model === "unknown"
				? `Open ${name} and confirm that its model replies. HoBo does not read conversations.`
				: "No change required.",
	} as const;
}

function unobserved(seen: ApplicationObservation): ApplicationObservation {
	const { cpuPercent, memory, disk, update, backup, ...recorded } = seen;
	return {
		...recorded,
		install: "unknown",
		reachability: "unknown",
		ownerAccess: "unknown",
		model: seen.model === "owner-confirmed" ? seen.model : "unknown",
		tls: "unknown",
		services: seen.services.map(({ name, dependsOn }) => ({
			name,
			dependsOn,
			state: "unknown",
		})),
	};
}

export function applicationStatus(
	input: Parameters<typeof parseApplicationObservation>[0],
	now: number,
) {
	const seen = parseApplicationObservation(input);
	const age = now - seen.observedAtMs;
	const stale = !(age >= 0 && age < observationLifetimeMs);
	const current = stale ? unobserved(seen) : seen;
	const found = faults(current);
	const { state, next } = stale
		? ({
				state: "unknown",
				next: "This observation is out of date. Refresh to check again.",
			} as const)
		: condition(current, found[0]);
	const { address, ...evidence } = current;
	return {
		...evidence,
		state,
		next,
		stale,
		expiresAtMs: seen.observedAtMs + observationLifetimeMs,
		open:
			address &&
			current.install !== "stopped" &&
			current.reachability === "reachable" &&
			secure(current)
				? address
				: null,
		faults: found.map((fault) => ({
			...fault,
			correlationId: correlate(seen, fault),
		})),
	};
}

export type { ApplicationObservation };
export type ApplicationStatus = ReturnType<typeof applicationStatus>;
