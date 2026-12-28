import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../apps/", import.meta.url));

export function appContext(app: string) {
	if (
		!readdirSync(root, { withFileTypes: true }).some(
			(entry) => entry.isDirectory() && entry.name === app,
		)
	)
		throw new Error("Unknown application");
	const read = (file: string) => readFileSync(join(root, app, file), "utf8");
	const description = read("mcp/description.md").trim();
	const instruction = read("acp/instructions.md").trim();
	if (!description || !instruction) throw new Error("Incomplete agent context");
	const resource = {
		name: `hobo-${app}`,
		uri: `hobo://apps/${app}/README.md`,
		description,
		mimeType: "text/markdown",
	};
	function readResource(uri: string) {
		if (uri !== resource.uri) throw new Error("Unknown application resource");
		return {
			contents: [{ uri, mimeType: resource.mimeType, text: read("README.md") }],
		};
	}
	return {
		listResources: () => ({ resources: [resource] }),
		readResource,
		prompt: () => [
			{ type: "text" as const, text: instruction },
			{
				type: "resource" as const,
				resource: readResource(resource.uri).contents[0],
			},
		],
	};
}

if (import.meta.main) {
	const [app, method, uri] = process.argv.slice(2);
	if (!app) throw new Error("Expected an application name");
	const context = appContext(app);
	function result() {
		switch (method) {
			case "resources/list":
				return context.listResources();
			case "resources/read":
				return context.readResource(uri ?? "");
			case "session/prompt":
				return context.prompt();
			default:
				throw new Error("Unsupported context operation");
		}
	}
	process.stdout.write(`${JSON.stringify(result())}\n`);
}
