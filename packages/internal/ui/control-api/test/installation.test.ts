import { once } from "node:events";
import { request } from "node:http";
import { assert, expect, it, type TestContext } from "vitest";
import { openApplicationWorld } from "./support/application-world.js";
import { openInstallationWorld } from "./support/installation-world.js";

const path = "/v1/operations/install";
const code = "c".repeat(43);
const install = { intent: "install" };

async function served(
	{ onTestFinished }: TestContext,
	options: Parameters<typeof openInstallationWorld>[0] = {},
) {
	const world = await openInstallationWorld(options);
	onTestFinished(() => world.close());
	const post = (url: string, body: Record<string, string>, headers = {}) =>
		fetch(new URL(url, world.url), {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify(body),
		});
	return { post, world };
}

async function navigate(url: string, headers: Record<string, string>) {
	const sent = request(url, { headers });
	sent.end();
	const [response] = await once(sent, "response");
	response.resume();
	return response.statusCode;
}

it("installs only for the signed-in owner", async (context) => {
	const { post, world } = await served(context, { code });
	expect((await post(path, install)).status).toBe(403);
	expect(
		(await post(path, install, { "x-hobo-operations-session": "x".repeat(43) }))
			.status,
	).toBe(403);
	expect(world.install.requests).toBe(0);
	const { session } = await (
		await post("/operations/sign-in", { code })
	).json();
	const reply = await post(path, install, {
		"x-hobo-operations-session": session,
	});
	expect(await reply.json()).toMatchObject({
		name: "Assistant",
		state: "running",
	});
	expect(world.install.requests).toBe(1);
});

it("neither installs for a viewer nor tells them about the install", async (context) => {
	const { post, world } = await served(context, { viewer: true });
	expect((await post(path, install)).status).toBe(403);
	expect((await post(path, { intent: "progress" })).status).toBe(403);
	const page = await post(
		"/v1/operations",
		{ intent: "diagnose" },
		{ accept: "text/html" },
	);
	expect(await page.text()).not.toContain("It downloads");
	expect(world.install.requests).toBe(0);
});

it.each([
	[{}],
	[{ intent: "deploy" }],
	[{ intent: "install", project: "/srv/other" }],
])("refuses the command %j", async (body) => {
	const world = await openInstallationWorld();
	try {
		const reply = await fetch(new URL(path, world.url), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(reply.status).toBe(400);
		expect(world.install.requests).toBe(0);
	} finally {
		await world.close();
	}
});

it("reports when a deployment has nothing to install", async ({
	onTestFinished,
}) => {
	const world = await openApplicationWorld();
	onTestFinished(() => world.close());
	const reply = await fetch(new URL(path, world.url), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(install),
	});
	expect(reply.status).toBe(409);
});

it("still shows the application when its install cannot be read", async (context) => {
	const { post, world } = await served(context);
	world.install.state = "running";
	const read = async () => {
		const page = await post(
			"/v1/operations",
			{ intent: "diagnose" },
			{ accept: "text/html" },
		);
		expect(page.status).toBe(200);
		return page.text();
	};
	expect(await read()).toContain("It downloads");
	world.install.next = "";
	const degraded = await read();
	expect(degraded).toContain("Assistant");
	expect(degraded).not.toContain("It downloads");
});

it("opens the empty page from another site and refuses everything else from there", async (context) => {
	const { post, world } = await served(context);
	const link = {
		"sec-fetch-site": "cross-site",
		"sec-fetch-mode": "navigate",
		"sec-fetch-dest": "document",
	};
	expect(await navigate(`${world.url}?app=assistant`, link)).toBe(200);
	expect(
		await navigate(world.url, { ...link, "sec-fetch-dest": "iframe" }),
	).toBe(403);
	expect(await navigate(world.url, { ...link, "sec-fetch-mode": "cors" })).toBe(
		403,
	);
	expect((await post(path, install, link)).status).toBe(403);
	expect(
		(await post("/v1/operations", { intent: "diagnose" }, link)).status,
	).toBe(403);
	assert.equal(world.install.requests, 0);
});
