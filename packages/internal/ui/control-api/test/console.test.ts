import { once } from "node:events";
import { request } from "node:http";
import { connect } from "node:net";
import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import {
	type ConsolePage,
	ConsoleRefusal,
	createControlApiServer,
	markup,
} from "../src/index.js";
import { openConsoleWorld } from "./support/console-world.js";

const notes: string[] = [];
const pages: ConsolePage[] = [
	{
		path: "/console/notes",
		navigation: "Notes",
		get: async ({ session, form }) => ({
			title: "Notes",
			body: markup`<p>${session.tenant} / ${session.principal}</p><ul>${notes.map((note) => markup`<li>${note}</li>`)}</ul>${form("/console/notes", markup`<label>Note<input name="note" required></label><button>Add</button>`)}`,
		}),
		async post({ session }, fields) {
			const note = fields.get("note") ?? "";
			if (note === "taken")
				throw new ConsoleRefusal(
					409,
					"That note is already here.",
					"/console/notes",
				);
			notes.push(`${session.tenant}: ${note}`);
			return { redirect: "/console/notes" };
		},
	},
	{
		path: "/console/notes/:note",
		async get({ param }) {
			if (param("note") === "broken") throw new Error("CANARY.internal");
			return { title: param("note"), body: markup`<p>One note</p>` };
		},
	},
	{
		path: "/console/notes/new",
		get: async () => ({ title: "New note", body: markup`<p>Empty</p>` }),
		post: async () => ({ redirect: "/console/notes/東京?from=new" }),
	},
];

let world: Awaited<ReturnType<typeof openConsoleWorld>>;
beforeEach(async () => {
	notes.length = 0;
	world = await openConsoleWorld(pages, {
		ada: ["acme"],
		bo: ["globex", "acme"],
	});
});
afterEach(() => world.close());

it("serves nothing but sign-in to a signed-out visitor", async () => {
	for (const path of ["/console", "/console/notes", "/console/nowhere"]) {
		const page = await world.visit(path);
		expect([page.status, page.headers.get("location")]).toEqual([
			303,
			"/console/sign-in",
		]);
	}
	const { origin } = world;
	const change = await world.visit("/console/notes", {
		method: "POST",
		headers: { origin },
		body: new URLSearchParams({ note: "x" }),
	});
	expect(change.status).toBe(401);
	expect(notes).toEqual([]);
});

it("has no local management routes on any address", async () => {
	const ada = await world.signIn("ada");
	for (const path of ["/health", "/v1/openapi.json", "/v1/station/status"]) {
		expect((await ada.get(path)).status).toBe(404);
		const local = await fetch(
			new URL(path, world.origin.replace("localhost", "127.0.0.1")),
		);
		expect(local.status).toBe(400);
	}
});

it("binds a sign-in to the browser that started it", async () => {
	const begun = await world.visit("/console/sign-in/example");
	const callback = begun.headers.get("location") ?? "";
	const other = await world.visit("/console/sign-in/example");
	for (const cookie of [
		"",
		world.cookieFrom(other, "__Host-hobo-console-sign-in"),
	]) {
		const answer = await world.visit(callback, { headers: { cookie } });
		expect(answer.status).toBe(403);
		expect(world.cookieFrom(answer, "__Host-hobo-console")).toBe("");
	}
});

it("refuses a person without a tenant", async () => {
	const { answer, cookie } = await world.signIn("mallory");
	expect(answer.status).toBe(403);
	expect(await answer.text()).toContain("no account for you");
	expect(cookie).toBe("");
});

it("answers a signed-in person and hides internal errors", async () => {
	const ada = await world.signIn("ada");
	expect((await ada.get("/console")).headers.get("location")).toBe(
		"/console/notes",
	);
	const page = await ada.get("/console/notes");
	expect(page.headers.get("cache-control")).toBe("no-store");
	expect(await page.text()).toContain("acme / idp.example/ada");
	expect(await (await ada.get("/console/notes/a%3Cb")).text()).toContain(
		"<h1>a&lt;b</h1>",
	);
	expect(await (await ada.get("/console/notes/new")).text()).toContain(
		"<h1>New note</h1>",
	);
	expect(
		(await ada.get(`/console/notes/${encodeURIComponent("می\u200cخواهم")}`))
			.status,
	).toBe(200);
	const broken = await ada.get("/console/notes/broken");
	expect(broken.status).toBe(500);
	expect(await broken.text()).not.toContain("CANARY");
	expect(world.reported.map(({ message }) => message)).toEqual([
		"CANARY.internal",
	]);
	expect((await ada.get("/console/nowhere")).status).toBe(404);
});

it("accepts a change only from its own form", async () => {
	const ada = await world.signIn("ada");
	const bo = await world.signIn("bo");
	const _csrf = await ada.csrf("/console/notes");
	const foreign = await bo.csrf("/console/notes");
	const refused = await Promise.all([
		ada.post("/console/notes", { note: "x" }),
		ada.post("/console/notes", { note: "x", _csrf: foreign }),
		ada.post("/console/notes", { note: "x", _csrf }, { origin: "null" }),
		ada.post(
			"/console/notes",
			{ note: "x", _csrf },
			{ "sec-fetch-site": "cross-site" },
		),
	]);
	expect(refused.map(({ status }) => status)).toEqual([403, 403, 403, 403]);
	const large = await ada.post("/console/notes", {
		note: "x".repeat(40_000),
		_csrf,
	});
	expect(large.status).toBe(400);
	expect(notes).toEqual([]);
	const saved = await ada.post("/console/notes", { note: "x", _csrf });
	expect([saved.status, saved.headers.get("location")]).toEqual([
		303,
		"/console/notes",
	]);
	expect(notes).toEqual(["acme: x"]);
	const moved = await ada.post("/console/notes/new", { _csrf });
	expect(moved.headers.get("location")).toBe(
		`/console/notes/${encodeURIComponent("東京")}?from=new`,
	);
	const taken = await ada.post("/console/notes", { note: "taken", _csrf });
	expect(taken.status).toBe(409);
	expect(await taken.text()).toContain("That note is already here.");
});

it("makes one change of a form that is submitted twice", async () => {
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const added: string[] = [];
	const codes = await openConsoleWorld(
		[
			{
				path: "/console/codes",
				get: async ({ form }) => ({
					title: "Codes",
					body: form("/console/codes", markup`<button>Add</button>`),
				}),
				async post(_, fields) {
					expect([...fields.keys()]).toEqual(["name"]);
					added.push(fields.get("name") ?? "");
					const code = added.length;
					started.resolve();
					await finish.promise;
					if (code === 2) throw new ConsoleRefusal(409, "Not now.");
					return { title: "Code", body: markup`<p>code ${code}</p>` };
				},
			},
		],
		{ ada: ["acme"] },
	);
	onTestFinished(() => codes.close());
	const ada = await codes.signIn("ada");
	const fill = async (name: string) => {
		const page = await (await ada.get("/console/codes")).text();
		const tokens = page.matchAll(
			/type="hidden" name="([^"]+)" value="([^"]+)"/gu,
		);
		return {
			...Object.fromEntries(
				[...tokens].slice(-2).map(([, key, value]) => [key, value]),
			),
			name,
		};
	};
	const submit = async (form: Record<string, string>) => {
		const answer = await ada.post("/console/codes", form);
		return /code \d|Not now/u.exec(await answer.text())?.[0];
	};

	const first = await fill("ada");
	const pressed = submit(first);
	await started.promise;
	const pressedAgain = submit(first);
	for (let round = 0; round < 5; round++) await ada.get("/console/codes");
	finish.resolve();
	expect(await Promise.all([pressed, pressedAgain])).toEqual([
		"code 1",
		"code 1",
	]);
	expect(await submit(first)).toBe("code 1");

	const second = await fill("ada");
	expect(await submit(second)).toBe("Not now");
	expect(await submit(second)).toBe("code 3");
	expect(await submit({ ...second, name: "bo" })).toBe("code 4");
	expect(added).toEqual(["ada", "ada", "ada", "bo"]);
});

it("refuses a change whose session ended while its form was arriving", async () => {
	const ada = await world.signIn("ada");
	const _csrf = await ada.csrf("/console/notes");
	const { origin, port } = new URL(world.origin);
	const change = request({
		port,
		method: "POST",
		path: "/console/notes",
		headers: {
			host: `localhost:${port}`,
			cookie: ada.cookie,
			origin,
			"content-type": "application/x-www-form-urlencoded",
		},
	});
	change.write(`_csrf=${_csrf}&`);
	expect((await ada.post("/console/sign-out", { _csrf })).status).toBe(303);
	change.end("note=late");
	const [answer] = await once(change, "response");
	expect(answer.statusCode).toBe(401);
	expect(notes).toEqual([]);
});

it("changes account only to one the person has", async () => {
	const bo = await world.signIn("bo");
	const _csrf = await bo.csrf("/console/notes");
	expect(await (await bo.get("/console/notes")).text()).toContain("acme / ");
	expect(
		(await bo.post("/console/tenant", { tenant: "initech", _csrf })).status,
	).toBe(404);
	expect(
		(await bo.post("/console/tenant", { tenant: "globex", _csrf })).status,
	).toBe(303);
	expect(await (await bo.get("/console/notes")).text()).toContain("globex / ");
	expect((await bo.post("/console/notes", { note: "x", _csrf })).status).toBe(
		403,
	);
	expect(notes).toEqual([]);
});

it("ends a session on sign-out, on removal, when idle and after twelve hours", async () => {
	const status = async (person: { get(path: string): Promise<Response> }) =>
		(await person.get("/console/notes")).status;
	const left = await world.signIn("ada");
	const _csrf = await left.csrf("/console/notes");
	expect((await left.post("/console/sign-out", { _csrf })).status).toBe(303);
	expect(await status(left)).toBe(303);

	const removed = await world.signIn("ada");
	expect(await status(removed)).toBe(200);
	const again = await world.signIn("ada", removed.cookie);
	expect([await status(removed), await status(again)]).toEqual([303, 200]);
	world.state.tenants.ada = [];
	expect(await status(again)).toBe(303);
	world.state.tenants.ada = ["acme"];
	expect(await status(again)).toBe(303);

	const idle = await world.signIn("ada");
	world.state.now += 30 * 60_000;
	expect(await status(idle)).toBe(303);

	const long = await world.signIn("ada");
	const statuses: number[] = [];
	for (let minutes = 0; minutes < 12 * 60; minutes += 20) {
		statuses.push(await status(long));
		world.state.now += 20 * 60_000;
	}
	expect(new Set(statuses)).toEqual(new Set([200]));
	expect(await status(long)).toBe(303);
});

it("refuses an unsafe origin, a shared public address and clashing pages", async () => {
	const { origin } = world;
	const console = {
		origin,
		pages,
		signIn: { providers: [], directory: { tenantsOf: async () => [] } },
	};
	const twin = {
		id: "oidc",
		begin: async () => ({ url: origin }),
		complete: async () => ({ ok: false }) as const,
	};
	const twins = [twin, twin];
	const hoboHome = "unused";
	const operations = { origin, resolve: async () => undefined };
	for (const options of [
		{ console: { ...console, origin: "http://console.example.org" } },
		{ console: { ...console, pages: [...pages, ...pages] } },
		{
			console: { ...console, signIn: { ...console.signIn, providers: twins } },
		},
		{ console, operations },
	])
		await expect(
			createControlApiServer({ hoboHome, ...options }),
		).rejects.toThrow();
});

it("stops while a browser holds a connection it never used", async () => {
	const server = await createControlApiServer({ port: 0 });
	const idle = connect(server.port, "127.0.0.1");
	await once(idle, "connect");
	const ended = once(idle, "close");
	await server.close();
	await ended;
});

it("lets a request in progress finish while it stops", async () => {
	let answer = () => {};
	const answering = new Promise<void>((resolve) => {
		answer = resolve;
	});
	let started = () => {};
	const begun = new Promise<void>((resolve) => {
		started = resolve;
	});
	const slow = await openConsoleWorld(
		[
			{
				path: "/console/slow",
				async get() {
					started();
					await answering;
					return { title: "Slow", body: markup`<p>Finished</p>` };
				},
			},
		],
		{ ada: ["acme"] },
	);
	const ada = await slow.signIn("ada");
	const page = ada.get("/console/slow").then((response) => response.text());
	await begun;
	const closed = slow.close();
	setTimeout(answer, 2_500);
	expect(await page).toContain("Finished");
	await closed;
}, 15_000);
