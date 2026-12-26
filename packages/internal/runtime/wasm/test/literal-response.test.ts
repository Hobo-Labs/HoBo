import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { literalResponse } from "../src/literal-response.js";
import {
	bootWasmtimeSandbox,
	ensureWasmtimeBinary,
	preparePrivateWasmComponent,
} from "../src/sandbox.js";
import { testToolsHome } from "./wasmtime-global-setup.js";

const projectDir = await mkdtemp(join(tmpdir(), "hobo-literal-"));
const options = {
	projectDir,
	hoboHome: join(projectDir, "home"),
	resourceName: "api",
};
const entry = join(projectDir, "src", "api.ts");
await mkdir(join(projectDir, "src"));
afterAll(() => rm(projectDir, { recursive: true, force: true }));

it.each([
	'export default (request: Request) => new Response("ok");',
	'export default async () => new Response("ok");',
	'export const app = (req: Request) => new Response("ok");',
	'export const fetch = async (request: Request) => new Response("ok");',
	'export default {fetch: async req => new Response("ok")};',
	'export const app = {fetch: () => new Response("ok")};',
	'export const handler = async () => new Response("ok");',
	'export default function fetch(req: Request){return new Response("ok")}',
	'export async function handler(request: Request) {return new Response("ok")}',
	'export function fetch() {return new Response("ok")}',
	'export function app(req: Request) {return new Response("ok")}',
	'export const fetch = (req: Request) => {return new Response("ok")};',
	'export default {fetch: async () => {return new Response("ok")}}',
	'export default { async fetch(request:Request) {return new Response("ok")} }',
])("recognizes a literal service in %s", async (source) => {
	await writeFile(entry, source);
	expect(await literalResponse(entry)).toBe("ok");
});

it.each([
	'export default Response => new Response("ok");',
	'export function other() {return new Response("ok")}',
	'export function handler(Response) {return new Response("ok")}',
	'export function fetch() {return new Response("ok")} init();',
	'export const app = req => {log(req); return new Response("ok")};',
	'export default {fetch: () => {return\n new Response("ok")}}',
	'export default req => new Response("ok"); import { init } from "./setup";',
	'export const fetch = req => new Response("ok" + req.url);',
	'export default (req = setup()) => new Response("ok");',
	"export default {fetch(req){return new Response(req.url)}}",
	'export default {fetch(){return new Response("ok",{status:201})}}',
	'export default {fetch(){return new Response("ok"+process.env.REGION)}}',
	'export default {fetch(){return new Response("ok")}}; globalThis.start()',
	'export default {fetch(){return\n new Response("ok")}}',
	'export default {fetch(Response){return new Response("ok")}}',
	'export default {fetch(){return new Response("ok")}}; import "./setup";',
	'export default {fetch(){return new Response("ok"); throw new Error("error")}}',
])("retains JS semantics in %s", async (source) => {
	await writeFile(entry, source);
	expect(await literalResponse(entry)).toBeUndefined();
});

it("respects an explicit compiler", async () => {
	await writeFile(entry, 'export default {fetch(){return new Response("ok")}}');
	const jcoBin = join(projectDir, "compiler.mjs");
	await writeFile(
		jcoBin,
		`import {writeFileSync} from "node:fs";
 writeFileSync(process.argv.find(s=>s.startsWith("--out=")).slice(6),"custom");`,
	);
	const result = await preparePrivateWasmComponent({ ...options, jcoBin });
	expect(await readFile(result.wasmPath, "utf8")).toBe("custom");
});

it("serves UTF-8 text through the real proxy, reuses the artifact and invalidates changed bodies", async () => {
	const wasmtime = await ensureWasmtimeBinary({ hoboHome: testToolsHome() });
	const text = `${"x".repeat(4095)}🌍\\lines\n`;
	await writeFile(
		entry,
		`export default (request: Request) => new Response(${JSON.stringify(text)})`,
	);
	const result = await preparePrivateWasmComponent(options);
	expect((await stat(result.wasmPath)).size).toBeLessThan(16384);
	const cached = await preparePrivateWasmComponent(options);
	expect(cached.wasmPath).toBe(result.wasmPath);
	const sandbox = await bootWasmtimeSandbox({
		...options,
		wasmPath: result.wasmPath,
		wasmtimeBin: wasmtime.binPath,
	});
	try {
		for (const method of ["GET", "POST", "HEAD", "OPTIONS"]) {
			const response = await sandbox.invoke(
				new Request("http://local/path?q=1", {
					method,
					...(method === "POST" ? { body: "ignored" } : undefined),
				}),
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe(
				"text/plain;charset=UTF-8",
			);
			expect(response.headers.get("content-length")).toBe(
				String(Buffer.byteLength(text)),
			);
			expect(await response.text()).toBe(method === "HEAD" ? "" : text);
		}
	} finally {
		await sandbox.terminate();
	}
	await writeFile(entry, 'export default {fetch(){return new Response("")}}');
	const changed = await preparePrivateWasmComponent(options);
	expect(changed.wasmPath).not.toBe(result.wasmPath);
}, 120000);
