import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { it } from "node:test";
import { appContext } from "../agent/app-context.mts";
import { readsLiveTree } from "../lib/live-tree.mts";

readsLiveTree(
	"apps/*/README.md",
	"apps/*/acp/instructions.md",
	"apps/*/mcp/description.md",
);

const root = new URL("../../apps/", import.meta.url);
for (const entry of readdirSync(root, { withFileTypes: true })) {
	if (!entry.isDirectory()) continue;
	const app = entry.name;
	if (
		!["mcp/description.md", "acp/instructions.md"].some((file) =>
			existsSync(new URL(`${app}/${file}`, root)),
		)
	)
		continue;
	it(`${app} exposes the same read-only context to MCP and ACP`, () => {
		const context = appContext(app);
		const [resource] = context.listResources().resources;
		assert.ok(resource);
		assert.equal(resource.uri, `hobo://apps/${app}/README.md`);
		const [content] = context.readResource(resource.uri).contents;
		assert.equal(
			content?.text,
			readFileSync(new URL(`${app}/README.md`, root), "utf8"),
		);
		const [instruction, embedded] = context.prompt();
		assert.equal(instruction?.type, "text");
		assert.deepEqual(embedded, { type: "resource", resource: content });
		assert.throws(
			() => context.readResource("file:///etc/hosts"),
			/Unknown application resource/u,
		);
	});
}
it("rejects application paths", () => {
	assert.throws(() => appContext("../scripts"), /Unknown application/u);
});
