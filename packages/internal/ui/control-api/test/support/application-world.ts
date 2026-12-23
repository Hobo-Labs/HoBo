import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApplicationObservation } from "@hobo/management/operations";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import {
	type DeploymentFact,
	policyPack,
	resourceCommands,
} from "@hobo-labs/platform-sdk/operators";
import {
	type ApplicationInstaller,
	createControlApiServer,
	type OperationsMount,
	operationSession,
} from "../../src/index.js";

const scope = {
	tenant: "studio",
	project: "assistant",
	environment: "prod",
	resource: "server",
};
const browserRecovery = "Chat still works. Plan a retry to restore web tasks.";
const services = (browser: "healthy" | "unhealthy" | "starting" | "stopped") =>
	[
		{ name: "server", state: "healthy", dependsOn: ["browser"] },
		{
			name: "browser",
			state: browser,
			dependsOn: [],
			recovery: browserRecovery,
		},
	] satisfies ApplicationObservation["services"];

export async function openApplicationWorld({
	actions,
	code,
	installer,
	viewer = false,
}: {
	readonly actions?: readonly string[];
	readonly code?: string;
	readonly installer?: ApplicationInstaller;
	readonly viewer?: boolean;
} = {}) {
	const hoboHome = await mkdtemp(join(tmpdir(), "application-world-"));
	const store = createRuntimeLocalEventStore({ dataDir: hoboHome });
	const executed: string[] = [];
	const state = {
		condition: "healthy" as DeploymentFact["condition"],
		probe: 1,
		probedAtMs: Date.now(),
		application: {} as Partial<ApplicationObservation>,
		confirmed: undefined as string | undefined,
	};
	const effect = (after: DeploymentFact["condition"]) => ({
		maximumCostMicros: async () => 0,
		async execute({ request }: { request: { action: string } }) {
			executed.push(request.action);
			state.condition = after;
			state.probe++;
			state.probedAtMs = Date.now();
			state.application =
				after === "stopped"
					? { install: "stopped", reachability: "unreachable" }
					: {};
		},
		verify: async () => true,
	});
	const ownerId = "owner";
	const actor = {
		kind: "user",
		id: viewer ? "viewer" : ownerId,
	} as const;
	const commands = resourceCommands({
		scope,
		actor,
		tenant: scope.tenant,
		ownerId,
		store,
		now: () => new Date().toISOString(),
		policyPack: policyPack("scope", {}, []),
		observe: async () => ({
			condition: state.condition,
			revision: "r1",
			rollbackRef: "r0",
			observedAtMs: state.probedAtMs,
			evidenceRef: `probe-${state.probe}`,
		}),
		effects: {
			pause: effect("stopped"),
			resume: effect("healthy"),
			retry: effect("healthy"),
		},
	});
	const session = Object.assign(commands, {
		...(actions && { actions }),
		...(installer && { installer }),
		application: {
			async confirm(revision: string) {
				if (revision !== "r1") return false;
				state.confirmed = revision;
				state.application = {};
				return true;
			},
			clock: { now: () => new Date().toISOString() },
			observe: async (): Promise<ApplicationObservation> => ({
				scope,
				name: "Assistant",
				revision: "r1",
				evidenceRef: `probe-${state.probe}`,
				observedAtMs: Date.now(),
				install: "complete",
				reachability: "reachable",
				ownerAccess: "confirmed",
				model: "owner-confirmed",
				tls: "valid",
				lastHealthyAtMs: Date.now() - 60_000,
				address: "https://assistant.example.org",
				services: services("healthy"),
				logs: [
					{
						atMs: Date.now() - 5000,
						service: "browser",
						level: "warning",
						code: "health-check-retried",
					},
				],
				guides: [
					{
						label: "Restore a backup",
						url: "https://docs.example.org/restore",
					},
				],
				stoppedCharges: [
					{ item: "Data volume", monthlyMicros: 4_500_000, currency: "USD" },
					{ item: "Host", currency: "USD" },
				],
				cpuPercent: 4,
				memory: { usedMiB: 900, totalMiB: 4096 },
				disk: { usedMiB: 10_000, totalMiB: 40_000 },
				...state.application,
			}),
		},
	});
	let unused = code;
	const secret = "s".repeat(43);
	const operations: OperationsMount = code
		? {
				async redeem(given) {
					if (given !== unused) return undefined;
					unused = undefined;
					return secret;
				},
				resolve: async (req) =>
					operationSession(req) === secret ? session : undefined,
			}
		: { resolve: async () => session };
	const server = await createControlApiServer({ hoboHome, operations });
	return {
		state,
		executed,
		url: `${server.url}/operations`,
		async close() {
			await server.close();
			store.close();
			await rm(hoboHome, { recursive: true, force: true });
		},
	};
}

export const ownerStates: readonly {
	readonly label: string;
	readonly opens: boolean;
	readonly next: RegExp;
	readonly condition?: DeploymentFact["condition"];
	readonly application: Partial<ApplicationObservation>;
}[] = [
	{
		label: "Starting",
		opens: false,
		next: /Wait for the services/u,
		application: {
			install: "starting",
			reachability: "unreachable",
			services: services("starting"),
		},
	},
	{
		label: "Ready for sign-in",
		opens: true,
		next: /sign in through its own page/u,
		application: { ownerAccess: "unknown", model: "unknown" },
	},
	{
		label: "Model needed",
		opens: true,
		next: /connect a model/u,
		application: { model: "needed" },
	},
	{
		label: "Running",
		opens: true,
		next: /No change required/u,
		application: {},
	},
	{
		label: "Degraded",
		opens: true,
		next: /Chat still works/u,
		condition: "health-failed",
		application: { services: services("unhealthy") },
	},
	{
		label: "Degraded",
		opens: true,
		next: /Free space/u,
		condition: "volume-full",
		application: { disk: { usedMiB: 39_900, totalMiB: 40_000 } },
	},
	{
		label: "Degraded",
		opens: false,
		next: /Do not sign in/u,
		condition: "certificate-expired",
		application: { tls: "failed" },
	},
	{
		label: "Stopped",
		opens: false,
		next: /Plan a resume/u,
		condition: "stopped",
		application: {
			install: "stopped",
			reachability: "unreachable",
			services: services("stopped"),
		},
	},
	{
		label: "Starting",
		opens: false,
		next: /Wait for the services/u,
		condition: "unknown",
		application: {
			install: "starting",
			reachability: "unreachable",
			services: services("starting"),
		},
	},
	{
		label: "Unknown",
		opens: false,
		next: /could not be reached/u,
		application: { reachability: "unreachable" },
	},
	{
		label: "Unknown",
		opens: false,
		next: /out of date/u,
		application: { observedAtMs: 1_800_000_000_000 },
	},
];
