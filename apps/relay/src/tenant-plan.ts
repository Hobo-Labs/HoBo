import {
	CI_PLAN_PAUSE_MS,
	CiPlanRejectedError,
	createCiPlanClient,
} from "@hobo/ci-core/plan-endpoint";
import { reportRelayFailure } from "@hobo/ci-gh-actions";
import { createBoundedFetchTransport } from "@hobo/core";
import type { RelayRuntimeConfig } from "../platform/relay-runtime-config.js";
import {
	type RelayQueuedPlanUsage,
	type RelayQueueSend,
	sendPlanUsage,
} from "./relay-queue.js";
import { PlanUsageUndelivered } from "./store-unavailable.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const PLAN_USAGE_RESEND_AFTER_MS = 6 * DAY_MS;

export const PLAN_USAGE_REJECTED_RETRY_MS = 60 * 60 * 1000;

type PlanSettings = Pick<
	RelayRuntimeConfig,
	"HOBO_CI_PLAN_ORIGIN" | "HOBO_CI_PLAN_TOKEN"
>;
type PlanClient = ReturnType<typeof createCiPlanClient>;

let shared: { settings: PlanSettings; client: PlanClient } | undefined;

const samePlanSettings = (one: PlanSettings, other: PlanSettings): boolean =>
	one.HOBO_CI_PLAN_ORIGIN === other.HOBO_CI_PLAN_ORIGIN &&
	one.HOBO_CI_PLAN_TOKEN === other.HOBO_CI_PLAN_TOKEN;

function sharedPlanClient(
	settings: PlanSettings,
	fetchImpl: typeof fetch,
	nowMs: () => number,
): PlanClient | undefined {
	const { HOBO_CI_PLAN_ORIGIN: origin, HOBO_CI_PLAN_TOKEN: token } = settings;
	if (!origin || !token) return undefined;
	if (!shared || !samePlanSettings(shared.settings, settings))
		shared = {
			settings: { HOBO_CI_PLAN_ORIGIN: origin, HOBO_CI_PLAN_TOKEN: token },
			client: createCiPlanClient({
				origin,
				token,
				http: createBoundedFetchTransport({ fetchImpl }),
				nowMs,
			}),
		};
	return shared.client;
}

export type RelayTenantPlan = Readonly<{
	plan: PlanClient | undefined;
	composedFor(settings: PlanSettings): boolean;
	deliver(usage: RelayQueuedPlanUsage): Promise<void>;
}>;

export function createRelayTenantPlan(
	options: Readonly<{
		config: PlanSettings;
		fetch: typeof fetch;
		nowMs: () => number;
		send: RelayQueueSend;
	}>,
): RelayTenantPlan {
	const host = sharedPlanClient(options.config, options.fetch, options.nowMs);
	return {
		plan: host && {
			admission: host.admission,
			settle: (settlement) =>
				sendPlanUsage(options.send, { settlement, resend: 0 }),
		},
		composedFor: (settings) => samePlanSettings(options.config, settings),
		async deliver({ settlement, resend }) {
			try {
				if (!host) throw new Error("no plan host is configured");
				await host.settle(settlement);
			} catch (error) {
				const rejected = error instanceof CiPlanRejectedError;
				reportRelayFailure(
					rejected
						? "hobo_ci_plan_usage_rejected"
						: "hobo_ci_plan_usage_undelivered",
					{
						accountId: settlement.tenantId,
						admissionKey: settlement.admissionKey,
						resend,
					},
					error instanceof Error ? error : undefined,
				);
				throw new PlanUsageUndelivered(
					rejected ? PLAN_USAGE_REJECTED_RETRY_MS : CI_PLAN_PAUSE_MS,
				);
			}
		},
	};
}

export async function keepPlanUsage(
	options: Readonly<{
		usage: RelayQueuedPlanUsage;
		createdAt: Date;
		nowMs: number;
		send: RelayQueueSend;
		deliver: () => Promise<void>;
	}>,
): Promise<void> {
	const { usage, createdAt, nowMs, send, deliver } = options;
	try {
		await deliver();
	} catch (error) {
		if (nowMs - createdAt.getTime() < PLAN_USAGE_RESEND_AFTER_MS) throw error;
		const resend = usage.resend + 1;
		await sendPlanUsage(send, { ...usage, resend }, CI_PLAN_PAUSE_MS / 1000);
		reportRelayFailure(
			"hobo_ci_plan_usage_resent",
			{
				accountId: usage.settlement.tenantId,
				admissionKey: usage.settlement.admissionKey,
				resend,
			},
			error instanceof Error ? error : undefined,
		);
	}
}
