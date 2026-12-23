import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [root = "", port = ""] = process.argv.slice(2);
const { active } = JSON.parse(
	await readFile(join(root, "active.json"), "utf8"),
);
const { version, status } = await import(pathToFileURL(active.entry).href);

createServer((request, response) => {
	if (request.url === "/healthz") {
		response.writeHead(status, { "x-hobo-build": active.build }).end();
		return;
	}
	response.writeHead(200, { "content-type": "application/json" });
	response.end(JSON.stringify({ version, pid: process.pid }));
}).listen(Number(port), "127.0.0.1");
