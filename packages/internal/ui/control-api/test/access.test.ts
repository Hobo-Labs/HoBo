import { expect, it, type TestContext } from "vitest";
import { offersAccess } from "../src/access.js";
import { openAccessWorld } from "./support/access-world.js";
import { openApplicationWorld } from "./support/application-world.js";

const code = "c".repeat(43);
const offer = { intent: "offer" };

async function served(
	{ onTestFinished }: TestContext,
	options: Parameters<typeof openAccessWorld>[0] = {},
) {
	const world = await openAccessWorld(options);
	onTestFinished(() => world.close());
	const post = async (
		body: Record<string, string>,
		headers = {},
		path = "/v1/operations/access",
	) => {
		const reply = await fetch(new URL(path, world.url), {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify(body),
		});
		return { reply, text: await reply.text() };
	};
	const offered = async (headers = {}) => {
		const { handoffId } = JSON.parse((await post(offer, headers)).text);
		return { intent: "redeem", handoffId };
	};
	return { offered, post, world };
}

it("shows the value once, in an uncached body, to the signed-in owner only", async (context) => {
	const { offered, post, world } = await served(context, { code });
	const { value } = world.handoff;
	const signedIn = await post({ code }, {}, "/operations/sign-in");
	const owner = {
		"x-hobo-operations-session": JSON.parse(signedIn.text).session,
	};
	const redeem = await offered(owner);
	for (const headers of [
		{},
		{ "x-hobo-operations-session": "x".repeat(43) },
		{ ...owner, origin: "https://assistant.example.org" },
		{ ...owner, "sec-fetch-site": "cross-site" },
	])
		for (const body of [offer, redeem]) {
			const refused = await post(body, headers);
			expect(refused.reply.status).toBe(403);
			expect(refused.text).not.toContain(value);
		}
	expect(world.handoff).toMatchObject({ offered: 1, revealed: 0 });

	const shown = await post(redeem, owner);
	expect(shown.reply.headers.get("cache-control")).toContain("no-store");
	expect(JSON.parse(shown.text)).toEqual({
		status: "revealed",
		origin: "https://assistant.example.org",
		value,
	});
	const replayed = await post(redeem, owner);
	expect(replayed.reply.status).toBe(409);
	expect(JSON.parse(replayed.text)).toEqual({
		status: "refused",
		reason: "handoff_spent",
	});
	expect(world.handoff.revealed).toBe(1);
});

it("neither offers, shows nor mentions the value to a second user", async (context) => {
	const { offered, post, world } = await served(context);
	const redeem = await offered();
	world.state.user = "second";
	expect((await post(offer)).reply.status).toBe(403);
	expect((await post(redeem)).reply.status).toBe(403);
	const page = await post(
		{ intent: "diagnose" },
		{ accept: "text/html" },
		"/v1/operations",
	);
	expect(page.text).not.toContain("&quot;access&quot;:true");
	expect(world.handoff).toMatchObject({ offered: 1, revealed: 0 });
});

it("keeps the value from an owner whose access ends while it is read", async (context) => {
	const { offered, post, world } = await served(context);
	const redeem = await offered();
	world.handoff.onRedeem = () => {
		world.state.user = "second";
	};
	const { reply, text } = await post(redeem);
	expect(reply.status).toBe(403);
	expect(text).not.toContain(world.handoff.value);
});

it("stops waiting for a host that does not say whether it has a value", async () => {
	const never = new Promise<never>(() => {});
	const access = {
		available: () => never,
		offer: () => never,
		redeem: () => never,
	};
	expect(await offersAccess(access, 1)).toBe(false);
});

it.each([
	{},
	{ intent: "offer", origin: "https://elsewhere.example" },
	{ intent: "redeem" },
	{ intent: "redeem", handoffId: "a", extra: "b" },
])("refuses the command %j", async (body: Record<string, string>) => {
	const world = await openAccessWorld();
	try {
		const reply = await fetch(new URL("/v1/operations/access", world.url), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(reply.status).toBe(400);
	} finally {
		await world.close();
	}
});

it("never offers a value for an origin that is not secure", async (context) => {
	const { post } = await served(context, {
		origin: "http://assistant.example.org",
	});
	const { reply, text } = await post(offer);
	expect(reply.status).toBe(503);
	expect(text).not.toContain("assistant.example.org");
});

it("reports a deployment without a sign-in value", async ({
	onTestFinished,
}) => {
	const world = await openApplicationWorld();
	onTestFinished(() => world.close());
	const reply = await fetch(new URL("/v1/operations/access", world.url), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(offer),
	});
	expect(reply.status).toBe(409);
});
