import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execute = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const witRoot = join(root, "..", "wit");
const requireFromWit = createRequire(join(witRoot, "package.json"));
const componentize = requireFromWit.resolve("componentize-qjs");
const jcoTranspile = requireFromWit.resolve("@bytecodealliance/jco-transpile");
const loader = requireFromWit.resolve("tsx");
const socketInterface = "hobo:websocket/sockets@0.1.0";
const handlerInterface = "hobo:websocket/handler@0.1.0";

it("runs asynchronous guest callbacks through the portable WebSocket host", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-websocket-component-"));
	try {
		const witPath = join(witRoot, "wit/deps/hobo-websocket/hobo-websocket.wit");
		const guest = `import { subscribe, send, broadcast } from '${socketInterface}';
export const handler = {
  async onOpen(peer) { const result = await subscribe(peer, 'room'); if (result.tag !== 'committed') return { tag: 'rejected', val: result.val }; await send(peer, { tag: 'text', val: 'ready' }); return { tag: 'handled' }; },
  async onMessage(peer, frame) { const result = await broadcast('room', frame); return result.tag === 'completed' ? { tag: 'handled' } : result.tag === 'unknown' ? { tag: 'unknown' } : { tag: 'rejected', val: result.val }; },
  async onClose() { return { tag: 'handled' }; }
};`;
		const binary = join(directory, "probe.wasm");
		const output = join(directory, "compiled");
		const builder = join(directory, "build.mjs");
		await writeFile(
			builder,
			`import { componentize } from ${JSON.stringify(pathToFileURL(componentize).href)};
import { transpile, writeFiles } from ${JSON.stringify(pathToFileURL(jcoTranspile).href)};
import { writeFile } from 'node:fs/promises';
const built = await componentize({ witPath: ${JSON.stringify(witPath)}, jsSource: ${JSON.stringify(guest)}, world: 'websocket-guest', stubWasi: true });
await writeFile(${JSON.stringify(binary)}, built.component);
const operations = ['limits', 'connect', 'send', 'subscribe', 'unsubscribe', 'broadcast', 'close'];
const callbacks = ['on-open', 'on-message', 'on-close'];
const result = await transpile(${JSON.stringify(binary)}, { name: 'probe', instantiation: 'async', asyncMode: 'jspi', asyncImports: operations.map(op => ${JSON.stringify(socketInterface)} + '#' + op), asyncExports: callbacks.map(op => ${JSON.stringify(handlerInterface)} + '#' + op), wasiShim: false });
await writeFiles(result.files, { baseDir: ${JSON.stringify(output)} });
`,
		);
		await execute(process.execPath, [builder], {
			cwd: root,
			timeout: 120_000,
			maxBuffer: 2_000_000,
		});
		const driver = join(directory, "driver.mjs");
		await writeFile(
			driver,
			`import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createWebSocketWitHost } from ${JSON.stringify(pathToFileURL(join(root, "src/websocket-wit-host.ts")).href)};
import { instantiateBindleWebSocketAsync } from ${JSON.stringify(pathToFileURL(join(root, "src/bindle-websocket-component.ts")).href)};
import { instantiate } from ${JSON.stringify(pathToFileURL(join(output, "probe.js")).href)};
const host = createWebSocketWitHost({scope:'activation',limits:{connections:2,topicsPerConnection:2,frameBytes:100,inFlight:2,sendTimeoutMs:1000},allow:['send','subscribe','broadcast']});
const factory = imports => instantiate(async name => WebAssembly.compile(await readFile(new URL('./compiled/' + name, import.meta.url))), imports);
const digest = 'sha256:' + createHash('sha256').update(await readFile(new URL('./probe.wasm', import.meta.url))).digest('hex');
const started = await instantiateBindleWebSocketAsync(host.wit, { component:{digest, imports:[${JSON.stringify(socketInterface)}], instantiate:factory}, verify:(component, selected)=>component.digest===digest && component.instantiate===factory && selected===host.wit });
if(started.status!=='started') throw new Error('component did not start: '+started.status);
const component = started.value;
const messages = [];
const first = host.attach('first', {send: async frame => { messages.push(['first',frame]); return 'accepted'; }});
const second = host.attach('second', {send: async frame => { messages.push(['second',frame]); return 'unknown'; }});
if(first.kind !== 'attached' || second.kind !== 'attached') throw new Error('attach failed');
const a = host.connectionRef(first.connection), b = host.connectionRef(second.connection);
const handler = component[${JSON.stringify(handlerInterface)}] ?? component.handler;
if(!handler) throw new Error('missing handler: '+Object.keys(component));
const openA = await handler.onOpen(a,{path:'/',protocol:undefined});
const openB = await handler.onOpen(b,{path:'/',protocol:undefined});
const delivered = await handler.onMessage(a,{tag:'text',val:'hello'});
if(openA.tag!=='handled' || openB.tag!=='handled' || delivered.tag!=='handled' || messages.filter(([,frame])=>frame==='hello').length!==2) throw new Error('unexpected callbacks: '+JSON.stringify(messages));
console.log('websocket-host-component-ok');
`,
		);
		const { stdout } = await execute(
			process.execPath,
			["--import", loader, "--experimental-wasm-stack-switching", driver],
			{ cwd: root, timeout: 60_000, maxBuffer: 2_000_000 },
		);
		expect(stdout).toContain("websocket-host-component-ok");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 240_000);
