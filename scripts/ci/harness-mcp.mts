#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	asObject,
	asText,
	type JsonValue,
	parseJson,
} from "./runner-routing.mts";

export const RELAY_MCP_SERVER = "hobo-relay";
export const RELAY_MCP_PATH = "/mcp";

type JsonObject = { [key: string]: JsonValue };

export function relayMcpUrl(ciProject: string): string {
	const project = asObject(parseJson(ciProject));
	const name = asText(project?.defaultEnvironment);
	const environment =
		name === undefined
			? undefined
			: asObject(asObject(project?.environments)?.[name]);
	const origin = asText(environment?.relayOrigin);
	if (origin === undefined)
		throw new Error(
			".hobo/ci.json names no relayOrigin for its default environment",
		);
	const url = new URL(origin);
	if (url.protocol !== "https:" || url.pathname !== "/" || url.search !== "")
		throw new Error(`relayOrigin ${origin} is not an https origin`);
	return `${url.origin}${RELAY_MCP_PATH}`;
}

export type HarnessFile = Readonly<{
	path: string;
	render(current: string | undefined, url: string): string;
}>;

const jsonWith =
	(rootKey: string, entry: (url: string) => JsonObject) =>
	(current: string | undefined, url: string): string => {
		const existing = asObject(current === undefined ? {} : parseJson(current));
		const document = {
			...existing,
			[rootKey]: {
				...asObject(existing?.[rootKey]),
				[RELAY_MCP_SERVER]: entry(url),
			},
		};
		const indent = current?.match(/^[ \t]+/mu)?.[0] ?? "\t";
		return `${JSON.stringify(document, null, indent)}\n`;
	};

const tomlSection = (url: string) =>
	`[mcp_servers.${RELAY_MCP_SERVER}]\nurl = "${url}"\n`;

function withTomlSection(current: string | undefined, url: string): string {
	const text = current ?? "";
	const header = `[mcp_servers.${RELAY_MCP_SERVER}]`;
	const lines = text.split("\n");
	const start = lines.indexOf(header);
	if (start === -1)
		return `${text.replace(/\n*$/u, "\n")}\n${tomlSection(url)}`;
	let end = start + 1;
	while (end < lines.length && !lines[end]?.startsWith("[")) end += 1;
	while (end > start + 1 && lines[end - 1] === "") end -= 1;
	return [
		...lines.slice(0, start),
		...tomlSection(url).trimEnd().split("\n"),
		...lines.slice(end),
	].join("\n");
}

export const HARNESS_FILES: readonly HarnessFile[] = [
	{
		path: ".mcp.json",
		render: jsonWith("mcpServers", (url) => ({ type: "http", url })),
	},
	{
		path: ".cursor/mcp.json",
		render: jsonWith("mcpServers", (url) => ({ url })),
	},
	{
		path: ".vscode/mcp.json",
		render: jsonWith("servers", (url) => ({ type: "http", url })),
	},
	{ path: ".codex/config.toml", render: withTomlSection },
];

export function staleHarnessFiles(
	root: string,
	write: boolean,
): readonly string[] {
	const url = relayMcpUrl(readFileSync(join(root, ".hobo/ci.json"), "utf8"));
	const stale: string[] = [];
	for (const file of HARNESS_FILES) {
		const target = join(root, file.path);
		const current = existsSync(target)
			? readFileSync(target, "utf8")
			: undefined;
		const expected = file.render(current, url);
		if (current === expected) continue;
		stale.push(file.path);
		if (!write) continue;
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, expected);
	}
	return stale;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	const check = process.argv.includes("--check");
	const stale = staleHarnessFiles(process.cwd(), !check);
	if (check && stale.length > 0) {
		console.error(
			`harness MCP configs do not point ${RELAY_MCP_SERVER} at the relay in .hobo/ci.json: ${stale.join(", ")}; run node scripts/ci/harness-mcp.mts`,
		);
		process.exitCode = 1;
	} else
		console.log(
			stale.length === 0
				? "harness MCP configs are current"
				: `updated ${stale.join(", ")}`,
		);
}
