import type { LeaseStore } from "@hobo/ci-core/store";
import { afterEach } from "vitest";
import {
	createHostedControlPlane,
	type RelayFleet,
} from "../../src/hosted-control.js";
import { HostedRelay } from "../../src/hosted-relay.js";
import type { OnboardingGithubPort } from "../../src/onboarding.js";
import { harness, NOW } from "../fixtures.js";

const stores: LeaseStore[] = [];
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
});
export function hostedControl(
	runtimeDiagnostic?: () => {
		sandboxEnabled: boolean;
		allowedDomains: readonly string[];
		deploymentId: string | null;
	},
	fleet?: RelayFleet,
) {
	const h = harness();
	stores.push(h.store);
	h.store.configure(h.configuration, 0, NOW);
	const sync = h.store;
	const store = {
		configuration: async () => sync.configuration(),
		reattestRate: async (
			input: Parameters<typeof sync.reattestRate>[0],
			rev: number,
			at: string,
		) => sync.reattestRate(input, rev, at),
		configure: async (
			config: Parameters<typeof sync.configure>[0],
			rev: number,
			at: string,
		) => sync.configure(config, rev, at),
		configureWithRecord: async (
			config: Parameters<typeof sync.configure>[0],
			rev: number,
			at: string,
			key: string,
			accountId: string,
			json: string,
		) => {
			const saved = sync.configure(config, rev, at);
			sync.putControlRecord(key, accountId, json, at);
			return saved;
		},
		controlRecord: async (key: string) => sync.controlRecord(key),
		putControlRecordMonotonic: async (
			key: string,
			accountId: string,
			json: string,
			at: string,
			terminal: string,
		) => {
			const old = sync.controlRecord(key);
			if (
				old &&
				JSON.parse(old.bodyJson).status === terminal &&
				JSON.parse(json).status !== terminal
			)
				return old;
			sync.putControlRecord(key, accountId, json, at);
			return sync.controlRecord(key);
		},
		all: async () => sync.all(),
		get: async (id: string) => sync.get(id),
		events: async () => sync.events(),
		quarantinedWebhooks: async (
			_accountId: string,
			_revision: number,
		): Promise<
			Array<{
				deliveryId: string;
				event: string;
				installationId: number;
				repositoryId: number;
				receivedAt: string;
				attempts: number;
			}>
		> => [],
		retryQuarantinedWebhook: async (
			_accountId: string,
			_revision: number,
			_deliveryId: string,
		) => false,
		pendingJobs: async () => sync.pendingJobs(),
		observe: async (...args: Parameters<typeof sync.observe>) =>
			sync.observe(...args),
		queue: async (...args: Parameters<typeof sync.queue>) =>
			sync.queue(...args),
		reserve: async (...args: Parameters<typeof sync.reserve>) =>
			sync.reserve(...args),
		transition: async (...args: Parameters<typeof sync.transition>) =>
			sync.transition(...args),
		cancelAndRequeue: async (
			...args: Parameters<typeof sync.cancelAndRequeue>
		) => sync.cancelAndRequeue(...args),
		abortIsolatedAndRequeue: async (
			...args: Parameters<typeof sync.abortIsolatedAndRequeue>
		) => sync.abortIsolatedAndRequeue(...args),
		settle: async (...args: Parameters<typeof sync.settle>) =>
			sync.settle(...args),
	};
	const relay = new HostedRelay({
		config: h.configuration,
		store,
		github: h.api,
		identity: h.relay.options.identity,
		webhookSecret: "test-webhook-secret-at-least-32-chars",
		now: () => NOW,
	});
	const github: OnboardingGithubPort = {
		request: h.api.request.bind(h.api),
		appRequest: async () => {
			throw new Error("unexpected app request");
		},
	};
	let revoked = false;
	const controlOptions: Parameters<typeof createHostedControlPlane>[0] = {
		relay,
		store,
		github,
		authenticate: (auth) =>
			!revoked && auth === "Bearer admin"
				? {
						accountId: "account-a",
						installationIds: [10],
						scopes: [
							"policy:read",
							"policy:write",
							"repositories:write",
							"operations:write",
						],
					}
				: auth === "Bearer observer"
					? {
							accountId: "account-a",
							installationIds: [10],
							scopes: ["observations:write"],
						}
					: auth === "Bearer ops-b"
						? {
								accountId: "account-b",
								installationIds: [11],
								scopes: ["operations:write"],
							}
						: auth === "Bearer neighbor"
							? {
									accountId: "account-b",
									installationIds: [11],
									scopes: ["policy:read", "policy:write", "repositories:write"],
								}
							: auth === "Bearer missing-account"
								? {
										accountId: "missing-account",
										installationIds: [],
										scopes: ["policy:read"],
									}
								: undefined,
		publicOrigin: "https://relay.example",
		assets: { workflow: "fixture", bootstrap: "fixture" },
	};
	if (runtimeDiagnostic) controlOptions.runtimeDiagnostic = runtimeDiagnostic;
	if (fleet) controlOptions.fleet = fleet;
	const handler = createHostedControlPlane(controlOptions);
	async function request<T>(
		path: string,
		method = "GET",
		token = "admin",
		payload?: T,
		version = 1,
	) {
		const init: RequestInit = {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				"if-match": `"${version}"`,
				"content-type": "application/json",
			},
		};
		if (payload !== undefined) init.body = JSON.stringify(payload);
		const req = new Request(`https://relay.example${path}`, init);
		const result = await handler(req);
		if (!result) throw new Error("route missing");
		return result;
	}
	return {
		h,
		store,
		relay,
		request,
		handler,
		github,
		revoke: () => {
			revoked = true;
		},
	};
}

export function requireRoute(response: Response | undefined): Response {
	if (!response) throw new Error("route missing");
	return response;
}

export function orNotFound(response: Response | undefined): Response {
	return response ?? new Response(null, { status: 404 });
}
