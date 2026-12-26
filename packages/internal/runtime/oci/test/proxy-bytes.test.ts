import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { must } from "@hobo/core/total-access";
import { expect, it, onTestFinished } from "vitest";
import { createOciRuntimeHost } from "../src/host.js";
import { createKubectlKubernetesClient } from "../src/kubernetes-client.js";
import { reapStandIns, standInPreamble } from "./stand-in-children.js";

const UPSTREAM = `
const http = require("node:http");
const argv = process.argv.slice(2);
if (argv[0] !== "port-forward") {
	process.stdout.write(argv[0] === "version" ? '{"clientVersion":{"gitVersion":"v1.31.0"}}' : "ok");
	process.exit(0);
}
const port = Number(argv.at(-1).split(":")[0]);
http.createServer((req, res) => {
	const chunks = [];
	req.on("data", (chunk) => chunks.push(chunk));
	req.on("end", () => {
		const status = Number(req.url.slice(1));
		res.writeHead(status, [
			["set-cookie", "a=1"],
			["set-cookie", "b=2"],
			["etag", '"v1"'],
			["content-type", req.headers["content-type"] ?? "text/plain"],
			...(status === 303 ? [["location", "/elsewhere"]] : []),
		].flat());
		res.end(status === 200 ? Buffer.concat(chunks) : undefined);
	});
}).listen(port, "127.0.0.1", () => process.stdout.write("Forwarding from 127.0.0.1:" + port + " -> 8080\\n"));
`;

async function proxied() {
	const dir = mkdtempSync(join(tmpdir(), "hobo-oci-bytes-"));
	const kubectlBin = join(dir, "kubectl");
	writeFileSync(
		kubectlBin,
		["#!/usr/bin/env node", ...standInPreamble(dir), UPSTREAM].join("\n"),
		{ mode: 0o755 },
	);
	const served = await createOciRuntimeHost({
		kubernetes: createKubectlKubernetesClient({
			kubectlBin,
			env: { PATH: process.env.PATH ?? "" },
		}),
		containerDependencies: [{ resourceName: "api", image: "api:1" }],
	}).servePrivate({ hoboHome: dir, projectDir: dir, privateComponents: [] });
	onTestFinished(async () => {
		await served.close();
		expect(await reapStandIns([dir])).toEqual([]);
		rmSync(dir, { recursive: true, force: true });
	});
	return must(served.handlers.get("api"));
}

it("carries binary uploads and responses unchanged", async () => {
	const api = await proxied();
	const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
	const response = await api(
		new Request("http://mesh/200", {
			method: "POST",
			headers: { "content-type": "application/octet-stream" },
			body: bytes,
		}),
	);
	expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
	expect(response.headers.get("content-type")).toBe("application/octet-stream");
});

it("does not rewrite JSON on its way through", async () => {
	const api = await proxied();
	const body = '{ "id": 9007199254740993 }';
	const response = await api(
		new Request("http://mesh/200", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body,
		}),
	);
	expect(await response.text()).toBe(body);
});

it.each([204, 205, 303, 304])(
	"passes %i through with its headers",
	async (status) => {
		const api = await proxied();
		const response = await api(new Request(`http://mesh/${status}`));
		expect(response.status).toBe(status);
		expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
		expect(response.headers.get("etag")).toBe('"v1"');
		expect(response.headers.get("location")).toBe(
			status === 303 ? "/elsewhere" : null,
		);
	},
);
