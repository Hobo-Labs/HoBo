import { isJsonObject, isJsonString } from "./json.js";
import type { composeHoboMcp } from "./mcp-serve.js";
import type { ClientRequest } from "./mcp-store-choice.js";
import {
	type DeliveryPause,
	deliveryPause,
	recoveryPrompt,
	type DeliveryTarget as Target,
} from "./owner-delivery-recovery.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
} from "./owner-device-failure.js";

type Server = ReturnType<typeof composeHoboMcp>["server"];
type Reply = Awaited<ReturnType<Server["callTool"]>>;
export type Status =
	| "connected"
	| "running"
	| "refused"
	| "failed"
	| "completed"
	| "paused";
type Report = (status: Status, code?: string) => void;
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
			throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
	}
}

type Attempt =
	| { target: "preview" }
	| { target: "production"; preview: string };

type Step =
	| { phase: "checking" | "dispatching"; attempt: Attempt }
	| { phase: "paused"; attempt: Attempt; pause: DeliveryPause }
	| { phase: "complete" };

function afterDispatch(attempt: Attempt, reply: Reply): Step {
	const data = isJsonObject(reply.output) ? reply.output.data : undefined;
	const delivery = isJsonObject(data) ? data.delivery : undefined;
	if (
		reply.ok === true &&
		reply.code === "HOBO_CI_DEPLOYED" &&
		isJsonObject(delivery) &&
		delivery.node === attempt.target &&
		delivery.state === "PROMOTED" &&
		isJsonString(delivery.freightId) &&
		delivery.freightId.trim()
	) {
		if (attempt.target === "preview")
			return {
				phase: "checking",
				attempt: { target: "production", preview: delivery.freightId },
			};
		if (attempt.preview === delivery.freightId) return { phase: "complete" };
	}
	return {
		phase: "paused",
		attempt,
		pause: deliveryPause(
			reply.ok === false ? reply.code : "HOBO_DEPLOYMENT_UNCONFIRMED",
			data,
		),
	};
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
	const assertActive = () => {
		checkOwnerSignal(signal);
		if (!connected()) throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CLOSED");
	};
	let step: Step = { phase: "checking", attempt: { target: "preview" } };
	while (step.phase !== "complete") {
		assertActive();
		const attempt: Attempt = step.attempt;
		switch (step.phase) {
			case "checking": {
				try {
					await check();
					step = { phase: "dispatching", attempt };
				} catch (error) {
					if (
						error instanceof OwnerDeviceFailure &&
						(error.code === "HOBO_OWNER_CANCELLED" ||
							error.code === "HOBO_OWNER_SESSION_CLOSED" ||
							error.code === "HOBO_OWNER_SESSION_CHANGED")
					)
						throw error;
					step = {
						phase: "paused",
						attempt,
						pause: {
							kind: "repair",
							code: "HOBO_LOCAL_CHECK_FAILED",
							repair: "checkout",
							instruction:
								"Restore the approved checkout and its dependencies.",
						},
					};
				}
				break;
			}
			case "dispatching": {
				report("running");
				assertActive();
				try {
					step = afterDispatch(attempt, await send(attempt.target));
				} catch {
					step = {
						phase: "paused",
						attempt,
						pause: deliveryPause("HOBO_DEPLOYMENT_UNCONFIRMED"),
					};
				}
				assertActive();
				if (step.phase !== "paused") {
					outcomes.push({ ok: true, code: "HOBO_CI_DEPLOYED" });
					report("completed", "HOBO_CI_DEPLOYED");
				}
				break;
			}
			case "paused": {
				const { pause } = step;
				report("paused", pause.code);
				assertActive();
				const response = await request(
					"elicitation/create",
					recoveryPrompt(attempt.target, pause),
				);
				assertActive();
				if (
					pause.kind === "reconcile" ||
					!isJsonObject(response) ||
					response.action !== "accept"
				) {
					report("failed", pause.code);
					throw new OwnerDeviceFailure(
						pause.kind === "repair"
							? "HOBO_OWNER_DELIVERY_STOPPED"
							: "HOBO_OWNER_DELIVERY_UNCERTAIN",
					);
				}
				step = { phase: "checking", attempt };
				break;
			}
			default:
				return step satisfies never;
		}
	}
	checkOwnerSignal(signal);
	return outcomes;
}
