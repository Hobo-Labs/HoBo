import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { build } from "esbuild";
import type { SupabaseConnection } from "./supabase-tracker.js";

export class PortInUse extends Error {}

export async function servePage(port: number) {
	const [html, bundle] = await Promise.all([
		readFile(path.join(import.meta.dirname, "index.html")),
		build({
			entryPoints: [path.join(import.meta.dirname, "page.ts")],
			bundle: true,
			format: "esm",
			platform: "browser",
			target: "es2022",
			write: false,
		}),
	]);
	const [script] = bundle.outputFiles;
	if (!script) throw new Error("The page script was not built.");
	const files = new Map([
		["/", { type: "text/html; charset=utf-8", body: html }],
		["/page.js", { type: "text/javascript", body: script.contents }],
	]);
	const server = createServer((request, response) => {
		const file = files.get(request.url ?? "");
		if (!file || request.method !== "GET") {
			response.writeHead(404).end();
			return;
		}
		response
			.writeHead(200, {
				"content-type": file.type,
				"cache-control": "no-store",
			})
			.end(file.body);
	});
	server.listen(port, "127.0.0.1");
	await once(server, "listening").catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "EADDRINUSE") throw error;
		throw new PortInUse(
			`Port ${port} is already in use. If the issue tracker is running there, keep using it or stop it first.`,
		);
	});
	const address = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${address.port}/`,
		connect(connection: SupabaseConnection) {
			files.set("/backend.json", {
				type: "application/json",
				body: Buffer.from(JSON.stringify(connection)),
			});
		},
		async [Symbol.asyncDispose]() {
			server.closeAllConnections();
			server.close();
			await once(server, "close");
		},
	};
}
