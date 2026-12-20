import { widgetPath } from "./support/widget-strings.js";

export const path = widgetPath;

export const listing: typeof fetch = async (input) =>
	String(input).endsWith("/api/v1/widgets")
		? new Response('{"widgets":[]}')
		: new Response("", { status: 404 });
