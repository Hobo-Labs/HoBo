import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonObject,
} from "../../src/json.js";
import { ownerTarget } from "./owner-app.js";
import { relaySettings } from "./owner-relay-settings.js";

export const readyRelay: typeof fetch = async (url, init) => {
	const authorization = new Headers(init?.headers).get("authorization");
	const origin = ownerTarget.origin;
	if (String(url) === `${origin}/healthz` && !authorization)
		return Response.json({ commit: "a".repeat(40) });
	if (String(url) === `${origin}/readyz` && !authorization)
		return Response.json({ ready: true });
	if (
		String(url) !== `${origin}/mcp` ||
		init?.redirect !== "error" ||
		authorization !== `Bearer ${relaySettings(origin).HOBO_CI_ACCOUNT_TOKEN}`
	)
		return new Response(null, { status: 403 });
	if (!isJsonString(init.body)) return new Response(null, { status: 405 });
	const { id, method, params } = parseJsonObject(init.body);
	const reply = (result: JsonObject) =>
		Response.json({ jsonrpc: "2.0", id, result });
	const data = (structuredContent: JsonObject) =>
		reply({ content: [], structuredContent });
	if (method === "initialize")
		return reply({
			protocolVersion: "2025-03-26",
			capabilities: { tools: {} },
			serverInfo: { name: "hobo-ci-relay", version: "1" },
		});
	if (method === "notifications/initialized")
		return new Response(null, { status: 202 });
	if (method === "tools/list")
		return reply({
			tools: ["get_relay_status", "list_events"].map((name) => ({
				name,
				inputSchema: { type: "object" },
				annotations: { readOnlyHint: true },
			})),
		});
	if (method === "tools/call" && isJsonObject(params)) {
		if (params.name === "get_relay_status")
			return data({
				ready: true,
				engines: [{ id: "gh-actions", ready: true }],
				subscriptions: false,
			});
		if (
			params.name === "list_events" &&
			isJsonObject(params.arguments) &&
			params.arguments.limit === 1 &&
			(params.arguments.cursor === undefined ||
				params.arguments.cursor === "next")
		)
			return data({ events: [], cursor: "next" });
	}
	return new Response(null, { status: 403 });
};
