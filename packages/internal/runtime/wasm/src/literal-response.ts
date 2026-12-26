import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { isJsonString } from "./json.js";

const LITERAL_HANDLERS = [
	/^(?:export default|export const app=)\{(?:async )?fetch\((?:request|req)?\)(\{.*\})\};$/u,
	/^(?:export default|export const app=)\{fetch:(?:(?:async)?\(\)|(?:async )?(?:req|request))=>(.*)\};$/u,
	/^export (?:default ?|const (?:app|handler|fetch)=)(?:(?:async)?\(\)|(?:async )?(?:req|request))=>(.*);$/u,
	/^export (?:default (?:async )?function|(?:default )?(?:async )?function (?:app|handler|fetch))\((?:request|req)?\)(\{.*\})$/u,
];

export async function literalResponse(
	path: string,
): Promise<string | undefined> {
	const extension = extname(path);
	if (![".ts", ".mts", ".js", ".mjs"].includes(extension)) return;
	const source = await readFile(path, "utf8");
	if (
		source.length > 32768 ||
		!/^\s*export (?:default|const |(?:async )?function )/u.test(source) ||
		!/new Response\(\s*["']/u.test(source)
	)
		return;
	const { transform } = await import("esbuild");
	const { code } = await transform(source, {
		loader: extension.endsWith("ts") ? "ts" : "js",
		charset: "utf8",
		minifyWhitespace: true,
		tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
	});
	for (const pattern of LITERAL_HANDLERS) {
		const body = pattern.exec(code.trim())?.[1];
		if (!body) continue;
		const expression = /^\{return (.*)\}$/u.exec(body)?.[1] ?? body;
		const literal = /^new Response\((.*)\)$/u.exec(expression)?.[1];
		if (!literal) continue;
		try {
			const value: unknown = JSON.parse(literal);
			if (isJsonString(value) && Buffer.byteLength(value) <= 32768)
				return value;
		} catch {
			return;
		}
	}
}

const BODY_OFFSET = 208;
const MAX_BLOCKING_WRITE = 4096;

function writeResponseBody(length: number): string {
	const writes: string[] = [];
	for (let offset = 0; offset < length; offset += MAX_BLOCKING_WRITE) {
		const size = Math.min(MAX_BLOCKING_WRITE, length - offset);
		writes.push(`(call $flush (local.get $stream) (i32.const ${BODY_OFFSET + offset}) (i32.const ${size}) (i32.const 0))
    (call $check)`);
	}
	return writes.join("\n    ");
}

export function responseModule(text: string) {
	const bytes = Buffer.from(text);
	const body = bytes.toString("hex").replace(/../gu, "\\$&");
	return `(module
  (import "cm32p2|wasi:http/types@0.2" "[constructor]fields" (func $fields (result i32)))
  (import "cm32p2|wasi:http/types@0.2" "[method]fields.append" (func $append (param i32 i32 i32 i32 i32 i32)))
  (import "cm32p2|wasi:http/types@0.2" "[static]response-outparam.set" (func $set (param i32 i32 i32 i32 i64 i32 i32 i32 i32)))
  (import "cm32p2|wasi:http/types@0.2" "[constructor]outgoing-response" (func $response (param i32) (result i32)))
  (import "cm32p2|wasi:http/types@0.2" "[method]outgoing-response.body" (func $body (param i32 i32)))
  (import "cm32p2|wasi:http/types@0.2" "[method]outgoing-body.write" (func $write (param i32 i32)))
  (import "cm32p2|wasi:http/types@0.2" "[static]outgoing-body.finish" (func $finish (param i32 i32 i32 i32)))
  (import "cm32p2|wasi:http/types@0.2" "incoming-request_drop" (func $drop (param i32)))
  (import "cm32p2|wasi:io/streams@0.2" "[method]output-stream.blocking-write-and-flush" (func $flush (param i32 i32 i32 i32)))
  (import "cm32p2|wasi:io/streams@0.2" "output-stream_drop" (func $dropStream (param i32)))
  (memory (export "cm32p2_memory") 1)
  (func (export "cm32p2_realloc") (param i32 i32 i32 i32) (result i32) unreachable)
  (data (i32.const 128) "content-type")
  (data (i32.const 144) "text/plain;charset=UTF-8")
  (data (i32.const 176) "content-length")
  (data (i32.const 192) "${bytes.length}")
  (data (i32.const ${BODY_OFFSET}) "${body}")
  (func $check (if (i32.load8_u (i32.const 0)) (then unreachable)))
  (func (export "cm32p2|wasi:http/incoming-handler@0.2|handle") (param $request i32) (param $out i32)
    (local $res i32) (local $bodyHandle i32) (local $stream i32) (local $headers i32)
    (call $drop (local.get $request))
    (local.set $headers (call $fields))
    (call $append (local.get $headers) (i32.const 128) (i32.const 12) (i32.const 144) (i32.const 24) (i32.const 0))
    (call $check)
    (call $append (local.get $headers) (i32.const 176) (i32.const 14) (i32.const 192) (i32.const ${String(bytes.length).length}) (i32.const 0))
    (call $check)
    (local.set $res (call $response (local.get $headers)))
    (call $body (local.get $res) (i32.const 0))
    (call $check)
    (local.set $bodyHandle (i32.load (i32.const 4)))
    (call $set (local.get $out) (i32.const 0) (local.get $res) (i32.const 0) (i64.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0))
    (call $write (local.get $bodyHandle) (i32.const 0))
    (call $check)
    (local.set $stream (i32.load (i32.const 4)))
    ${writeResponseBody(bytes.length)}
    (call $dropStream (local.get $stream))
    (call $finish (local.get $bodyHandle) (i32.const 0) (i32.const 0) (i32.const 0))
    (call $check)))`;
}

export async function compileResponse(wat: string, witPath: string) {
	const jco = await import("@bytecodealliance/jco");
	const binary = await jco.parse(wat);
	return jco.componentNew(
		await jco.componentEmbed({ binary, witPath, world: "proxy" }),
	);
}
