import { widgetWorld } from "./support/widget-world.js";

export const world = widgetWorld;

export const malformed: typeof fetch = async (input) =>
	String(input).endsWith("/api/v1/widgets")
		? new Response("not json")
		: new Response("", { status: 404 });
