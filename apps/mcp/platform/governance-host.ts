import {
	createGovernanceProjections,
	type GovernanceHost,
} from "../src/catalog.js";
import { scheduleGovernanceObserver } from "../src/governance.js";
import {
	type CreateHoboMcpServerOptions,
	createHoboMcpServer,
} from "../src/server.js";

type ObserverOptions = Omit<
	Parameters<typeof scheduleGovernanceObserver>[0],
	"server"
> &
	Required<
		Pick<CreateHoboMcpServerOptions, "cli" | "auditSink" | "observationBudget">
	> & {
		host: Pick<
			GovernanceHost,
			| "observedAtMs"
			| "drift"
			| "health"
			| "approvals"
			| "compliance"
			| "measures"
		>;
	};

export function startGovernanceObserver(options: ObserverOptions) {
	const {
		auth,
		host,
		cli,
		observationBudget,
		auditSink,
		now,
		owner,
		schedule,
		proposeOnce,
	} = options;
	const { observedAtMs, drift, health, approvals, compliance, measures } = host;
	const projections = createGovernanceProjections(auth, {
		observedAtMs,
		drift,
		health,
		approvals,
		compliance,
		measures,
	});
	const sources = Object.keys(projections);
	if (!sources.length) throw new Error("No authorized governance readers");
	const server = createHoboMcpServer({
		cli,
		observationBudget,
		auditSink,
		clock: now,
		now: () => new Date(now()).toISOString(),
		projections,
	});
	let stopped = false;
	const stop = scheduleGovernanceObserver({
		auth,
		server,
		owner,
		now,
		schedule: (tick) =>
			schedule(async (signal) => {
				if (stopped) return;
				if (!sources.every((source) => auth.monitoring?.permits(auth, source)))
					throw new Error("Governance access revoked");
				await tick(signal);
			}),
		proposeOnce,
	});
	return () => {
		if (stopped) return;
		stopped = true;
		stop();
	};
}
