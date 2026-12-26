import { randomUUID } from "node:crypto";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrokerAwareUpCommand } from "../src/broker-up-command.js";
import { resolveAgentPrincipal } from "../src/credential-presenter.js";
import {
	createComposedHoboCli,
	createDefaultYardRuntime,
} from "../src/index.js";
import { callMcpTool } from "./support/mcp-tool.js";
import { writeOfferProject } from "./support/offer-projects.js";
import {
	BROKER,
	CLAIM_PAYLOAD,
	DISCOVERY,
	PLACE_PAYLOAD,
	SESSION_PAYLOAD,
} from "./support/remote-broker-fixtures.js";

const TOKEN = "claim-token-for-the-owner";
const CLAIM_URL = `${BROKER}/claim/${TOKEN}`;

let root = "";
let home = "";
let cwd = "";
let placeStatus = 200;
let garbled = false;
let claimStatus = 200;
let placePayload = JSON.stringify(PLACE_PAYLOAD);
let expiresAt = "";
let beforeSession = async () => {};
const DAY = 86_400_000;
const claims: string[] = [];
const requested: string[] = [];

function answer(url: string, body: string): Response {
	switch (new URL(url).pathname) {
		case DISCOVERY.anonymousSessionEndpoint:
			if (garbled) return new Response(`${TOKEN} is your token`);
			return Response.json({
				...SESSION_PAYLOAD,
				claimToken: TOKEN,
				claimUrl: CLAIM_URL,
				expiresAt,
			});
		case DISCOVERY.placeEndpoint:
			return placeStatus === 200
				? new Response(placePayload)
				: Response.json(
						{ message: `${TOKEN} is not valid for ${cwd}`, claimToken: TOKEN },
						{ status: placeStatus },
					);
		case DISCOVERY.claimEndpoint:
			claims.push(JSON.parse(body).claimToken);
			return Response.json(CLAIM_PAYLOAD, { status: claimStatus });
		default:
			return Response.json(DISCOVERY);
	}
}

beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), "hobo-owner-claims-"));
	home = path.join(root, "home");
	cwd = path.join(root, "app");
	placeStatus = 200;
	garbled = false;
	claimStatus = 200;
	beforeSession = async () => {};
	placePayload = JSON.stringify(PLACE_PAYLOAD);
	expiresAt = new Date(Date.now() + 3_600_000).toISOString();
	claims.length = 0;
	requested.length = 0;
	await writeOfferProject(cwd, { name: "app", resources: { site: "web" } });
	vi.stubEnv("HOBO_HOME", `${home}/`);
	vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
		requested.push(String(url));
		if (String(url).endsWith(DISCOVERY.anonymousSessionEndpoint))
			await beforeSession();
		return answer(String(url), String(init?.body));
	});
});
afterEach(async () => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

const launch = () =>
	["up", "--broker", BROKER, "--anonymous", "--home", cwd] as const;

const composed = (ownerAbsent: boolean) =>
	createComposedHoboCli({
		yardRuntime: createDefaultYardRuntime({ env: {} }),
		ownerAbsent,
	});

const claimBy = (hint: string) =>
	hint.replace("<account>", "acme").replaceAll("'", "").split(" ").slice(1);

async function savedTokens() {
	const directory = path.join(home, "claims/tokens");
	const names = await readdir(directory).catch(() => []);
	return names.map((name) => path.join(directory, name));
}

describe("an anonymous deployment made through MCP", () => {
	it("keeps the claim token for the owner, whose command then claims it", async () => {
		const { isError, text } = await callMcpTool(composed(true), cwd, launch());
		expect(isError).toBe(false);
		expect(text).not.toContain(TOKEN);
		expect(text).not.toContain(home);
		const { data, message } = JSON.parse(text);
		expect(data).toMatchObject({ mode: "anonymous", deploymentId: "dep-1" });
		expect(message).toContain(data.claimHint);

		const [file, ...others] = await savedTokens();
		expect(others).toEqual([]);
		expect((await stat(file ?? "")).mode & 0o777).toBe(0o600);
		const claimed = await composed(false).run(claimBy(data.claimHint), { cwd });
		expect(claimed.exitCode).toBe(0);
		expect(await savedTokens()).toEqual([]);
		expect(claims).toEqual([TOKEN]);
	});

	it("keeps the token when the broker's answer to the placement is lost", async () => {
		placeStatus = 502;
		const { isError, text } = await callMcpTool(composed(true), cwd, launch());
		expect(isError).toBe(true);
		expect(JSON.parse(text)).toMatchObject({
			code: "HOBO_REMOTE_PLACE_FAILED",
			data: {
				command: "up",
				claimHint: expect.stringContaining("hobo claim <account>"),
			},
		});
		expect(text).not.toContain(TOKEN);
		expect(text).not.toContain(root);
		const [file = ""] = await savedTokens();
		expect(JSON.parse(await readFile(file, "utf8")).claimToken).toBe(TOKEN);
	});

	it("hides a session answer it cannot read", async () => {
		garbled = true;
		const { text } = await callMcpTool(composed(true), cwd, launch());
		expect(JSON.parse(text)).toMatchObject({
			code: "HOBO_UP_FAILED",
			message: "hobo up: the broker request failed.",
		});
		expect(text).not.toContain(TOKEN.slice(0, 5));
	});

	it("tells an agent which HoBo home the owner's command needs", async () => {
		const { text } = await callMcpTool(composed(true), cwd, launch());
		const { claimHint } = JSON.parse(text).data;
		vi.stubEnv("HOBO_HOME", path.join(root, "owner-home"));
		const { stdout } = await composed(false).run(
			[...claimBy(claimHint), "--json"],
			{ cwd },
		);
		expect(JSON.parse(stdout)).toMatchObject({
			code: "HOBO_CLAIM_TOKEN_UNREADABLE",
			remediation: [expect.stringContaining("Set HOBO_HOME")],
		});
	});

	it("still tells an agent about errors in its own project", async () => {
		await writeFile(
			path.join(cwd, "src/bindle.mjs"),
			"throw new Error('my own mistake');",
		);
		const { text } = await callMcpTool(composed(true), cwd, launch());
		expect(text).toContain("my own mistake");
	});

	it("does not name the home when a local launch fails", async () => {
		const runtime = createDefaultYardRuntime({ env: {} });
		const read = () => {
			throw new Error(`cannot open ${home}/yard.db`);
		};
		const yardRuntime = { ...runtime, store: { ...runtime.store, read } };
		const { text } = await callMcpTool(
			createComposedHoboCli({ yardRuntime, ownerAbsent: true }),
			cwd,
			["up"],
		);
		expect(JSON.parse(text)).toMatchObject({
			code: "HOBO_UP_FAILED",
			message: "hobo up: cannot open HOBO_HOME/yard.db",
		});
		expect(text).not.toContain(home);
	});

	it.each([
		["is not a directory", () => writeFile(home, "")],
		["cannot be resolved", () => vi.stubEnv("HOBO_HOME", "relative")],
	])("asks the broker for nothing when the home %s", async (_name, spoil) => {
		await spoil();
		const { text } = await callMcpTool(composed(true), cwd, launch());
		expect(JSON.parse(text).code).toBe("HOBO_UP_CLAIM_TOKEN_UNSAVABLE");
		expect(requested).not.toContain(`${BROKER}/v1/anonymous-session`);
	});

	it("still gives the owner the token and saves no copy", async () => {
		const { stdout } = await composed(false).run([...launch(), "--json"], {
			cwd,
		});
		expect(JSON.parse(stdout).data).toMatchObject({
			claimToken: TOKEN,
			claimUrl: CLAIM_URL,
		});
		expect(await savedTokens()).toEqual([]);
	});
});

describe("a saved claim token", () => {
	const tokens = () => path.join(home, "claims/tokens");
	async function deployed() {
		const { text } = await callMcpTool(composed(true), cwd, launch());
		return claimBy(JSON.parse(text).data.claimHint);
	}
	async function claim(command: readonly string[]) {
		const { stdout } = await composed(false).run([...command, "--json"], {
			cwd,
		});
		return JSON.parse(stdout);
	}

	it("is sent to no broker but the one that issued it", async () => {
		const command = await deployed();
		requested.length = 0;
		const other = command.map((word) =>
			word === BROKER ? "https://evil.example" : word,
		);
		expect(await claim(other)).toMatchObject({
			code: "HOBO_CLAIM_BROKER_MISMATCH",
			message: expect.stringContaining(BROKER),
		});
		expect(requested).toEqual([]);
		expect(await savedTokens()).toHaveLength(1);
		const slashed = command.map((word) =>
			word === BROKER ? `${BROKER}/` : word,
		);
		expect((await claim(slashed)).ok).toBe(true);
	});

	it("is refused when the file no longer holds that token", async () => {
		const command = await deployed();
		const [file = ""] = await savedTokens();
		const record = await readFile(file, "utf8");
		await writeFile(file, record.replace(TOKEN, "swapped"));
		expect((await claim(command)).code).toBe("HOBO_CLAIM_TOKEN_UNREADABLE");
		expect(claims).toEqual([]);
	});

	it("still claims from a file that holds only the token", async () => {
		const command = await deployed();
		const [file = ""] = await savedTokens();
		await writeFile(file, `${TOKEN}\n`);
		expect((await claim(command)).ok).toBe(true);
		expect(claims).toEqual([TOKEN]);
	});

	it("can be named by path, for its own broker only", async () => {
		await deployed();
		const [file = ""] = await savedTokens();
		const command = (broker: string) =>
			["claim", "acme", "--broker", broker, "--token-file", file] as const;
		expect((await claim(command("https://evil.example"))).code).toBe(
			"HOBO_CLAIM_BROKER_MISMATCH",
		);
		expect(claims).toEqual([]);
		expect((await claim(command(BROKER))).ok).toBe(true);
		expect(claims).toEqual([TOKEN]);
		expect(await savedTokens()).toEqual([]);
	});

	it("is deleted a day after it expires, with other old token files", async () => {
		await mkdir(tokens(), { recursive: true });
		const file = (name: string) => path.join(tokens(), name);
		const saved = (id: string, expiresAt: string) =>
			writeFile(
				file(id),
				JSON.stringify({
					claimToken: "t",
					brokerUri: BROKER,
					expiresAt,
				}),
			);
		const inDays = (days: number) =>
			new Date(Date.now() + days * DAY).toISOString();
		const id = (digit: string) => `${digit.repeat(64)}.token`;
		const draft = `${id("5")}.${randomUUID()}`;
		await saved(id("0"), inDays(-2));
		await saved(id("1"), inDays(-0.5));
		await saved(id("2"), inDays(1));
		await saved(id("3"), "1766552400");
		await saved(id("4"), "1766552400");
		await writeFile(file(draft), "half a rec");
		await writeFile(file("notes.txt"), "keep");
		const old = new Date(Date.now() - 31 * DAY);
		for (const name of [id("3"), draft, "notes.txt"])
			await utimes(file(name), old, old);
		await composed(false).run(["up", "--what-if", "--home", cwd], { cwd });
		expect(await savedTokens()).toHaveLength(7);
		await composed(false).run(["up", "--home", cwd], { cwd });
		expect(await savedTokens()).toEqual(
			[id("1"), id("2"), id("4"), "notes.txt"].map(file),
		);
	});

	it("outlives a claim that the broker did not accept", async () => {
		expiresAt = new Date(Date.now() - 2 * DAY).toISOString();
		const command = await deployed();
		claimStatus = 503;
		expect((await claim(command)).ok).toBe(false);
		expect(await savedTokens()).toHaveLength(1);
		claimStatus = 200;
		expect((await claim(command)).ok).toBe(true);
	});

	it("stops the launch when it cannot be written", async () => {
		beforeSession = () => rm(tokens(), { recursive: true });
		const { text } = await callMcpTool(composed(true), cwd, launch());
		expect(JSON.parse(text)).toMatchObject({
			code: "HOBO_UP_CLAIM_TOKEN_LOST",
			message: expect.stringContaining("may keep"),
		});
		expect(requested).not.toContain(`${BROKER}${DISCOVERY.placeEndpoint}`);
	});

	it("closes an open token directory and refuses a linked one", async () => {
		await mkdir(tokens(), { recursive: true });
		await chmod(tokens(), 0o777);
		await deployed();
		expect((await stat(tokens())).mode & 0o777).toBe(0o700);

		await rm(tokens(), { recursive: true });
		await symlink(root, tokens());
		const { text } = await callMcpTool(composed(true), cwd, launch());
		expect(JSON.parse(text).code).toBe("HOBO_UP_CLAIM_TOKEN_UNSAVABLE");
	});

	it("is not quoted by commands that fail to read the file", async () => {
		await deployed();
		const [file = ""] = await savedTokens();
		for (const command of [
			["registry", "add", file],
			["runbook", file],
			["identity", "agent", "register", file],
		] as const) {
			const { isError, text } = await callMcpTool(composed(true), cwd, command);
			expect(isError).toBe(true);
			expect(text).not.toContain(TOKEN.slice(0, 8));
		}
	});
});

it("withholds a token that the broker repeats in its answer", async () => {
	placePayload = JSON.stringify({
		...PLACE_PAYLOAD,
		primaryUrl: `https://site.example/?claim=${TOKEN}`,
		resources: { site: CLAIM_URL, [CLAIM_URL]: "site" },
	});
	const { isError, text } = await callMcpTool(composed(true), cwd, launch());
	expect(isError).toBe(false);
	expect(text).not.toContain(TOKEN);
});

it.each([
	[
		"the placement fails",
		() => {
			placeStatus = 502;
		},
	],
	[
		"the answer is unreadable",
		() => {
			placePayload = "{}";
		},
	],
])("still gives the owner the token when %s", async (_name, spoil) => {
	spoil();
	const { stdout } = await composed(false).run([...launch(), "--json"], {
		cwd,
	});
	const { ok, message, data } = JSON.parse(stdout);
	expect(ok).toBe(false);
	expect(message).toContain(TOKEN);
	expect(data).toMatchObject({ claimToken: TOKEN, claimUrl: CLAIM_URL });
});

it("tells the owner how to claim what a runbook deployed", async () => {
	const file = path.join(root, "runbook.json");
	const [verb, ...args] = launch();
	await writeFile(
		file,
		JSON.stringify({ name: "ship", steps: [{ verb, args }] }),
	);
	const { stdout } = await composed(false).run(["runbook", file, "--json"], {
		cwd,
	});
	expect(stdout).not.toContain(TOKEN);
	expect(JSON.parse(stdout).data.steps).toMatchObject([
		{ ok: true, claimHint: expect.stringContaining("saved:") },
	]);
});

it.each([
	[{ HOBO_AGENT_SVID: "", SPIFFE_ENDPOINT_SOCKET: "unix:///spire.sock" }, true],
	[{ HOBO_AGENT_ID: "", HOBO_AGENT_SVID: "spiffe://a/b" }, true],
	[{ HOBO_AGENT_ID: "agent:a" }, true],
	[
		{ HOBO_AGENT_ID: "", HOBO_AGENT_SVID: "", SPIFFE_ENDPOINT_SOCKET: "" },
		false,
	],
])("sees an agent in %j: %s", (env, agent) => {
	expect(resolveAgentPrincipal(env) !== null).toBe(agent);
});

describe("claiming without the owner", () => {
	it.each([
		[["claim", "acme"]],
		[["claim", "--to", "acme"]],
		[["claim", "acme", "--broker", BROKER, "--token-file", "claim.token"]],
		[["claim", "open", "site"]],
		[["claim", "finalize", "site"]],
	])("refuses %j and asks no broker", async (command) => {
		const { isError, text } = await callMcpTool(composed(true), cwd, command);
		expect(isError).toBe(true);
		expect(JSON.parse(text).code).toBe("HOBO_CLAIM_UNAUTHORIZED");
		expect(requested).toEqual([]);
	});

	it("still shows the claim status", async () => {
		const { text } = await callMcpTool(composed(true), cwd, [
			"claim",
			"status",
		]);
		expect(JSON.parse(text).code).toBe("HOBO_CLAIM_NO_BUNDLE");
	});
});

it("tells an agent session's progress stream nothing it could claim with", async () => {
	const progress: string[] = [];
	const command = createBrokerAwareUpCommand({
		env: { HOBO_AGENT_ID: "agent:builder", HOBO_HOME: home },
	});
	const result = await command.run({
		context: { cwd, projectDir: cwd },
		flags: { broker: BROKER, anonymous: true, home: "." },
		args: [],
		emitProgress: (line: string) => progress.push(line),
	} as never);
	expect(result.ok).toBe(true);
	const told = JSON.stringify([result, progress]);
	expect(told).toContain("only the owner can claim it");
	expect(result.message).toContain(PLACE_PAYLOAD.primaryUrl);
	expect(told).not.toContain(TOKEN);
	expect(told).not.toContain(home);
});
