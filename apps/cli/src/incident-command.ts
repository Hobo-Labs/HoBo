import { type CampId, PromotionState } from "@hobo/cd-core";
import type { CommandModule, CommandResult } from "@hobo/commands";
import {
	type CdHostOpener,
	isSimulate,
	openDefaultCdHost,
} from "./cd-delivery-command.js";
import { deliveryKey } from "./cd-delivery-key.js";
import { cdOk, cdRefused, cdUsage, parseCdFormat } from "./cd-render.js";
import { topologyFilesOf } from "./cd-topology.js";
import { defaultHoboHome } from "./hobo-home.js";

export interface IncidentCommandDeps {
	readonly env?: NodeJS.ProcessEnv;
	readonly hoboHome?: string;
	readonly openCd?: CdHostOpener;
}

const USAGE = [
	"hobo incident status [--camp <a,b>]",
	"hobo incident open --camp <camp> --signal slo-burn|apply-failed|verification-failed [--reason <text>]",
] as const;

export const INCIDENT_STATES = Object.freeze([
	PromotionState.FAILED,
	PromotionState.ROLLED_BACK,
	PromotionState.REJECTED,
]);

function camps(value: string | null | undefined): readonly CampId[] {
	return (value ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s !== "") as CampId[];
}

export function createIncidentCommand(
	deps: IncidentCommandDeps = {},
): CommandModule<"incident"> {
	return {
		run: async ({ args, flags, context, emitProgress }) => {
			const f = { ...flags.subcommandOptions, json: flags.json };
			const sub = args[0] ?? "status";
			const format = parseCdFormat(f);
			const fmt = format.ok ? format.format : "text";
			if (sub !== "status" && sub !== "open")
				return {
					...cdUsage({
						code: "HOBO_INCIDENT_USAGE",
						subcommand: sub,
						message: `unknown subcommand "${sub}"`,
						usage: USAGE,
					}),
					message: `hobo incident: unknown subcommand "${sub}"`,
					data: { command: "incident", subcommands: ["status", "open"] },
				};
			const env = deps.env ?? process.env;
			const opened = await (deps.openCd ?? openDefaultCdHost)({
				simulate: isSimulate(f),
				cwd: flags.cwd || context.cwd,
				env,
				home: deps.hoboHome ?? defaultHoboHome(env),
				topologyFiles: topologyFilesOf(f, env),
			});
			if (!opened.ok)
				return cdRefused({
					reasons: opened.reasons,
					subcommand: `incident ${sub}`,
					format: fmt,
				});
			const { host } = opened.value;
			try {
				if (sub === "status") {
					const selected = camps(f.camp ?? flags.camp);
					const promotions = (
						selected.length === 0
							? await host.cd.promotions.list({ limit: 200 })
							: (
									await Promise.all(
										selected.map((campId) =>
											host.cd.promotions.list({ campId, limit: 200 }),
										),
									)
								).flat()
					).filter((p) => INCIDENT_STATES.includes(p.state));
					const failovers = await host.cd.failover.list({ limit: 200 });
					const result: CommandResult = cdOk({
						code: "HOBO_INCIDENT_STATUS",
						summary:
							promotions.length + failovers.length === 0
								? "incident: no active CD incident"
								: `incident: ${promotions.length} failed/rolled-back promotion(s), ${failovers.length} failover(s)`,
						format: fmt,
						data: {
							command: "incident",
							subcommand: "status",
							simulated: host.simulated,
							active: promotions.length + failovers.length > 0,
							promotions,
							failovers,
							defaultPath: "rollback",
						},
					});
					return result;
				}
				const [campId] = camps(f.camp ?? flags.camp);
				if (!campId)
					return cdUsage({
						code: "HOBO_INCIDENT_USAGE",
						subcommand: "incident open",
						message: "missing --camp",
						usage: USAGE,
					});
				const signal = f.signal || "slo-burn";
				const reason = f.reason || `incident: ${signal}`;
				emitProgress(`incident open camp=${campId} signal=${signal}`);
				const rolled = await host.cd.deliveryActions.dispatch(
					{
						verb: "rollback",
						campId,
						reason,
						idempotencyKey: `incident-${deliveryKey({ campId, reason })}`,
					},
					host.ctx,
				);
				if (!rolled.ok)
					return cdRefused({
						reasons: rolled.reasons,
						subcommand: "incident open",
						format: fmt,
					});
				const { status, id, promotion, proposal } = rolled.value;
				const waiting = status === "proposed";
				return cdOk({
					code: waiting ? "HOBO_INCIDENT_PROPOSED" : "HOBO_INCIDENT_OPEN",
					summary: waiting
						? `incident: proposed a rollback of ${campId} as ${id}; a person with the grant decides it with hobo cd approve ${id}`
						: `incident: rollback ${id} for ${campId}`,
					format: fmt,
					data: {
						command: "incident",
						subcommand: "open",
						simulated: host.simulated,
						signal,
						campId,
						...(promotion && { promotion }),
						...(proposal && { proposal }),
					},
				});
			} finally {
				await opened.value.close();
			}
		},
	};
}
