import { expect, it, type TestContext } from "vitest";
import { openApplicationWorld } from "./support/application-world.js";

type Body = Record<string, string | boolean>;
const header = "x-hobo-operations-session";
const code = "c".repeat(43);

async function guarded({ onTestFinished }: TestContext) {
	const world = await openApplicationWorld({ code });
	onTestFinished(() => world.close());
	const { origin } = new URL(world.url);
	const post = (path: string, body: Body, headers = {}) =>
		fetch(new URL(path, origin), {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify(body),
		});
	const signIn = (body: Body = { code }, headers = {}) =>
		post("/operations/sign-in", body, headers);
	return { world, origin, post, signIn };
}

it("exchanges a code once for a session that no cookie carries", async (context) => {
	const { origin, post, signIn } = await guarded(context);
	expect((await post("/v1/operations", { intent: "status" })).status).toBe(403);
	const reply = await signIn();
	expect(reply.status).toBe(200);
	expect(reply.headers.getSetCookie()).toEqual([]);
	const session = (await reply.json()).session;
	const status = (headers: Record<string, string>) =>
		post("/v1/operations", { intent: "status" }, headers);
	expect((await status({ [header]: session })).status).toBe(200);
	expect((await status({ [header]: `${session}x` })).status).toBe(403);
	expect(
		(await status({ cookie: `${header}=${session}`, origin })).status,
	).toBe(403);
	expect((await signIn()).status).toBe(403);
});

it("keeps the code usable after a wrong, malformed or cross-site attempt", async (context) => {
	const { signIn } = await guarded(context);
	expect((await signIn({ code: "d".repeat(43) })).status).toBe(403);
	expect((await signIn({ code: "short" })).status).toBe(403);
	expect((await signIn({ code, extra: true })).status).toBe(403);
	expect(
		(await signIn({ code }, { origin: "https://elsewhere.example" })).status,
	).toBe(403);
	expect(
		(await signIn({ code }, { "sec-fetch-site": "cross-site" })).status,
	).toBe(403);
	expect((await signIn()).status).toBe(200);
});

it("records a confirmation only for the signed-in owner and current revision", async (context) => {
	const { post, signIn, world } = await guarded(context);
	const path = "/v1/operations/confirm";
	const body = { intent: "confirm", revision: "r1" };
	expect((await post(path, body)).status).toBe(403);
	const headers = { [header]: (await (await signIn()).json()).session };
	expect((await post(path, { intent: "confirm" }, headers)).status).toBe(400);
	expect((await post(path, { ...body, revision: "r2" }, headers)).status).toBe(
		409,
	);
	expect(world.state.confirmed).toBeUndefined();
	expect((await post(path, body, headers)).status).toBe(200);
	expect(world.state.confirmed).toBe("r1");
});

it("lets only the resource owner confirm", async ({ onTestFinished }) => {
	const world = await openApplicationWorld({ viewer: true });
	onTestFinished(() => world.close());
	const reply = await fetch(new URL("/v1/operations/confirm", world.url), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ intent: "confirm", revision: "r1" }),
	});
	expect(reply.status).toBe(403);
	expect(world.state.confirmed).toBeUndefined();
});

it("has no sign-in route when the mount does not offer one", async ({
	onTestFinished,
}) => {
	const world = await openApplicationWorld();
	onTestFinished(() => world.close());
	const reply = await fetch(new URL("/operations/sign-in", world.url));
	expect(reply.status).toBe(404);
});
