import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pact } from "@pact-foundation/pact";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { createSaasApi } from "../../src/api.js";
import { app as web } from "../../src/webapp.js";

const record = {
	id: "record-1",
	ownerId: "ada",
	text: "Renewal is on the 9th",
};

const STATES = {
	"nobody is signed in": { signedIn: [], records: [] },
	"ada is signed in as token-1": { signedIn: ["ada"], records: [] },
	"ada is signed in as token-1 and owns record-1": {
		signedIn: ["ada"],
		records: [record.text],
	},
	"ada owns record-1 and grace is signed in as token-2": {
		signedIn: ["ada", "grace"],
		records: [record.text],
	},
} as const;

interface Exchange {
	readonly name: string;
	readonly state: keyof typeof STATES;
	readonly token?: string;
	readonly method: "GET" | "POST" | "DELETE";
	readonly path: string;
	readonly sends?: Readonly<Record<string, string>>;
	readonly status: number;
	readonly returns: object;
	readonly visit: string;
	readonly pageStatus: number;
}

const exchanges: readonly Exchange[] = [
	{
		name: "sign in a fixture user",
		state: "nobody is signed in",
		method: "POST",
		path: "/sessions",
		sends: { userId: "ada" },
		status: 201,
		returns: { token: "token-1", userId: "ada" },
		visit: "/sign-in",
		pageStatus: 303,
	},
	{
		name: "refuse an unknown user",
		state: "nobody is signed in",
		method: "POST",
		path: "/sessions",
		sends: { userId: "mallory" },
		status: 401,
		returns: { error: "unknown fixture user" },
		visit: "/sign-in",
		pageStatus: 401,
	},
	{
		name: "refuse a list without a session",
		state: "nobody is signed in",
		token: "expired",
		method: "GET",
		path: "/records",
		status: 401,
		returns: { error: "sign in first" },
		visit: "/",
		pageStatus: 200,
	},
	{
		name: "save a private record",
		state: "ada is signed in as token-1",
		token: "token-1",
		method: "POST",
		path: "/records",
		sends: { text: record.text },
		status: 201,
		returns: record,
		visit: "/records",
		pageStatus: 303,
	},
	{
		name: "refuse a blank record",
		state: "ada is signed in as token-1",
		token: "token-1",
		method: "POST",
		path: "/records",
		sends: { text: "  " },
		status: 400,
		returns: { error: "text must not be blank" },
		visit: "/records",
		pageStatus: 400,
	},
	{
		name: "list the owner's records",
		state: "ada is signed in as token-1 and owns record-1",
		token: "token-1",
		method: "GET",
		path: "/records",
		status: 200,
		returns: { ownerId: "ada", records: [record] },
		visit: "/",
		pageStatus: 200,
	},
	{
		name: "read the owner's record",
		state: "ada is signed in as token-1 and owns record-1",
		token: "token-1",
		method: "GET",
		path: "/records/record-1",
		status: 200,
		returns: record,
		visit: "/records/record-1",
		pageStatus: 200,
	},
	{
		name: "hide a record from a second user",
		state: "ada owns record-1 and grace is signed in as token-2",
		token: "token-2",
		method: "GET",
		path: "/records/record-1",
		status: 404,
		returns: { error: "record not found" },
		visit: "/records/record-1",
		pageStatus: 404,
	},
	{
		name: "sign out",
		state: "ada is signed in as token-1",
		token: "token-1",
		method: "DELETE",
		path: "/sessions",
		status: 200,
		returns: {},
		visit: "/sign-out",
		pageStatus: 303,
	},
	{
		name: "reset the signed-in user",
		state: "ada is signed in as token-1 and owns record-1",
		token: "token-1",
		method: "POST",
		path: "/reset",
		status: 200,
		returns: { ownerId: "ada" },
		visit: "/reset",
		pageStatus: 303,
	},
];

async function apiIn({
	signedIn,
	records,
}: (typeof STATES)[keyof typeof STATES]) {
	let tokens = 0;
	const api = createSaasApi({
		newToken: () => {
			tokens += 1;
			return `token-${tokens}`;
		},
	});
	for (const userId of signedIn) {
		await api.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ userId }),
		});
	}
	for (const text of records) {
		await api.request("/records", {
			method: "POST",
			headers: { authorization: "Bearer token-1" },
			body: JSON.stringify({ text }),
		});
	}
	return api;
}

describe("saas-starter web-to-api contract", () => {
	let dir = "";
	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "saas-starter-pact-"));
	});
	afterAll(() => rm(dir, { recursive: true, force: true }));
	afterEach(() => vi.unstubAllEnvs());

	it.each(exchanges)("consumer: $name", async (exchange) => {
		await new Pact({
			consumer: "SaasStarterWeb",
			provider: "SaasStarterApi",
			dir,
			logLevel: "error",
		})
			.addInteraction()
			.given(exchange.state)
			.uponReceiving(exchange.name)
			.withRequest(exchange.method, exchange.path, (request) => {
				if (exchange.token) {
					request.headers({ authorization: `Bearer ${exchange.token}` });
				}
				if (exchange.sends) request.jsonBody(exchange.sends);
			})
			.willRespondWith(exchange.status, (response) => {
				response.jsonBody(exchange.returns);
			})
			.executeTest(async ({ url }) => {
				vi.stubEnv("services__api__http__0", url);
				const page = await web.request(exchange.visit, {
					method: exchange.method === "GET" ? "GET" : "POST",
					headers: { cookie: `saas_starter_session=${exchange.token ?? ""}` },
					body:
						exchange.method === "GET"
							? null
							: new URLSearchParams(exchange.sends),
				});
				expect(page.status).toBe(exchange.pageStatus);
			});
	});

	it("provider: answers every generated interaction", async () => {
		const [file = ""] = await readdir(dir);
		const pact = JSON.parse(await readFile(join(dir, file), "utf8"));
		expect(pact.interactions).toHaveLength(exchanges.length);
		for (const {
			description,
			providerStates,
			request,
			response,
		} of pact.interactions) {
			const state = Object.entries(STATES).find(
				([name]) => name === providerStates[0].name,
			);
			if (!state) throw new Error(`no provider state for ${description}`);
			const api = await apiIn(state[1]);
			const actual = await api.request(request.path, {
				method: request.method,
				headers: { authorization: request.headers?.authorization?.[0] ?? "" },
				body: request.body ? JSON.stringify(request.body.content) : null,
			});
			expect(actual.status, description).toBe(response.status);
			expect(await actual.json(), description).toEqual(response.body.content);
		}
	});
});
