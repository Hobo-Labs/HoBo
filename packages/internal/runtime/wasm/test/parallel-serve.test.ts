import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { bootWasmtimeSandbox, createWasmRuntimeHost } from "../src/index.js";

const root = await mkdtemp(join(tmpdir(), "hobo-serve-"));
const wasmtimeBin = join(root, "wasmtime");
const runtime = `#!/usr/bin/env node
const {createServer} = require("node:http");
if(process.argv.includes("--version")) {
 console.log("wasmtime 46.0.1");
 process.exit(0);
}
const name = process.argv.at(-1);
if(name==="invalid"){console.error("invalid component");process.exit(1);}
const addr=process.argv[process.argv.indexOf("--addr")+1];
let count=0;
const server=createServer((req,res)=>res.end(JSON.stringify({count:++count,name,args:process.argv.slice(2)})));
server.listen(Number(addr.split(":")[1]),"127.0.0.1",()=>{
 process.stderr.write("Serving HTTP on http://127.");
 setTimeout(()=>process.stderr.write("0.0.1:"+server.address().port+"/\\n"),name==="first"?50:0);
});`;

const context = {
	projectDir: root,
	hoboHome: root,
	env: { HOBO_WASMTIME_BIN: wasmtimeBin },
	privateComponents: ["first", "second"].map((resourceName) => ({
		resourceName,
		wasmPath: resourceName,
		projectDir: root,
	})),
};
await writeFile(wasmtimeBin, runtime, { mode: 0o755 });
afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

it.each([
	["winch", undefined, true],
	["winch", "cranelift", false],
	[undefined, undefined, false],
] as const)(
	"uses the host compiler setting %s with override %s",
	async (setting, override, fast) => {
		const host = createWasmRuntimeHost(override ? { compiler: override } : {});
		const result = await host.servePrivate({
			...context,
			env: { ...context.env, HOBO_WASM_COMPILER: setting },
			privateComponents: context.privateComponents.slice(0, 1),
		});
		try {
			const response = await result.handlers.get("first")?.(
				new Request("http://app.example/"),
			);
			const body = await response?.json();
			expect(body.args.includes("-Ccompiler=winch")).toBe(fast);
		} finally {
			await result.close();
		}
	},
);

it("preserves order, isolation and the first request when listeners start out of order", async () => {
	const result = await createWasmRuntimeHost({
		compiler: "winch",
	}).servePrivate(context);
	try {
		expect([...result.handlers.keys()]).toEqual(["first", "second"]);
		expect(result.isolation?.details?.wasmPaths).toEqual(["first", "second"]);
		for (const [name, invoke] of result.handlers) {
			const response = await invoke(new Request("http://app.example/first"));
			expect(await response.json()).toEqual({
				name,
				count: 1,
				args: [
					"serve",
					"--addr",
					"127.0.0.1:0",
					"-Sinherit-network=n",
					"-Sallow-ip-name-lookup=n",
					"-Stcp=n",
					"-Sudp=n",
					"-Ccompiler=winch",
					"--",
					name,
				],
			});
		}
	} finally {
		await result.close?.();
	}
});

it("closes a sibling that finishes after another component failed", async () => {
	const messages: string[] = [];
	await expect(
		createWasmRuntimeHost().servePrivate({
			...context,
			emitProgress: (message) => messages.push(message),
			privateComponents: [
				...context.privateComponents.slice(0, 1),
				{ resourceName: "bad", wasmPath: "invalid", projectDir: root },
			],
		}),
	).rejects.toThrow("invalid component");
	const pid = Number(messages.join("\n").match(/ready pid=(\d+)/u)?.[1]);
	expect(pid).toBeGreaterThan(0);
	expect(() => process.kill(pid, 0)).toThrow();
});

it("rejects an absent executable immediately", async () => {
	await expect(
		bootWasmtimeSandbox({
			wasmtimeBin: join(root, "absent"),
			resourceName: "guest",
			wasmPath: "module",
		}),
	).rejects.toThrow(/ENOENT/u);
});
