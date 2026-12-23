import {
	type PilotObservation,
	type PilotScope,
	type PilotWindow,
	pilotDashboard,
	pilotPermissions,
} from "@hobo/ci-agent";

type Role = PilotObservation["role"];
type TimedObservation = PilotObservation & { readonly atMs: number };
type EvidenceStatus =
	| { readonly state: "unobserved" | "available" }
	| { readonly state: "failed"; readonly reason?: "transport" | "storage" };
interface RecordedEvidence {
	readonly status: EvidenceStatus;
	readonly atMs: number;
}
const withdrawalPollMs = 1000;

export interface CiEngineeringPilot {
	readonly scope: Readonly<PilotScope>;
	readonly verifyScope: (scope: Readonly<PilotScope>) => boolean;
	readonly window: () => PilotWindow;
	readonly observations: () => readonly TimedObservation[];
}

type Quota = ReturnType<typeof pilotDashboard>["quotas"]["tokens"];

function measuredQuota(quota: Quota) {
	return { ...quota, exceededBy: Math.max(0, quota.used - quota.limit) };
}

function observation(
	role: Role,
	state: PilotObservation["state"],
): TimedObservation {
	return {
		role,
		state,
		atMs: Date.now(),
		waitingForOwnerMs: 0,
		queueLagMs: 0,
		writes: 0,
		duplicatesPrevented: 0,
	};
}

export function enrollPilot(input: {
	pilot: CiEngineeringPilot;
	repository: string;
	installationId: number;
	mode: "dry-run" | "execute";
	report: (message: string) => void;
}) {
	const { pilot, mode } = input;
	const scope = Object.freeze({ ...pilot.scope });
	if (
		scope.repository !== input.repository ||
		scope.installation !== input.installationId
	)
		throw new Error("CI pilot scope does not match this installation.");
	const outcomes = new Map<Role, TimedObservation>();
	let evidence: RecordedEvidence = {
		status: { state: "unobserved" },
		atMs: 0,
	};
	let reported: string | undefined;
	const permissions = (window: PilotWindow) =>
		pilotPermissions(scope, window, Date.now(), (candidate) =>
			pilot.verifyScope(candidate),
		);
	function withdrawn() {
		try {
			return !permissions({ ...pilot.window(), tokens: 0 }).observe;
		} catch {
			return true;
		}
	}
	function measure(window: PilotWindow, paused: readonly Role[]) {
		const view = (observations: readonly TimedObservation[]) => {
			const { quotas, ...health } = pilotDashboard(scope, window, [
				...[...outcomes.values(), ...observations]
					.filter(({ atMs }) => atMs >= window.startedAtMs)
					.sort((left, right) => left.atMs - right.atMs),
				...paused.map((role) => observation(role, "paused")),
			]);
			return {
				...health,
				quotas: {
					tokens: measuredQuota(quotas.tokens),
					comments: measuredQuota(quotas.comments),
					issues: measuredQuota(quotas.issues),
				},
			};
		};
		try {
			return { telemetry: "available", ...view(pilot.observations()) };
		} catch {
			return { telemetry: "unavailable", ...view([]) };
		}
	}
	function snapshot(paused: readonly Role[]) {
		try {
			const window = pilot.window();
			const { observe, allowed, allowIssues } = permissions(window);
			return {
				event: "agent.pilot",
				permitted: {
					observe,
					comments: allowed.size > 0,
					issues: allowIssues,
				},
				evidence:
					evidence.atMs >= window.startedAtMs
						? evidence.status
						: { state: "unobserved" },
				...measure(window, paused),
			};
		} catch {
			return { event: "agent.pilot_unavailable" };
		}
	}
	return {
		grants(role: Role) {
			const { observe, allowed, allowIssues } = permissions(pilot.window());
			if (mode === "dry-run" || role === "analytics") return observe;
			if (role === "issues") return allowIssues;
			return allowed.has(role === "review" ? "ci.review" : "ci.readiness");
		},
		async supervise(
			signal: AbortSignal,
			run: (signal: AbortSignal) => Promise<void>,
		) {
			const withdrawal = new AbortController();
			const watch = setInterval(() => {
				if (withdrawn()) withdrawal.abort();
			}, withdrawalPollMs);
			watch.unref();
			const stop = () => clearInterval(watch);
			signal.addEventListener("abort", stop, { once: true });
			try {
				await run(AbortSignal.any([signal, withdrawal.signal]));
				withdrawal.signal.throwIfAborted();
			} finally {
				stop();
				signal.removeEventListener("abort", stop);
			}
		},
		record(role: Role, state: PilotObservation["state"]) {
			outcomes.set(role, observation(role, state));
		},
		failRunning() {
			const running = Array.from(outcomes.values()).filter(
				({ state }) => state === "running",
			);
			for (const { role } of running)
				outcomes.set(role, observation(role, "failed"));
			return running.length > 0;
		},
		recordEvidence(status: EvidenceStatus) {
			evidence = { status, atMs: Date.now() };
		},
		report(paused: readonly Role[]) {
			const message = JSON.stringify(snapshot(paused));
			if (message === reported) return;
			reported = message;
			input.report(message);
		},
	};
}
