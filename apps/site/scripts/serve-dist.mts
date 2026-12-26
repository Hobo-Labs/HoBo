import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { extname, join, resolve } from "node:path";
import { PathEscapeError, resolveInside } from "@hobo/core/contained-path";
import { guardLoopbackRequests } from "@hobo/core/loopback";

interface MimeByExt {
	readonly [ext: string]: string;
}
const TYPES: MimeByExt = {
	".html": "text/html",
	".css": "text/css",
	".js": "text/javascript",
	".mjs": "text/javascript",
	".json": "application/json",
	".wasm": "application/wasm",
	".png": "image/png",
	".svg": "image/svg+xml",
	".woff2": "font/woff2",
	".txt": "text/plain",
	".md": "text/markdown",
};

function distFile(dist: string, relative: string): string | undefined {
	const inside = relative.replace(/^\/+/u, "");
	if (inside === "") return resolve(dist);
	try {
		return resolveInside(dist, inside);
	} catch (error) {
		if (error instanceof PathEscapeError) return undefined;
		throw error;
	}
}

export function serve(dist: string, port: number): Promise<http.Server> {
	const server = http.createServer(
		guardLoopbackRequests((req, res) => {
			const url = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
			let path = url.startsWith("/HoBo") ? url.slice("/HoBo".length) : url;
			if (path === "" || path.endsWith("/")) path += "index.html";
			let file = distFile(dist, path);
			const index = distFile(dist, `${path}/index.html`);
			if (
				file !== undefined &&
				!existsSync(file) &&
				index !== undefined &&
				existsSync(index)
			)
				file = index;
			if (file === undefined || !existsSync(file)) {
				res.writeHead(404, { "content-type": "text/html" });
				res.end(
					existsSync(join(dist, "404.html"))
						? readFileSync(join(dist, "404.html"))
						: "not found",
				);
				return;
			}
			res.writeHead(200, {
				"content-type": TYPES[extname(file)] ?? "application/octet-stream",
			});
			res.end(readFileSync(file));
		}),
	);
	return new Promise((ok) =>
		server.listen(port, "127.0.0.1", () => ok(server)),
	);
}
