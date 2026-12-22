import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { transpileBytes, writeFiles } from "@bytecodealliance/jco-transpile";
import { parseSourceDateEpoch } from "@hobo/runtime-componentize";
import { expect, it, vi } from "vitest";
import { componentizeResolverReal } from "../src/build/index.js";
import { WASI_HTTP_OUTGOING } from "../src/wit.js";

const source = `import {send} from "wasi:http/outgoing-handler@0.2.0";
import {log,authorizedFetch} from "hobo:resolver/host@0.1.0";
export const resolver = {
 describe() {
  log("info","wasi:http/outgoing-handler@0.2.0");
  const request = {method:"GET",url:"https://example.invalid",headers:[]};
  const direct = send({...request,body:new Uint8Array()});
  const authorized = authorizedFetch({...request,body:""},"fixture");
  return {componentId:"test",version:direct.status+"."+authorized.status,classes:[]};
 },
 reconcile(){}, read(){}, delete(){}, instances(){return []}
};`;

it("links both resolver egress calls through the host without ambient WASI", async () => {
	const sourceRoot = await mkdtemp(join(tmpdir(), "resolver-guest-"));
	try {
		await writeFile(join(sourceRoot, "guest.ts"), source);
		const bytes = await componentizeResolverReal({
			sourceRoot,
			entry: "guest.ts",
			sourceDateEpoch: parseSourceDateEpoch("2026-01-01T00:00:00Z"),
			witSource: await readFile(
				new URL("../wit/resolver.wit", import.meta.url),
				"utf8",
			),
		});
		const { files, imports } = await transpileBytes(bytes, {
			name: "guest",
			instantiation: "async",
			wasiShim: false,
		});
		expect(imports.sort()).toEqual([
			"hobo:resolver/host",
			"wasi:http/outgoing-handler",
		]);
		await writeFiles(files, { baseDir: sourceRoot });
		const { instantiate } = await import(
			pathToFileURL(join(sourceRoot, "guest.js")).href
		);
		const log = vi.fn();
		const authorizedFetch = vi.fn(() => ({
			status: 201,
			headers: [],
			body: "",
		}));
		const send = vi.fn(() => ({
			status: 204,
			headers: [],
			body: new Uint8Array(),
		}));
		const { resolver } = await instantiate(
			async (name: string) =>
				WebAssembly.compile(await readFile(join(sourceRoot, name))),
			{
				"hobo:resolver/host": { log, authorizedFetch },
				"wasi:http/outgoing-handler": { send },
			},
		);
		expect(resolver.describe()).toEqual({
			componentId: "test",
			version: "204.201",
			classes: [],
		});
		expect(log).toHaveBeenCalledWith("info", WASI_HTTP_OUTGOING);
		expect(send).toHaveBeenCalledOnce();
		expect(authorizedFetch).toHaveBeenCalledWith(
			expect.objectContaining({ method: "GET" }),
			"fixture",
		);
	} finally {
		await rm(sourceRoot, { recursive: true, force: true });
	}
}, 60_000);
