import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	HARNESS_FILES,
	HOBO_CONFIG_PATH,
	RELAY_MCP_SERVER,
	relayMcpUrl,
	staleHarnessFiles,
} from "../ci/harness-mcp.mts";

const root = join(import.meta.dirname, "../..");

describe("harness MCP configs", () => {
	it("point every harness at the MCP endpoint of the general relay HoBo's config names", () => {
		assert.deepEqual(staleHarnessFiles(root, false), []);
		const url = relayMcpUrl(readFileSync(join(root, HOBO_CONFIG_PATH), "utf8"));
		assert.equal(url, "https://hobo-ci.vercel.app/mcp");
		for (const file of HARNESS_FILES)
			assert.ok(
				readFileSync(join(root, file.path), "utf8").includes(url),
				file.path,
			);
	});

	it("default the general relay to the production origin the HoBo CD pipeline deploys the relay to", () => {
		const yard = readFileSync(
			join(root, "packages/providers/ci/vercel/deploy/yard.ts"),
			"utf8",
		);
		const deployed = yard.match(/productionOrigin: "([^"]+)"/u)?.[1];
		assert.ok(deployed);
		assert.equal(
			relayMcpUrl(readFileSync(join(root, HOBO_CONFIG_PATH), "utf8")),
			`${deployed}/mcp`,
		);
	});

	it("keep the local hobo server beside the relay entry", () => {
		const claude = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8"));
		assert.equal(claude.mcpServers.hobo.command, "bash");
		assert.deepEqual(claude.mcpServers[RELAY_MCP_SERVER], {
			type: "http",
			url: "https://hobo-ci.vercel.app/mcp",
		});
	});

	it("follow a changed relay origin into every harness and leave other servers alone", () => {
		const dir = mkdtempSync(join(tmpdir(), "harness-mcp-"));
		mkdirSync(join(dir, ".hobo"));
		mkdirSync(join(dir, ".codex"));
		writeFileSync(
			join(dir, HOBO_CONFIG_PATH),
			JSON.stringify({ relay: { origin: "https://relay.example.com" } }),
		);
		writeFileSync(
			join(dir, ".mcp.json"),
			JSON.stringify({ mcpServers: { other: { command: "x" } } }, null, 2),
		);
		writeFileSync(
			join(dir, ".codex/config.toml"),
			'[mcp_servers.hobo-relay]\nurl = "https://old.example.com/mcp"\n\n[mcp_servers.other]\ncommand = "x"\n',
		);
		assert.deepEqual(staleHarnessFiles(dir, true), [
			".mcp.json",
			".cursor/mcp.json",
			".vscode/mcp.json",
			".codex/config.toml",
		]);
		assert.deepEqual(staleHarnessFiles(dir, false), []);
		const claude = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
		assert.deepEqual(claude.mcpServers.other, { command: "x" });
		const codex = readFileSync(join(dir, ".codex/config.toml"), "utf8");
		assert.match(codex, /url = "https:\/\/relay\.example\.com\/mcp"/u);
		assert.doesNotMatch(codex, /old\.example\.com/u);
		assert.match(codex, /\[mcp_servers\.other\]\ncommand = "x"/u);
	});

	it("refuses a relay origin that is not a bare https origin", () => {
		for (const origin of [
			"http://hobo-ci.vercel.app",
			"https://hobo-ci.vercel.app/path",
		])
			assert.throws(() => relayMcpUrl(JSON.stringify({ relay: { origin } })));
		assert.throws(() => relayMcpUrl("{}"));
	});
});
