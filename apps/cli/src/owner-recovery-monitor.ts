import { SECRET_STORE_BINDING_ENTRY } from "@hobo/secrets-claim-adapters";
import type { ProviderTarget } from "./mcp-provider-host.js";
import type { ClientRequest } from "./mcp-store-choice.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
	ownerFailure,
} from "./owner-device-failure.js";
import type { RecoveryProviders } from "./owner-receipt-fallback.js";
import { qualifyOwnerRelay } from "./owner-relay-mcp.js";
import { ownerRelayTarget } from "./owner-relay-settings.js";
import type { OwnerStoreSessions } from "./owner-store-session.js";

export type RecoveryMonitoring = Readonly<{
	accountId: string;
	installationId: number;
	sessions: Pick<OwnerStoreSessions, "entries" | "relaySetup">;
}>;

export type MonitoringChecks = {
	target: typeof ownerRelayTarget;
	fetch?: typeof fetch;
};

export async function recoveryMonitor(
	providers: RecoveryProviders,
	signal: AbortSignal,
	checkFresh?: () => Promise<void>,
	checks: MonitoringChecks = { target: ownerRelayTarget },
) {
	const registration = providers.monitoring;
	if (!registration) return;
	const { projectDir } = providers;
	const { accountId, installationId, sessions } = registration;
	if (
		!accountId ||
		!Number.isSafeInteger(installationId) ||
		installationId < 1 ||
		!sessions.relaySetup
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
	const target = await checks.target(projectDir);
	checkOwnerSignal(signal);
	const matches = (plan: ProviderTarget, session: symbol) =>
		providers.monitoring === registration &&
		registration.sessions === sessions &&
		registration.installationId === installationId &&
		registration.accountId === accountId &&
		plan.project === target.project &&
		plan.repository === target.repository &&
		sessions.entries(projectDir, "ci").sessionId?.() === session;
	return {
		origin: target.origin,
		matches,
		async verify(
			plan: ProviderTarget,
			session: symbol,
			binding: string,
			revision: string,
			check: () => Promise<void>,
			request: ClientRequest,
			report: Parameters<typeof qualifyOwnerRelay>[2],
		) {
			let failure: OwnerDeviceFailure | undefined;
			const current = () => {
				if (failure) throw failure;
				return matches(plan, session);
			};
			const changed = (): never => {
				throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
			};
			const isolated = async () => {
				checkOwnerSignal(signal);
				if (!current()) changed();
				const valid = await providers.isIsolated(plan, session, signal);
				checkOwnerSignal(signal);
				if (valid !== true || !current()) changed();
				await checkFresh?.();
				checkOwnerSignal(signal);
				if (!current()) changed();
			};
			const assertBinding = async () => {
				try {
					await isolated();
					const value = await sessions
						.entries(projectDir, "ci")
						.read(SECRET_STORE_BINDING_ENTRY);
					if (value !== binding) changed();
					await isolated();
				} catch (error) {
					failure = ownerFailure(
						error instanceof Error ? error : undefined,
						"HOBO_OWNER_SESSION_CHANGED",
					);
					throw failure;
				}
			};
			await qualifyOwnerRelay(
				{
					origin: target.origin,
					revision,
					installationId,
					accountId,
					current,
					signal,
					beforeRecheck: assertBinding,
					async check() {
						await check();
						await assertBinding();
					},
					setup: {
						async read(name) {
							await isolated();
							const reader = sessions.relaySetup?.(projectDir);
							if (!reader) return changed();
							const value = await reader.read(name, signal);
							await isolated();
							return value;
						},
					},
					async fetch(url, init) {
						await assertBinding();
						return (checks.fetch ?? globalThis.fetch)(url, init);
					},
				},
				request,
				report,
			);
		},
	};
}
