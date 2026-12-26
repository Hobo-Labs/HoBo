import assert from "node:assert/strict";
import { createRequire } from "node:module";

for (const adapter of ["hono", "wasp", "convex"] as const) {
	await import(["@hobo-labs", `sdk-${adapter}`].join("/"));
}
const { reactEntrypoint } = await import(["@hobo-labs", "sdk-react"].join("/"));
const { createElement } = createRequire(import.meta.url)("react");
const handle = reactEntrypoint((request: Request) =>
	createElement("p", null, new URL(request.url).pathname),
)();
const response = await handle(new Request("https://example.test/home"));
assert.match(response.headers.get("content-type"), /^text\/html/u);
assert.equal(await response.text(), "<p>/home</p>");
await assert.rejects(
	import(["@hobo-labs", "sdk", "adapters", "react"].join("/")),
	{
		code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
	},
);
console.log("SDK framework adapter packages verified");
