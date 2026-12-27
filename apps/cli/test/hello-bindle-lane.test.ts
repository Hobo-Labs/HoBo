import type { VercelFetch } from "@hobo/cloud-vercel/deployment-client";
import { describe, expect, it } from "vitest";
import type { CloudflareFetch } from "../src/cloudflare-client.js";
import {
	type LaneClock,
	runCloudflareHelloBindle,
	runVercelHelloBindle,
} from "./support/hello-bindle-lane.js";

const RUN = "run12345";

function fakeClock(): LaneClock {
	let at = 0;
	return {
		now: () => at,
		wait: async (ms) => {
			at += ms;
		},
	};
}

function cloudflare(options: {
	readonly greeting?: string;
	readonly existing?: boolean;
	readonly subdomainStatus?: number;
	readonly keepsDeleted?: boolean;
}) {
	const calls: string[] = [];
	let exists = options.existing === true;
	const fetch: CloudflareFetch = async (url, { method }) => {
		const { hostname, pathname, search } = new URL(url);
		calls.push(`${method} ${pathname}`);
		if (hostname !== "api.cloudflare.com")
			return new Response(options.greeting ?? "", {
				status: search === `?name=${RUN}` && options.greeting ? 200 : 404,
			});
		if (pathname.endsWith(`/scripts/hobo-hello-bindle-${RUN}`)) {
			if (method === "PUT") exists = true;
			if (method === "DELETE" && !options.keepsDeleted) exists = false;
			return Response.json(
				{},
				{ status: exists || method !== "GET" ? 200 : 404 },
			);
		}
		if (method === "POST")
			return Response.json({}, { status: options.subdomainStatus ?? 200 });
		return Response.json({ result: { subdomain: "acct" } });
	};
	return {
		calls,
		exists: () => exists,
		run: () =>
			runCloudflareHelloBindle({
				token: "fixture-token",
				accountId: "acct",
				runId: RUN,
				fetch,
				clock: fakeClock(),
			}),
	};
}

function vercel(
	states: readonly string[],
	options: {
		readonly existing?: boolean;
		readonly createStatus?: number;
		readonly createdMeanwhile?: boolean;
		readonly projectRefused?: boolean;
		readonly refusedDeletes?: number;
	} = {},
) {
	const deployed: string[] = [];
	const writes: string[] = [];
	const remaining = [...states];
	let project = options.existing === true;
	let refusals = options.refusedDeletes ?? 0;
	const fetch: VercelFetch = async (url, { method, body }) => {
		const { pathname } = new URL(url);
		if (method !== "GET") writes.push(`${method} ${pathname}`);
		if (pathname.startsWith("/v9/projects")) {
			if (method === "DELETE" && refusals-- > 0)
				return Response.json({}, { status: 503 });
			if (method === "POST") project = true;
			if (method === "POST" && options.projectRefused)
				return Response.json({}, { status: 503 });
			if (method === "POST" && options.createdMeanwhile)
				return Response.json({ error: { code: "conflict" } }, { status: 409 });
			const status = method === "GET" && !project ? 404 : 200;
			if (method === "DELETE") project = false;
			return Response.json({ id: "prj_1", name: "hello" }, { status });
		}
		if (method === "POST") deployed.push(body ?? "");
		if (method === "POST" && options.createStatus)
			return Response.json({}, { status: options.createStatus });
		const state = method === "POST" ? "QUEUED" : remaining[0];
		if (method === "GET" && remaining.length > 1) remaining.shift();
		if (state === "UNAVAILABLE") return Response.json({}, { status: 503 });
		return Response.json({
			id: "dpl_1",
			url: "one.vercel.app",
			readyState: state,
		});
	};
	return {
		deployed,
		writes,
		exists: () => project,
		run: () =>
			runVercelHelloBindle({
				token: "fixture-token",
				teamId: "team_fixture",
				runId: RUN,
				fetch,
				clock: fakeClock(),
			}),
	};
}

describe("the hello-bindle live lanes, offline", () => {
	it("serves the Worker's greeting and then deletes the Worker", async () => {
		const world = cloudflare({ greeting: `{"message":"hello, ${RUN}"}` });
		await world.run();
		expect(world.calls).toContain("GET /hello");
		expect(world.exists()).toBe(false);
	});

	it.each([
		["the greeting is wrong", { greeting: "{}" }, /did not answer/u],
		["the route cannot be enabled", { subdomainStatus: 500 }, /subdomain/u],
	])("deletes the Worker when %s", async (_, options, message) => {
		const world = cloudflare(options);
		await expect(world.run()).rejects.toThrow(message);
		expect(world.exists()).toBe(false);
	});

	it("touches nothing when a Worker of that name exists", async () => {
		const world = cloudflare({ existing: true });
		await expect(world.run()).rejects.toThrow(/already exists/u);
		expect(world.calls).toHaveLength(1);
		expect(world.exists()).toBe(true);
	});

	it("reports both failures when the teardown fails too", async () => {
		await expect(
			cloudflare({ greeting: "{}", keepsDeleted: true }).run(),
		).rejects.toMatchObject({
			errors: [
				expect.any(Error),
				expect.objectContaining({
					message: expect.stringContaining(`hobo-hello-bindle-${RUN}`),
				}),
			],
		});
	});

	it("waits out a refused poll for a READY preview, then deletes its project", async () => {
		const world = vercel(["BUILDING", "UNAVAILABLE", "READY"]);
		await world.run();
		expect(JSON.parse(world.deployed[0] ?? "{}")).not.toHaveProperty("target");
		expect(world.exists()).toBe(false);
	});

	it.each([
		["the build fails", ["ERROR"], {}, /ended ERROR/u],
		["the build never finishes", ["QUEUED"], {}, /not READY/u],
		["the create is refused", [], { createStatus: 500 }, /500/u],
	])(
		"deletes the Vercel project when %s",
		async (_, states, options, message) => {
			const world = vercel(states, options);
			await expect(world.run()).rejects.toThrow(message);
			expect(world.exists()).toBe(false);
		},
	);

	it("does not delete a project after an ambiguous create failure", async () => {
		const world = vercel([], { projectRefused: true });
		await expect(world.run()).rejects.toThrow(/503/u);
		expect(world.writes).toEqual(["POST /v9/projects"]);
		expect(world.exists()).toBe(true);
		expect(world.deployed).toEqual([]);
	});

	it("deploys and cleans up by the project id returned by creation", async () => {
		const world = vercel(["READY"]);
		await world.run();
		expect(JSON.parse(world.deployed[0] ?? "{}")).toMatchObject({
			project: "prj_1",
		});
		expect(world.writes.filter((write) => write.startsWith("DELETE"))).toEqual([
			"DELETE /v9/projects/prj_1",
		]);
	});

	it("leaves a project that someone else created meanwhile", async () => {
		const world = vercel(["READY"], { createdMeanwhile: true });
		await expect(world.run()).rejects.toThrow(/already exists/u);
		expect(world.exists()).toBe(true);
		expect(world.deployed).toEqual([]);
	});

	it("retries a refused delete", async () => {
		const world = vercel(["READY"], { refusedDeletes: 2 });
		await world.run();
		expect(world.exists()).toBe(false);
	});

	it("touches nothing when a Vercel project of that name exists", async () => {
		const world = vercel([], { existing: true });
		await expect(world.run()).rejects.toThrow(/already exists/u);
		expect(world.writes).toEqual([]);
	});
});
