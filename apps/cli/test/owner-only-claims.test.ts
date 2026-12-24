import {
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrokerAwareUpCommand } from "../src/broker-up-command.js";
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
				expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
			});
		case DISCOVERY.placeEndpoint:
			return placeStatus === 200
				? Response.json(PLACE_PAYLOAD)
				: Response.json(
						{ message: `${TOKEN} is not valid for ${cwd}`, claimToken: TOKEN },
						{ status: placeStatus },
					);
		case DISCOVERY.claimEndpoint:
			claims.push(JSON.parse(body).claimToken);
			return Response.json(CLAIM_PAYLOAD);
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
	claims.length = 0;
	requested.length = 0;
	await writeOfferProject(cwd, { name: "app", resources: { site: "web" } });
	vi.stubEnv("HOBO_HOME", `${home}/`);
	vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
		requested.push(String(url));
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
		expect((await readFile(file, "utf8")).trim()).toBe(TOKEN);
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
