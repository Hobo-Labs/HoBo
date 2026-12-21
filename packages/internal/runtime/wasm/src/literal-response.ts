import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { isJsonString } from "./json.js";

const LITERAL_HANDLERS = [
	/^(?:export default|export const app=)\{(?:async )?fetch\((?:request|req)?\)\{return new Response\((.*)\)\}\};$/u,
	/^(?:export default|export const app=)\{fetch:(?:async)?\(\)=>new Response\((.*)\)\};$/u,
	/^export const (?:handler|fetch)=(?:async)?\(\)=>new Response\((.*)\);$/u,
	/^export default (?:async )?function(?: handler| fetch)?\((?:request|req)?\)\{return new Response\((.*)\)\}$/u,
];

export async function literalResponse(
	path: string,
): Promise<string | undefined> {
	const extension = extname(path);
	if (![".ts", ".mts", ".js", ".mjs"].includes(extension)) return;
	const source = await readFile(path, "utf8");
	if (
		source.length > 32768 ||
		!/^\s*export (?:default|const )/u.test(source) ||
		!/new Response\(\s*["']/u.test(source)
	)
		return;
	const { transform } = await import("esbuild");
	const { code } = await transform(source, {
		loader: extension.endsWith("ts") ? "ts" : "js",
		charset: "utf8",
		minifyWhitespace: true,
	});
	for (const pattern of LITERAL_HANDLERS) {
		const literal = pattern.exec(code.trim())?.[1];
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
  (data (i32.const 208) "${body}")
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
    (call $flush (local.get $stream) (i32.const 208) (i32.const ${bytes.length}) (i32.const 0))
    (call $dropStream (local.get $stream))
    (call $check)
    (call $finish (local.get $bodyHandle) (i32.const 0) (i32.const 0) (i32.const 0))
    (call $check)))`;
}

const JCO = "@bytecodealliance/jco";
export async function compileResponse(wat: string, witPath: string) {
	const jco: typeof import("@bytecodealliance/jco") = await import(JCO);
	const binary = await jco.parse(wat);
	return jco.componentNew(
		await jco.componentEmbed({ binary, witPath, world: "proxy" }),
	);
}
