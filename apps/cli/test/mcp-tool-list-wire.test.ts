import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sourceWorkspaceRoot } from "@hobo/mcp/source-workspace";
import { repoRoot } from "@hobo/repo-root";
import { describe, expect, it } from "vitest";
import {
	MCP_SERVER_ENTRY,
	observeToolLists,
} from "./support/mcp-tool-list-wire.mts";

const REPO = repoRoot(import.meta.url);

describe("MCP tool-list wire observer", () => {
	it("forwards split request and response bytes unchanged and records only bounded metadata", async () => {
		const snapshots: unknown[] = [];
		const observer = observeToolLists((value) => snapshots.push(value));
		async function send(stream: typeof observer.input, value: string) {
			const chunks: Buffer[] = [];
			stream.on("data", (chunk: Buffer) => chunks.push(chunk));
			const ended = new Promise<void>((resolve, reject) => {
				stream.on("end", resolve);
				stream.on("error", reject);
			});
			const bytes = Buffer.from(value);
			for (let index = 0; index < bytes.length; index += 3)
				stream.write(bytes.subarray(index, index + 3));
			stream.end();
			await ended;
			return Buffer.concat(chunks).toString("utf8");
		}
		const request =
			'{"jsonrpc":"2.0","id":"private-marker","method":"tools/list"}\n';
		const response =
			'{"jsonrpc":"2.0","id":"private-marker","result":{"tools":[{"name":"secret-marker-λ"}]}}\n';
		expect(await send(observer.input, request)).toBe(request);
		expect(await send(observer.output, response)).toBe(response);
		expect(snapshots).toEqual([
			{ requests: 1, responses: 0, toolCount: null, errorCode: null },
			{ requests: 1, responses: 1, toolCount: 1, errorCode: null },
		]);
		expect(JSON.stringify(snapshots)).not.toContain("marker");
	});

	it("starts the built server, which never rebuilds the checkout other suites are loading", () => {
		const entry = pathToFileURL(join(REPO, MCP_SERVER_ENTRY)).href;
		expect(existsSync(fileURLToPath(entry))).toBe(true);
		expect(sourceWorkspaceRoot(entry)).toBeUndefined();
	});
});
