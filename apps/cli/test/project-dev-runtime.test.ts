import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveProjectDevRuntime } from "../src/platform/compose.js";

const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

async function project(resources?: string) {
	const dir = await mkdtemp(join(tmpdir(), "hobo-dev-runtime-"));
	dirs.push(dir);
	if (resources !== undefined) {
		await mkdir(join(dir, "src"));
		await writeFile(
			join(dir, "src", "bindle.mjs"),
			`import { bindle } from ${JSON.stringify(import.meta.resolve("@hobo/bindles"))};
export default bindle("dev-app", (b) => (${resources}));
`,
		);
	}
	return resolveProjectDevRuntime(dir);
}

const echo = `() => async (request) => new Response(
	[request.method, new URL(request.url).pathname, request.headers.get("x-probe"), await request.text()].join(" "),
	{ status: 201, headers: { "x-served": "project" } },
)`;

it("serves the project's own handler", async () => {
	const runtime = await project(`{ jobs: b.queue(), api: b.api(${echo}) }`);
	expect(runtime.plan.component.id).toBe("dev-app");
	const [handlers] = Object.values(runtime.plan.component.exports);
	const handle = handlers?.handle;
	expect(
		await handle?.({
			method: "POST",
			path: "/orders",
			headers: [["x-probe", "yes"], ["malformed"], "ignored"],
			body: "payload",
		}),
	).toMatchObject({
		status: 201,
		body: "POST /orders yes payload",
		headers: expect.arrayContaining([["x-served", "project"]]),
	});
	expect(await handle?.({})).toMatchObject({ body: "GET /  " });
	await expect(handle?.("GET /")).rejects.toThrow("incoming http request");
});

it.each([
	["no Bindle source", undefined],
	["nothing that answers requests", "{ jobs: b.queue() }"],
])("falls back to the bundled guest with %s", async (_name, resources) => {
	const runtime = await project(resources);
	expect(runtime.plan.component.id).not.toBe("dev-app");
	expect(runtime.readEvents()).toEqual([]);
});
