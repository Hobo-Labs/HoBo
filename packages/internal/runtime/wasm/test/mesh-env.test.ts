import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { meshEnvFrom } from "../src/mesh-env.js";
import {
	bootWasmtimeSandbox,
	bundleAppModuleAsWasiHttpGuest,
	componentizePrivateGuest,
	ensureWasmtimeBinary,
	type WasmtimeSandbox,
} from "../src/sandbox.js";
import { testToolsHome } from "./wasmtime-global-setup.js";

const meshHeaders = {
	"x-hobo-env-api_key": "minted",
	"x-hobo-bindle-env": JSON.stringify({ REGION: "eu", COUNT: 3 }),
};

function envAt(authority: string): Readonly<Record<string, string>> {
	return meshEnvFrom(
		new Request(`http://${authority}/path`, { headers: meshHeaders }),
	);
}

describe("meshEnvFrom", () => {
	it.each([
		"127.0.0.1:4100",
		"127.8.9.10:65535",
		"localhost:4100",
		"[::1]:4100",
	])("applies the mesh env on the loopback authority %s", (authority) => {
		expect(envAt(authority)).toEqual({
			API_KEY: "minted",
			api_key: "minted",
			REGION: "eu",
		});
	});

	it.each([
		"evil.test:4100",
		"127.0.0.1.evil.test:4100",
		"localhost.evil.test:4100",
		"10.0.0.1:4100",
		"[::2]:4100",
		"localhost",
		"127.0.0.1",
	])("applies nothing on the authority %s", (authority) => {
		expect(envAt(authority)).toEqual({});
	});

	it("ignores a bindle env that is not a JSON object", () => {
		const env = meshEnvFrom(
			new Request("http://127.0.0.1:4100/", {
				headers: { "x-hobo-bindle-env": "[1,2]" },
			}),
		);
		expect(env).toEqual({});
	});
});

describe("a wasm guest serving mesh env", () => {
	let dir = "";
	let sandbox: WasmtimeSandbox | undefined;
	let port = 0;

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "hobo-wasm-mesh-env-"));
		const app = join(dir, "app");
		mkdirSync(app);
		writeFileSync(
			join(app, "app.mjs"),
			"export default { fetch: () => new Response(JSON.stringify(globalThis.process.env)) };\n",
		);
		const guest = join(dir, "guest.mjs");
		await bundleAppModuleAsWasiHttpGuest({
			projectDir: app,
			resourceName: "mesh-env",
			appModulePath: join(app, "app.mjs"),
			outPath: guest,
		});
		const wasmtime = await ensureWasmtimeBinary({ hoboHome: testToolsHome() });
		const component = await componentizePrivateGuest({
			resourceName: "mesh-env",
			guestSourcePath: guest,
			hoboHome: join(dir, "home"),
		});
		sandbox = await bootWasmtimeSandbox({
			resourceName: "mesh-env",
			wasmPath: component.wasmPath,
			wasmtimeBin: wasmtime.binPath,
		});
		port = Number(new URL(sandbox.loopbackUrl).port);
	}, 240_000);

	afterAll(async () => {
		await sandbox?.terminate();
		rmSync(dir, { recursive: true, force: true });
	});

	function sendWithHost(host: string): Promise<string> {
		return new Promise((resolve, reject) => {
			const outgoing = httpRequest(
				{
					host: "127.0.0.1",
					port,
					path: "/",
					headers: { ...meshHeaders, host },
				},
				(response) => {
					let body = "";
					response.on("data", (chunk: Buffer) => {
						body += chunk.toString("utf8");
					});
					response.on("end", () => resolve(body));
				},
			);
			outgoing.on("error", reject);
			outgoing.end();
		});
	}

	it("refuses mesh env sent under a rebinding host name", async () => {
		expect(JSON.parse(await sendWithHost(`evil.test:${port}`))).toEqual({});
	});

	it("applies mesh env forwarded by the host's own hop", async () => {
		if (sandbox === undefined) throw new Error("sandbox did not boot");
		const response = await sandbox.invoke(
			new Request("http://public.example/", { headers: meshHeaders }),
		);
		expect(JSON.parse(await response.text())).toMatchObject({
			API_KEY: "minted",
			REGION: "eu",
		});
	});
});
