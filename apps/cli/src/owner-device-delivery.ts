import { isJsonObject, isJsonString } from "./json.js";
import type { composeHoboMcp } from "./mcp-serve.js";
import type { ClientRequest } from "./mcp-store-choice.js";

type Server = ReturnType<typeof composeHoboMcp>["server"];
type Reply = Awaited<ReturnType<Server["callTool"]>>;
type Target = "preview" | "production";
export type Status =
	| "connected"
	| "running"
	| "refused"
	| "failed"
	| "completed"
	| "paused";
type Report = (status: Status, code?: string) => void;
const beforeDispatch = new Map([
	[
		"HOBO_CI_DEPLOY_YARD_UNREADABLE",
		"Check the Yard module and its dependencies.",
	],
	[
		"HOBO_CI_SECRET_STORE_NOT_CONNECTED",
		"Your store is connected. The relay has no runtime configuration binding. Signing in again will not create it.",
	],
	[
		"HOBO_CI_SECRET_STORE_BINDING_INVALID",
		"Correct the relay configuration binding in the owner store.",
	],
	[
		"HOBO_CI_DEPLOY_AUTH_REQUIRED",
		"Check access to the Vercel deployment credential in the owner store.",
	],
	[
		"HOBO_CI_DEPLOY_VERIFY_ORIGIN_UNSET",
		"Configure the production verification origin.",
	],
]);

export async function preflightRelay(cwd: string, revision: string) {
	await import("./typescript-loader.js");
	const { runCiRelayDeploy } = await import("./ci-relay-deploy.js");
	for (const target of ["preview", "production"]) {
		const result = await runCiRelayDeploy({
			cwd,
			env: {},
			values: {
				target,
				ref: "main",
				sha: revision,
				build: "prebuilt",
				provision: true,
				wait: true,
				"dry-run": true,
			},
			emitProgress: () => {},
		});
		if (result.status !== "dry-run" || result.code !== "HOBO_CI_DEPLOY_PLANNED")
			throw Error("Relay deployment preflight failed.");
	}
}

function deliveryOf(reply: Reply) {
	const output = reply.output;
	return isJsonObject(output) && isJsonObject(output.data)
		? output.data.delivery
		: undefined;
}

export async function deliverPaired(
	request: ClientRequest,
	signal: AbortSignal,
	report: Report,
	check: () => Promise<void>,
	connected: () => boolean,
	send: (target: Target) => Promise<Reply>,
) {
	const outcomes: { ok: boolean; code: string }[] = [];
	let preview: string | undefined;
	for (const target of ["preview", "production"] as const) {
		for (;;) {
			signal.throwIfAborted();
			if (!connected()) throw Error("Owner session closed.");
			let code = "HOBO_LOCAL_CHECK_FAILED";
			let correction: string | undefined =
				"Restore the approved checkout and its dependencies.";
			try {
				await check();
				signal.throwIfAborted();
				if (!connected()) throw Error("Owner session closed.");
				report("running");
				signal.throwIfAborted();
				correction = undefined;
				code = "HOBO_DEPLOYMENT_UNCONFIRMED";
				const reply = await send(target);
				const delivery = deliveryOf(reply);
				const freight =
					isJsonObject(delivery) &&
					delivery.node === target &&
					delivery.state === "PROMOTED"
						? delivery.freightId
						: undefined;
				if (
					reply.ok &&
					reply.code === "HOBO_CI_DEPLOYED" &&
					isJsonString(freight) &&
					freight.trim() &&
					(target === "preview" || freight === preview)
				) {
					preview = freight;
					outcomes.push({ ok: true, code: reply.code });
					report("completed", reply.code);
					break;
				}
				if (!reply.ok && /^HOBO_[A-Z_]{1,80}$/.test(reply.code)) {
					code = reply.code;
					if (delivery === undefined) correction = beforeDispatch.get(code);
				}
			} catch {
				signal.throwIfAborted();
			}
			signal.throwIfAborted();
			if (!connected()) throw Error("Owner session closed.");
			report("paused", code);
			const retry = correction !== undefined;
			const reply = await request("elicitation/create", {
				mode: "form",
				paused: true,
				retry,
				target,
				code,
				message: retry
					? `${correction} No ${target} deployment was dispatched. Retry only after correcting the issue.`
					: `The ${target} result is unconfirmed. Check the delivery journal and Vercel before starting another deployment. HoBo will not replay this request.`,
				requestedSchema: { type: "object", properties: {} },
			});
			signal.throwIfAborted();
			if (!retry || !isJsonObject(reply) || reply.action !== "accept") {
				report("failed", code);
				throw Error("Owner operation failed.");
			}
		}
		signal.throwIfAborted();
	}
	return outcomes;
}
