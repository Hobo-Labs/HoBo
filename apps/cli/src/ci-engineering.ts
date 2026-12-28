import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
	createEvidenceScheduler,
	type EvidenceScheduler,
	type GeneratedPaths,
	githubEvidenceRead,
	type RelayConnection,
} from "@hobo/ci-agent/relay";
import { verifyIngressForward } from "@hobo/ci-gh-actions";
import type { GithubTransport } from "@hobo/ci-gh-actions/cli-serve";
import { z } from "zod";
import {
	type CiEngineeringPilot,
	enrollPilot,
} from "./ci-engineering-pilot.js";

type Schedules = Parameters<typeof createEvidenceScheduler>[0]["schedules"];
const roles = ["review", "stewardship", "analytics", "issues"] as const;
type Role = (typeof roles)[number];

export interface CiEngineeringSchedules {
	readonly mode?: "dry-run" | "execute";
	readonly queueEnabled: (connection: RelayConnection) => boolean;
	readonly authorize: (
		role: Role | "queue",
		connection: RelayConnection,
	) => boolean;
	readonly schedules: Schedules;
	readonly generated?: GeneratedPaths;
	readonly pilot?: CiEngineeringPilot;
	readonly events?: {
		readonly ownActorId: number;
		readonly subscribe: (
			receive: EvidenceScheduler["receive"],
			signal: AbortSignal,
		) => void | Promise<void>;
	};
}

export async function prepareCiEngineering(input: {
	repository: string;
	installationId: number | undefined;
	directory: string;
	github: GithubTransport;
	webhookSecret: string;
	host: CiEngineeringSchedules;
	report: (message: string) => void;
}) {
	const { repository, installationId, host } = input;
	if (
		!installationId ||
		!Number.isSafeInteger(installationId) ||
		installationId < 1
	)
		throw new Error("CI engineering requires --installation-id.");
	const target = Object.freeze({ repository, installationId });
	const { events, generated, mode = "dry-run" } = host;
	const pilot =
		host.pilot === undefined
			? undefined
			: enrollPilot({
					...target,
					pilot: host.pilot,
					mode,
					report: input.report,
				});
	const configured = { ...host.schedules };
	const lifetime = new AbortController();
	let active = false;
	const matches = (connection: RelayConnection) =>
		active &&
		connection.repository === repository &&
		connection.installationId === installationId;
	const allowed = (role: Role | "queue", connection: RelayConnection) => {
		if (!matches(connection)) return false;
		try {
			return (
				host.authorize(role, target) === true &&
				(role === "queue"
					? mode === "execute" && host.queueEnabled(target) === true
					: configured[role] === host.schedules[role] &&
						configured[role]?.enabled(target) === true &&
						(!pilot || pilot.grants(role)))
			);
		} catch {
			return false;
		}
	};
	const reportPilot = () => {
		if (matches(target))
			pilot?.report(
				roles.filter((role) => configured[role] && !allowed(role, target)),
			);
	};
	const handledFailures = new Set<Role>();
	const schedules: Schedules = {};
	for (const role of roles) {
		const schedule = configured[role];
		if (!schedule) continue;
		schedules[role] = {
			...(mode === "execute" && schedule),
			intervalMs: schedule.intervalMs,
			enabled: (connection) => allowed(role, connection),
			async run(evidence, signal, ...checkpoint) {
				signal.throwIfAborted();
				try {
					if (!allowed(role, target)) throw new Error("CI role paused");
					pilot?.record(role, "running");
					if (mode === "execute") {
						const run = (active: AbortSignal) =>
							schedule.run(evidence, active, ...checkpoint);
						await (pilot ? pilot.supervise(signal, run) : run(signal));
					} else {
						const { number, headSha } = evidence.review;
						input.report(
							JSON.stringify({ event: "agent.preview", role, number, headSha }),
						);
					}
					if (signal.aborted) handledFailures.add(role);
					else pilot?.record(role, "completed");
				} catch (error) {
					handledFailures.add(role);
					if (!signal.aborted)
						pilot?.record(role, allowed(role, target) ? "failed" : "paused");
					throw error;
				}
			},
		};
	}
	const read = githubEvidenceRead(input.github);
	const requireEvidenceAccess = (connection: RelayConnection) => {
		if (!roles.some((role) => allowed(role, connection)))
			throw new Error("CI evidence read denied");
	};
	let readFailed = false;
	let passing = false;
	const delivery = z.object({
		installation: z.object({ id: z.literal(installationId) }),
		repository: z.object({ full_name: z.literal(repository) }),
	});
	if (
		events &&
		(!Number.isSafeInteger(events.ownActorId) || events.ownActorId < 1)
	)
		throw new Error("CI engineering requires its GitHub actor ID.");
	await mkdir(input.directory, { recursive: true, mode: 0o700 });
	const scheduler = createEvidenceScheduler({
		journalPath: join(
			input.directory,
			mode === "execute" ? "engineering.sqlite" : "engineering-preview.sqlite",
		),
		schedules,
		queueEnabled: (connection) => allowed("queue", connection),
		...(generated && {
			generated: (
				connection: RelayConnection,
				baseSha: string,
				signal: AbortSignal,
			) => {
				requireEvidenceAccess(connection);
				return generated(target, baseSha, signal);
			},
		}),
		read: async (connection, path, signal) => {
			readFailed = false;
			requireEvidenceAccess(connection);
			readFailed = true;
			const response = await read(target, path, signal);
			readFailed = false;
			pilot?.recordEvidence({ state: "available" });
			return response;
		},
		...(events && {
			events: {
				ownActorId: events.ownActorId,
				verify: (body: Uint8Array, signature: string) =>
					active &&
					verifyIngressForward(input.webhookSecret, body, signature) &&
					delivery.safeParse(JSON.parse(new TextDecoder().decode(body)))
						.success,
			},
		}),
		onFailure: (role) => {
			if (role === "capture") {
				if (readFailed)
					pilot?.recordEvidence({ state: "failed", reason: "transport" });
				else if (
					!pilot?.failRunning() &&
					roles.some((candidate) => allowed(candidate, target))
				)
					pilot?.recordEvidence({ state: "failed" });
			} else if (!handledFailures.delete(role)) pilot?.record(role, "failed");
			input.report(JSON.stringify({ event: "agent.schedule_failed", role }));
		},
	});
	const evidence: EvidenceScheduler = {
		...scheduler,
		async pass(connection) {
			if (passing || !matches(connection)) return scheduler.pass(connection);
			passing = true;
			pilot?.beginPass();
			try {
				await scheduler.pass(connection);
				if (matches(connection)) pilot?.recoverStorage();
			} catch (error) {
				if (matches(connection)) pilot?.failStorage();
				throw error;
			} finally {
				passing = false;
				if (matches(connection)) reportPilot();
			}
		},
		close() {
			if (lifetime.signal.aborted) return;
			active = false;
			lifetime.abort();
			scheduler.close();
		},
	};
	return {
		evidence,
		async activate() {
			if (active || lifetime.signal.aborted) return;
			try {
				await events?.subscribe(evidence.receive, lifetime.signal);
				active = !lifetime.signal.aborted;
			} catch {
				evidence.close();
				throw new Error("CI engineering event subscription failed.");
			}
			reportPilot();
		},
	};
}
