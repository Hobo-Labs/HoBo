import { checkRelayMcp } from "@hobo/ci-gh-actions";
import { createBoundedFetchTransport } from "@hobo-labs/core";
import {
	BITWARDEN_RELAY_STARTUP_MS,
	commitCheckingProbe,
	relayOrigin,
	relayReportsReady,
} from "./ci-relay-verify.js";
import { isJsonObject } from "./json.js";
import type { ClientRequest } from "./mcp-store-choice.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
	preserveStoreReceiptFailure,
} from "./owner-device-failure.js";
import { relayReadCredential } from "./owner-relay-settings.js";
import type { RelaySetupStore } from "./owner-relay-store.js";

type Confirmation = {
	setup: Pick<RelaySetupStore, "read">;
	origin: string;
	revision: string;
	accountId: string;
	installationId: number;
	current: () => boolean;
	check: () => Promise<void>;
	beforeRecheck?: () => Promise<void>;
	signal: AbortSignal;
	fetch: typeof fetch;
};

function assertCurrent(input: Confirmation) {
	checkOwnerSignal(input.signal);
	if (!input.current() || relayOrigin(input.origin) !== input.origin)
		throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
}

async function inspect(input: Confirmation) {
	const { origin, revision: commit, signal } = input;
	const transport: typeof fetch = (url, init) => {
		assertCurrent(input);
		return input.fetch(url, {
			...init,
			redirect: "error",
			signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
		});
	};
	const { transport: health } = commitCheckingProbe(
		createBoundedFetchTransport({ fetchImpl: transport }),
		{ origin, commit },
	);
	const probe = (path: "/readyz" | "/healthz", timeoutMs: number) =>
		health({
			method: "GET",
			url: origin + path,
			headers: {},
			timeoutMs,
			maxResponseBytes: 16384,
		});
	const matches = async () => (await probe("/healthz", 5000)).status === 200;
	if (!(await matches())) return "revision-mismatch";
	if (!relayReportsReady(await probe("/readyz", BITWARDEN_RELAY_STARTUP_MS)))
		return "not-ready";
	assertCurrent(input);
	const accountBearer = await relayReadCredential(input);
	if (!accountBearer) return "invalid-credentials";
	if (!(await matches())) return "revision-mismatch";
	assertCurrent(input);
	const status = await checkRelayMcp({
		origin,
		accountBearer,
		signal,
		fetch: transport,
	});
	if (status !== "ready-stateless") return status;
	return (await matches()) ? status : "revision-mismatch";
}

function guidance(status: string) {
	switch (status) {
		case "revision-mismatch":
			return "The production endpoint did not confirm the approved commit. Check the active deployment.";
		case "not-ready":
			return "The production relay is not ready. Check /readyz and the Bitwarden workload grant before rechecking.";
		case "invalid-credentials":
		case "authentication-required":
		case "forbidden":
			return "Check the account and installation in Bitwarden. Monitoring requires a relay token with only policy:read.";
		case "ready-streaming":
			return "Check the Vercel relay configuration. This deployment requires stateless MCP sessions.";
		case "checkout":
			return "Restore the approved checkout and its dependencies on the owner host.";
		case "events-unavailable":
			return "The relay could not read events or resume the cursor. Check event storage and cursor configuration.";
		case "setup":
		case "unconfigured":
			return "Check the production workload grant and Bitwarden connection.";
		default:
			return "Check the production MCP endpoint, status and read tools.";
	}
}

async function inspectCurrent(input: Confirmation) {
	const checked = async () => {
		try {
			await input.check();
			return true;
		} catch (error) {
			if (
				error instanceof OwnerDeviceFailure &&
				error.code !== "HOBO_OWNER_CHECKOUT_CHANGED"
			)
				throw error;
			return false;
		}
	};
	assertCurrent(input);
	if (!(await checked())) return "checkout";
	assertCurrent(input);
	const status = await inspect(input).catch((error: Error) => {
		if (error instanceof OwnerDeviceFailure) throw error;
		preserveStoreReceiptFailure(error);
		return "unavailable";
	});
	assertCurrent(input);
	if (status === "ready-stateless" && !(await checked())) return "checkout";
	return status;
}

export async function qualifyOwnerRelay(
	input: Confirmation,
	request: ClientRequest,
	report: (status: "verifying" | "paused" | "completed", code?: string) => void,
) {
	for (;;) {
		report("verifying");
		const status = await inspectCurrent(input);
		assertCurrent(input);
		if (status === "ready-stateless") {
			report("completed", "HOBO_CI_MCP_READY_STATELESS");
			return;
		}
		await input.beforeRecheck?.();
		assertCurrent(input);
		report("paused", "HOBO_OWNER_MCP_UNVERIFIED");
		const response = await request("elicitation/create", {
			mode: "form",
			message:
				"Production was promoted. " +
				guidance(status) +
				" Rechecking only verifies the running relay. It will not repeat deployment or change the store.",
			recovery: {
				heading: "Verify relay access",
				submit: "Recheck MCP",
				links: [],
			},
			requestedSchema: {
				type: "object",
				properties: {},
				additionalProperties: false,
			},
		});
		assertCurrent(input);
		if (!isJsonObject(response) || response.action !== "accept")
			throw new OwnerDeviceFailure("HOBO_OWNER_MCP_UNVERIFIED");
	}
}
