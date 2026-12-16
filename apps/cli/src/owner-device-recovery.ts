import { isJsonObject, type JsonObject } from "./json.js";
import type { ClientRequest } from "./mcp-store-choice.js";

function guidance(detail: JsonObject | undefined) {
	if (detail?.status === "invalid")
		return "Check the store settings. If you use Bitwarden cloud, choose your region and leave self-hosting off.";
	if (detail?.status !== "sign-in-needed") return;
	switch (detail.code) {
		case "HOBO_CI_BITWARDEN_API_KEY_REJECTED":
			return "Bitwarden rejected the sign-in. Check your region and account details.";
		case "HOBO_CI_BITWARDEN_NEEDS_API_KEY":
		case "HOBO_CI_SETTING_INVALID":
			return "Check your store settings and enter the sign-in details again.";
		case "HOBO_CI_BITWARDEN_ORGANIZATION":
			if (
				detail.reason ===
				"You belong to more than one organization: choose one."
			)
				return "Select one of your Bitwarden organizations when prompted.";
			if (
				detail.reason ===
				"You belong to no confirmed organization: the secrets go into one."
			)
				return "Bitwarden returned no eligible organization. Confirm your membership in the Bitwarden web vault before retrying.";
			return "Check that your Bitwarden account belongs to an enabled organization and your membership is confirmed.";
	}
}

export async function recoverStore<
	T extends { readonly structuredContent?: JsonObject },
>(
	request: ClientRequest,
	signal: AbortSignal,
	choose: (prompt: ClientRequest) => Promise<T | undefined>,
) {
	for (;;) {
		signal.throwIfAborted();
		let back = false,
			step = 0,
			approvalStarted = false;
		const prompt: ClientRequest = async (method, params) => {
			if (back || signal.aborted) return;
			const schema = params.requestedSchema;
			const fields = isJsonObject(schema) ? schema.properties : undefined;
			if (!isJsonObject(fields) || fields.done || fields.link)
				approvalStarted = true;
			const canGoBack = ++step > 1 && !approvalStarted;
			const reply = await request(
				method,
				canGoBack ? { ...params, canGoBack: true } : params,
			);
			if (canGoBack && isJsonObject(reply) && reply.action === "decline")
				back = true;
			return reply;
		};
		const result = await choose(prompt);
		signal.throwIfAborted();
		const detail = result?.structuredContent;
		if (approvalStarted || detail?.status === "established") return result;
		if (back) continue;
		const message = guidance(detail);
		if (!message) return result;
		const answer = await request("elicitation/create", {
			mode: "form",
			retry: true,
			message: `${message} No deployment started. Try again to choose the store without pairing again.`,
			requestedSchema: { type: "object", properties: {} },
		});
		signal.throwIfAborted();
		if (!isJsonObject(answer) || answer.action !== "accept") return result;
	}
}
