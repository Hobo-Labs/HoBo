import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServePrivateContext } from "@hobo/core";
import { afterAll, expect, it } from "vitest";
import {
	createWasmRuntimeHost,
	type WasmRuntimeHostOptions,
} from "../src/index.js";

const hoboHome = mkdtempSync(join(tmpdir(), "hobo-wasm-pact-"));
afterAll(() => rmSync(hoboHome, { recursive: true, force: true }));

type ServeRequest = Pick<WasmRuntimeHostOptions, "wasmDependencies"> &
	Pick<ServePrivateContext, "privateComponents">;
type Request = { method: string; path: string; body: ServeRequest };
type Interaction = {
	readonly description: string;
	readonly request: Request;
	readonly response: { readonly status: number; readonly body: object };
};
const pact: { readonly interactions: readonly Interaction[] } = JSON.parse(
	readFileSync(
		new URL("../contracts/runtime-wasm-host.pact.json", import.meta.url),
		"utf8",
	),
);

async function serve({
	wasmDependencies = [],
	privateComponents,
}: ServeRequest) {
	try {
		const { close, ...served } = await createWasmRuntimeHost({
			wasmDependencies,
		}).servePrivate({ hoboHome, projectDir: hoboHome, privateComponents });
		await close();
		return { status: 200, body: served };
	} catch (cause) {
		if (!(cause instanceof Error)) throw cause;
		return { status: 422, body: { message: cause.message } };
	}
}

async function answer({ method, path, body }: Request) {
	switch (`${method} ${path}`) {
		case "POST /runtime-host/ensure":
			return {
				status: 200,
				body: await createWasmRuntimeHost().ensure({ hoboHome }),
			};
		case "POST /runtime-host/serve-private":
			return serve(body);
		default:
			throw new Error(`no route for ${method} ${path}`);
	}
}

it.each(pact.interactions)(
	"$description",
	async ({ request, response }) => {
		expect(await answer(request)).toMatchObject(response);
	},
	180_000,
);
