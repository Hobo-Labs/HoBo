import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

function transform({
	fileName,
	content,
}: {
	fileName: string;
	content: string;
}) {
	const file = basename(fileName);
	ok(
		basename(dirname(fileName)) === "data-models" &&
			/^[\w-]+\.(cue|proto)$/.test(file),
	);
	if (file.endsWith(".proto")) {
		const module = `../src/_generated/${basename(file, ".proto")}_pb.js`;
		const names = Array.from(
			content.matchAll(/^(?:message|enum)\s+([A-Za-z_]\w*)\b/gm),
			(m) => m[1],
		);
		ok(names.length, file);
		return {
			extension: ".ts",
			text: `export type { ${names.join(", ")} } from "${module}";`,
		};
	}
	const pkg = /^package\s+([A-Za-z_]\w*)\s*$/m.exec(content)?.[1];
	ok(pkg, file);
	const coverage: {
		definitions: readonly { file: string; name: string; supported: boolean }[];
	} = JSON.parse(
		readFileSync(
			join(dirname(fileName), "../src/_generated/cue/coverage.json"),
			"utf8",
		),
	);
	const names = new Set(
		Array.from(content.matchAll(/^#([A-Za-z_]\w*)\s*:/gm), (m) => m[1]),
	);
	const generated = coverage.definitions
		.filter((d) => d.file === file && d.supported)
		.map((d) => d.name);
	for (const name of generated)
		ok(names.has(name), `Missing #${name} in ${file}`);
	ok(generated.length, file);
	return {
		extension: ".ts",
		text: `export type { ${generated.join(", ")} } from "../src/_generated/cue/${pkg}/types.js";`,
	};
}

let buffer: Buffer = Buffer.alloc(0);
for await (const chunk of process.stdin) {
	buffer = Buffer.concat([buffer, chunk]);
	while (true) {
		const header = buffer.indexOf("\r\n\r\n");
		if (header < 0) break;
		const length = Number(
			buffer.toString("ascii", 0, header).match(/Content-Length: (\d+)/i)?.[1],
		);
		ok(Number.isSafeInteger(length) && length > 0);
		const end = header + 4 + length;
		if (buffer.length < end) break;
		const { method, id, params } = JSON.parse(
			buffer.toString("utf8", header + 4, end),
		);
		buffer = buffer.subarray(end);
		if (id === undefined) continue;
		let reply:
			| { result: unknown }
			| { error: { code: number; message: string } };
		try {
			switch (method) {
				case "initialize":
					reply = {
						result: { diagnosticSource: "hobo", positionEncoding: "utf-8" },
					};
					break;
				case "openProject":
					reply = { result: {} };
					break;
				case "closeProject":
					reply = { result: null };
					break;
				case "transform":
					reply = { result: transform(params) };
					break;
				default:
					reply = {
						error: { code: -32601, message: "Unknown mapper request" },
					};
			}
		} catch (error) {
			reply = { error: { code: -32603, message: String(error) } };
		}
		const message = JSON.stringify({ jsonrpc: "2.0", id, ...reply });
		process.stdout.write(
			`Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
		);
	}
}
