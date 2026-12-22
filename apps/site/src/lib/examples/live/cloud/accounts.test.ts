import { describe, expect, it } from "vitest";
import type { JsonObject } from "../../../json-inspect.js";
import type { CloudSource } from "./contract.js";
import { deployNetlify } from "./netlify.js";
import { deployVercel } from "./vercel.js";

const input: CloudSource = {
	source: "<!doctype html><title>Hi</title>",
	files: {},
	consent: true,
};

function server(replies: (path: string, body: JsonObject) => JsonObject) {
	const calls: { path: string; authorization: string | null }[] = [];
	const fetcher: typeof fetch = async (url, init) => {
		const path = new URL(String(url)).pathname;
		calls.push({
			path,
			authorization: new Headers(init?.headers).get("authorization"),
		});
		const text = await new Response(init?.body ?? null).text();
		const body = text.startsWith("{") ? JSON.parse(text) : {};
		return Response.json(replies(path, body));
	};
	return { calls, fetcher };
}
const refuse: typeof fetch = async () => new Response("{}", { status: 401 });

describe("deploying to your own account", () => {
	it("publishes to Netlify with the token and no claim deadline", async () => {
		const { calls, fetcher } = server((path, body): JsonObject => {
			if (path.endsWith("/sites")) return { id: "site", name: "camp" };
			if (path.endsWith("/deploys"))
				return { id: "deploy", required: Object.values(body.files ?? {}) };
			return { id: "deploy", site_id: "site", state: "ready" };
		});
		expect(await deployNetlify(input, fetcher, "mine")).toEqual({
			claimUrl: "https://app.netlify.com/projects/camp",
			expirySource: "account",
			deploymentId: "deploy",
			url: "https://camp.netlify.app",
		});
		expect(new Set(calls.map((call) => call.authorization))).toEqual(
			new Set(["Bearer mine"]),
		);
		expect(calls.some(({ path }) => path.includes("drop"))).toBe(false);
	});
	it("publishes to Vercel and waits for the public address", async () => {
		let name = "";
		const { calls, fetcher } = server((path, body) => {
			const ready = path.endsWith("/dpl_1");
			if (!ready) name = String(body.name);
			return {
				id: "dpl_1",
				readyState: ready ? "READY" : "BUILDING",
				alias: ready ? [`${name}.vercel.app`] : [],
				inspectorUrl: "https://vercel.com/me/camp/1",
			};
		});
		expect(await deployVercel(input, "mine", fetcher)).toEqual({
			claimUrl: "https://vercel.com/me/camp/1",
			expirySource: "account",
			deploymentId: "dpl_1",
			url: `https://${name}.vercel.app`,
		});
		expect(calls).toHaveLength(2);
	});
	it("names the provider that refused a token", async () => {
		await expect(deployNetlify(input, refuse, "bad")).rejects.toThrow(
			"Netlify did not accept this access token",
		);
		await expect(deployVercel(input, "bad", refuse)).rejects.toThrow(
			"Vercel did not accept this access token",
		);
	});
});
