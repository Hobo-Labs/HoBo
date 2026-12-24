import { clone, toJsonString } from "@bufbuild/protobuf";
import { type RunnerRouteEvent, RunnerRouteEventSchema } from "@hobo/ci-core";
import {
	defineRunnerRouteEvent,
	type ParsedRelayRecord,
	parseRunnerRouteEvent,
	type RouteDecisionQuery,
	type RouteJournal,
} from "@hobo/ci-core/runner-order";
import {
	createEphemeralRing,
	type EphemeralRing,
	type EphemeralStatePort,
} from "@hobo/core";
import {
	RELAY_ROUTE_CAPACITY,
	RELAY_TTL,
	type RelayCacheKeys,
	relayCacheKeys,
} from "./records.js";

export type CacheRouteJournalOptions = Readonly<{
	state: EphemeralStatePort;
	environment: string;
	nowMs?: (() => number) | undefined;
	onUnreadable?: (() => void) | undefined;
}>;

type Kept = ParsedRelayRecord<RunnerRouteEvent>;

export class CacheRouteJournal implements RouteJournal {
	private readonly keys: RelayCacheKeys;
	private readonly nowMs: () => number;

	constructor(private readonly options: CacheRouteJournalOptions) {
		this.keys = relayCacheKeys(options.environment);
		this.nowMs = options.nowMs ?? Date.now;
	}

	private ring(accountId: string): EphemeralRing {
		return createEphemeralRing(this.options.state, {
			name: this.keys.routeRing(accountId),
			capacity: RELAY_ROUTE_CAPACITY,
			ttlMs: RELAY_TTL.routes,
		});
	}

	async record(event: RunnerRouteEvent): Promise<void> {
		const parsed = defineRunnerRouteEvent(clone(RunnerRouteEventSchema, event));
		await this.ring(parsed.accountId).append(
			toJsonString(RunnerRouteEventSchema, parsed),
		);
	}

	private parse(body: string): Kept | undefined {
		try {
			return parseRunnerRouteEvent(body);
		} catch {
			this.options.onUnreadable?.();
			return undefined;
		}
	}

	async decisions(query: RouteDecisionQuery): Promise<readonly Kept[]> {
		if (query.limit <= 0) return [];
		const sinceMs = Math.max(query.sinceMs, this.nowMs() - RELAY_TTL.routes);
		const repository = query.repository?.toLowerCase();
		const { entries } = await this.ring(query.accountId).read(0);
		const first = new Set<string>();
		const kept: Kept[] = [];
		for (const { value } of entries) {
			const event = this.parse(value);
			if (!event || event.accountId !== query.accountId) continue;
			const key = `${event.type} ${event.jobId}`;
			if (event.jobId !== "" && first.has(key)) continue;
			first.add(key);
			if (
				event.atMs >= sinceMs &&
				(repository === undefined ||
					event.request?.repository.toLowerCase() === repository)
			)
				kept.push(event);
		}
		return kept
			.reverse()
			.sort((left, right) => right.atMs - left.atMs)
			.slice(0, Math.floor(query.limit));
	}
}
