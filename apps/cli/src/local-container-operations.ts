import {
	type ApplicationObservation,
	applicationAlerts,
	SupportReports,
} from "@hobo/management/operations";
import type { ApplicationObserver } from "@hobo/ui-control-api";
import type { createRuntimeLocalEventStore } from "@hobo-labs/platform-sdk/runtimes/local";
import { z } from "zod";

const observed = "application.Observed";
const checkMs = 60_000;

const evidence = z.object({
	revision: z.string(),
	evidenceRef: z.string(),
	observedAtMs: z.number(),
	install: z.enum(["starting", "complete", "failed", "stopped", "unknown"]),
	reachability: z.enum([
		"reachable",
		"unexpected-response",
		"unreachable",
		"unknown",
	]),
	disk: z.object({ usedMiB: z.number(), totalMiB: z.number() }).optional(),
	backup: z.enum(["verified", "completed", "failed"]).optional(),
});

type LocalOperations = Required<
	Pick<ApplicationObserver, "history" | "observe" | "support">
> & {
	settled(): Promise<void>;
	close(): Promise<void>;
};

export function localContainerOperations(input: {
	readonly store: ReturnType<typeof createRuntimeLocalEventStore>;
	readonly scope: ApplicationObservation["scope"];
	readonly observe: (signal: AbortSignal) => Promise<ApplicationObservation>;
	readonly deployed?: () => Promise<boolean>;
	readonly report?: ((line: string) => void) | undefined;
	readonly countedChecks?: number;
}): LocalOperations {
	const {
		countedChecks = 1000,
		deployed = async () => true,
		observe,
		report,
		scope,
		store,
	} = input;
	const stream = `application-alerts:${scope.resource}`;
	const actor = { kind: "agent", id: "local-alerts" } as const;

	const conditions = (seen: readonly ApplicationObservation[]) =>
		applicationAlerts(seen, Date.now())
			.map(({ condition }) => condition)
			.join();

	async function active() {
		let seen: ApplicationObservation[] = [];
		let seq = 0;
		for await (const event of store.read(stream)) {
			seq = event.seq;
			if (event.type !== observed) continue;
			const { backup, disk, ...known } = evidence.parse(event.data);
			const next: ApplicationObservation = {
				...known,
				...(backup && { backup }),
				...(disk && { disk }),
				scope,
				name: scope.project,
				ownerAccess: "unknown",
				model: "unknown",
				tls: "unknown",
				services: [],
				logs: [],
				guides: [],
			};
			seen.push(next);
			if (!conditions([next]) && !conditions(seen)) seen = [];
		}
		return { seen, seq };
	}

	async function record(latest: ApplicationObservation, repeats: boolean) {
		const { seen, seq } = await active();
		const changed = conditions(seen) !== conditions([...seen, latest]);
		const counted =
			repeats &&
			applicationAlerts([...seen, latest], Date.now()).some(
				({ failures, lastSeenAtMs }) =>
					lastSeenAtMs === latest.observedAtMs && failures <= countedChecks,
			);
		const full =
			seen.length >= 5 * countedChecks && conditions([...seen, latest]) !== "";
		if (closed.signal.aborted || full || !(changed || counted)) return;
		await store.append(
			stream,
			[{ type: observed, data: evidence.parse(latest) }],
			{ expectedSeq: seq, actor, tenant: scope.tenant },
		);
	}

	const closed = new AbortController();
	let failed = false;
	async function check() {
		try {
			if (!(await deployed())) return;
			await record(
				await observe(
					AbortSignal.any([closed.signal, AbortSignal.timeout(10_000)]),
				),
				true,
			);
			failed = false;
		} catch {
			if (!failed && !closed.signal.aborted)
				report?.(
					"hobo serve control: a check of this deployment did not finish. Alerts keep their last state.",
				);
			failed = true;
		}
	}

	let running = check();
	const timer = setInterval(() => {
		running = running.then(check);
	}, checkMs);
	timer.unref();

	return {
		async observe(signal) {
			const latest = await observe(signal);
			await deployed()
				.then((ready) => (ready ? record(latest, false) : undefined))
				.catch(() => undefined);
			return latest;
		},
		history: async () => (await active()).seen,
		support: { scope, reports: new SupportReports() },
		settled: () => running,
		async close() {
			clearInterval(timer);
			closed.abort();
			await running;
		},
	};
}
