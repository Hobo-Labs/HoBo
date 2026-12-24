import {
	actionsClient,
	RECOVERY_LOOKBACK_SECONDS,
	sweepStrandedRuns,
	sweptLabels,
} from "@hobo/ci-core/stranded-sweep";
import { z } from "zod";
import {
	encodeRelayQueueMessage,
	RELAY_QUEUE_TOPICS,
	type RelayQueueSend,
} from "./relay-queue.js";

export const STRANDED_SWEEP_WINDOW_SECONDS = 4 * 60;
export const STRANDED_SWEEP_WINDOWS_AHEAD = 8;
export const STRANDED_SWEEP_BUDGET_SECONDS = 4 * 60;
export const STRANDED_SWEEP_FULL_LOOK_WINDOWS = 15;
const RECENT_LOOK_SECONDS = 30 * 60;
const REQUEST_CUTOFF_SECONDS = STRANDED_SWEEP_BUDGET_SECONDS + 30;
const REQUEST_TIMEOUT_MS = 20_000;
const SWEEP_RETENTION_SECONDS = 10 * 60;
const ROUTING_POLICY_PATH = "/contents/.hobo/ci.json";
const GITHUB_ACTIONS_LOGIN = "github-actions[bot]";

const PolicyFile = z.object({ content: z.string() });
const Installation = z.object({
	app_slug: z.string().regex(/^[A-Za-z0-9-]{1,100}$/u),
	permissions: z.record(z.string(), z.string()),
});

export type SweptRepository = Readonly<{
	repository: string;
	repositoryId: number;
	installationId: number;
}>;

export type StrandedSweepLogLine =
	| Readonly<{
			event: "hobo_ci_stranded_sweep";
			repositoryId: number;
			unfinished: number;
			stranded: number;
			rerouted: number;
			failed: number;
			warnings: number;
			outcomes: Readonly<Record<string, number>>;
	  }>
	| Readonly<{
			event: "hobo_ci_stranded_sweep_not_permitted";
			repositoryId: number;
			missing: readonly string[];
	  }>
	| Readonly<{
			event: "hobo_ci_stranded_sweep_deferred";
			repositories: number;
	  }>;

export const REQUIRED_ACCESS: readonly (readonly [
	string,
	readonly string[],
])[] = [
	["actions", ["write"]],
	["checks", ["read", "write"]],
	["contents", ["read", "write"]],
];

export async function scheduleStrandedSweeps(
	send: RelayQueueSend,
	nowMs: number,
): Promise<void> {
	const windowMs = STRANDED_SWEEP_WINDOW_SECONDS * 1000;
	const current = Math.floor(nowMs / windowMs);
	const payload = encodeRelayQueueMessage({ kind: "stranded-sweep" });
	await Promise.all(
		Array.from({ length: STRANDED_SWEEP_WINDOWS_AHEAD + 1 }, (_, ahead) => {
			const window = current + ahead;
			const delaySeconds = Math.max(
				0,
				Math.ceil((window * windowMs - nowMs) / 1000),
			);
			return send(RELAY_QUEUE_TOPICS.repair, payload, {
				idempotencyKey: `stranded-sweep:${window}`,
				delaySeconds,
				retentionSeconds: delaySeconds + SWEEP_RETENTION_SECONDS,
			});
		}),
	);
}

export function createStrandedSweep(options: {
	repositories: () => Promise<readonly SweptRepository[]>;
	installationToken: (installationId: number) => Promise<string>;
	appRequest: (path: string) => Promise<Response>;
	fetch: typeof fetch;
	now: () => number;
	sleep: (seconds: number) => Promise<void>;
	log: (line: StrandedSweepLogLine) => void;
	failed: (repositoryId: number, error: Error | undefined) => void;
}): () => Promise<void> {
	const installation = async (id: number) => {
		const response = await options.appRequest(`/app/installations/${id}`);
		if (!response.ok)
			throw new Error(`the App installation answered ${response.status}`);
		return Installation.parse(await response.json());
	};

	const sweep = async (
		{ repository, repositoryId, installationId }: SweptRepository,
		startedMs: number,
		lookbackSeconds: number,
	): Promise<void> => {
		const { app_slug, permissions } = await installation(installationId);
		const missing = REQUIRED_ACCESS.filter(
			([name, levels]) => !levels.includes(permissions[name] ?? ""),
		).map(([name]) => name);
		if (missing.length > 0) {
			options.log({
				event: "hobo_ci_stranded_sweep_not_permitted",
				repositoryId,
				missing,
			});
			return;
		}
		const remaining = () =>
			Math.max(0, startedMs + REQUEST_CUTOFF_SECONDS * 1000 - options.now());
		const sleep = async (seconds: number) => {
			const boundedSeconds = Math.min(seconds, remaining() / 1000);
			if (boundedSeconds > 0) await options.sleep(boundedSeconds);
		};
		const client = actionsClient({
			fetch: async (input, init) => {
				const remainingMs = Math.ceil(remaining());
				if (remainingMs === 0) throw new Error("the sweep ran out of time");
				return options.fetch(input, {
					...init,
					signal: AbortSignal.timeout(
						Math.min(REQUEST_TIMEOUT_MS, remainingMs),
					),
				});
			},
			sleep,
			apiUrl: "https://api.github.com",
			repository,
			token: await options.installationToken(installationId),
		});
		const policy = PolicyFile.safeParse(
			await client.get(ROUTING_POLICY_PATH).catch((error: Error) => {
				if (error.message.endsWith(" answered 404")) return null;
				throw error;
			}),
		);
		if (!policy.success) return;
		const labels = sweptLabels(
			Buffer.from(policy.data.content, "base64").toString("utf8"),
		);
		if (labels.size === 0) return;
		const outcomes = new Map<string, number>();
		let warnings = 0;
		const result = await sweepStrandedRuns({
			client,
			labels,
			interruptedSinceMs: options.now() - lookbackSeconds * 1000,
			carried: [],
			cancelledBy: new Set([GITHUB_ACTIONS_LOGIN, `${app_slug}[bot]`]),
			dryRun: false,
			now: options.now,
			sleep,
			report: ({ why, action }) => {
				const outcome = `${why}:${action.startsWith("errored-") ? "errored" : action}`;
				outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
			},
			log: (line) => {
				if (line.startsWith("::warning")) warnings += 1;
			},
			deadlineMs: startedMs + STRANDED_SWEEP_BUDGET_SECONDS * 1000,
		});
		options.log({
			event: "hobo_ci_stranded_sweep",
			repositoryId,
			unfinished: result.unfinished,
			stranded: result.stranded,
			rerouted: result.rerouted,
			failed: result.failed,
			warnings,
			outcomes: Object.fromEntries(outcomes),
		});
	};

	return async () => {
		const startedMs = options.now();
		const connected = await options.repositories();
		const window = Math.floor(
			startedMs / (STRANDED_SWEEP_WINDOW_SECONDS * 1000),
		);
		const first = window % Math.max(1, connected.length);
		const planned = connected.map((connection, index) => ({
			connection,
			lookbackSeconds:
				(window - index) % STRANDED_SWEEP_FULL_LOOK_WINDOWS === 0
					? RECOVERY_LOOKBACK_SECONDS
					: RECENT_LOOK_SECONDS,
		}));
		const ordered = [...planned.slice(first), ...planned.slice(0, first)];
		for (const [index, { connection, lookbackSeconds }] of ordered.entries()) {
			if (options.now() >= startedMs + STRANDED_SWEEP_BUDGET_SECONDS * 1000) {
				options.log({
					event: "hobo_ci_stranded_sweep_deferred",
					repositories: ordered.length - index,
				});
				return;
			}
			try {
				await sweep(connection, startedMs, lookbackSeconds);
			} catch (error) {
				options.failed(
					connection.repositoryId,
					error instanceof Error ? error : undefined,
				);
			}
		}
	};
}
