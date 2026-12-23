import { collectBindleManifest } from "@hobo/bindles";
import { targetFromBindleDefinition } from "@hobo/commands";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSaasApi } from "../src/api.js";
import definition from "../src/bindle.js";
import { app as web } from "../src/webapp.js";

describe("saas-starter api", () => {
	it("resets only the signed-in user", async () => {
		const api = createSaasApi();
		const signIn = async (userId: string) => {
			const session = await api.request("/sessions", {
				method: "POST",
				body: JSON.stringify({ userId }),
			});
			const { token } = await session.json();
			return { authorization: `Bearer ${token}` };
		};
		const ada = await signIn("ada");
		const grace = await signIn("grace");
		for (const headers of [ada, grace]) {
			await api.request("/records", {
				method: "POST",
				headers,
				body: JSON.stringify({ text: "keep me" }),
			});
		}
		await api.request("/reset", { method: "POST", headers: ada });
		const list = async (headers: { authorization: string }) =>
			(await api.request("/records", { headers })).json();
		expect(await list(await signIn("ada"))).toEqual({ ownerId: "ada" });
		expect(await list(grace)).toMatchObject({ records: [{ text: "keep me" }] });
	});
});

describe("saas-starter web", () => {
	beforeEach(() => {
		const api = createSaasApi();
		vi.stubEnv("services__api__http__0", "http://saas-starter.test/api");
		vi.stubGlobal("fetch", async (url: URL, init: RequestInit) =>
			api.request(url.pathname.replace(/^\/api/u, ""), init),
		);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	const submit = (path: string, form: Record<string, string>, cookie = "") =>
		web.request(path, {
			method: "POST",
			headers: { cookie },
			body: new URLSearchParams(form),
		});
	const read = (path: string, cookie = "") =>
		web.request(path, { headers: { cookie } });
	const signIn = async (userId: string) => {
		const response = await submit("/sign-in", { userId });
		expect(response.status).toBe(303);
		return response.headers.get("set-cookie")?.split(";")[0] ?? "";
	};

	it("saves a private record, denies the second user, and starts clean after reset", async () => {
		for (const text of ["first <run>", "second <run>"]) {
			const ada = await signIn("ada");
			expect(await (await read("/", ada)).text()).not.toContain("/records/");
			await submit("/records", { text }, ada);
			const home = await (await read("/", ada)).text();
			expect(home).toContain(text.replace("<", "&lt;").replace(">", "&gt;"));
			const recordPath = home.match(/\/records\/record-\d+/u)?.[0] ?? "";
			expect((await read(recordPath, ada)).status).toBe(200);

			const denied = await read(recordPath, await signIn("grace"));
			expect(denied.status).toBe(404);
			expect(await denied.text()).not.toContain("run");

			expect((await submit("/reset", {}, ada)).status).toBe(303);
			expect((await read(recordPath, ada)).status).toBe(401);
		}
	});

	it("refuses an unknown user, a blank record and a signed-out save", async () => {
		expect((await submit("/sign-in", { userId: "mallory" })).status).toBe(401);
		const ada = await signIn("ada");
		expect((await submit("/records", { text: " " }, ada)).status).toBe(400);
		expect((await submit("/records", { text: "x" })).status).toBe(401);
	});

	it("ends the session on sign-out and keeps the records", async () => {
		const ada = await signIn("ada");
		await submit("/records", { text: "kept" }, ada);
		await submit("/sign-out", {}, ada);
		expect((await read("/records/record-1", ada)).status).toBe(401);
		const again = await signIn("ada");
		expect((await read("/records/record-1", again)).status).toBe(200);
	});

	it("labels the page as a local fixture", async () => {
		expect(await (await read("/")).text()).toContain(
			'data-testid="execution-mode">Local fixture',
		);
	});
});

describe("saas-starter bindle", () => {
	it("collects web -> api -> records without naming a provider", () => {
		expect(definition.edges).toEqual([
			{ from: "api", to: "records" },
			{ from: "web", to: "api" },
		]);
		const { bindleId, resources } = collectBindleManifest(
			targetFromBindleDefinition(definition),
		);
		expect(bindleId).toBe("saas-starter");
		expect(resources).toEqual(["api", "records", "web"]);
	});
});
