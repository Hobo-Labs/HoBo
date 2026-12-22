import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { constantTimeEqual } from "@hobo/core/constant-time";
import {
	bundledBoot,
	createImageFromKwsparse,
	createKernel,
	loadKernelModule,
	openDisk,
} from "unkernel/node";
import {
	deployNod,
	ingressPort,
	type NodAssets,
	runtimeAssets,
	stopNod,
} from "../src/lib/examples/browser/nod/guest.js";
import { imageDisk } from "../src/lib/examples/browser/nod/image.js";
import { modelBackend } from "../src/lib/examples/browser/nod/model-net.js";
import { answerModelRequest } from "../src/lib/examples/browser/nod/model-route.js";

const site = resolve(import.meta.dirname, "..");
const out = join(site, "public/examples/browser/nod");
const manifest = JSON.parse(readFileSync(join(out, "app.json"), "utf8"));
const assets: NodAssets = {
	...runtimeAssets,
	app: {
		url: manifest.url,
		sha256: manifest.sha256,
		revision: manifest.revision,
	},
};
const cache = join(site, "node_modules/.cache/hobo-nod");
const started = Date.now();
const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
const say = (line: string) => console.log(`[${elapsed()}] ${line}`);
const modelCalls: number[] = [];

async function download(
	name: keyof NodAssets,
	asset: { url: string; sha256: string },
) {
	const local = join(cache, `${asset.sha256}.tgz`);
	const bytes = existsSync(local)
		? readFileSync(local)
		: name === "app"
			? readFileSync(join(out, asset.url))
			: Buffer.from(await (await fetch(asset.url)).arrayBuffer());
	if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256)
		throw new Error(`Could not verify ${name}`);
	return new Uint8Array(bytes);
}

const net = modelBackend((request) =>
	answerModelRequest(request, async (turns, _max, onText) => {
		modelCalls.push(JSON.stringify(turns).length);
		const asks = turns.map((turn) => turn.content).join("\n");
		onText(
			/only \{"ok":true\}/i.test(asks)
				? '{"ok":true}'
				: "Friday at 2 pm is earlier.",
		);
	}),
);

const module = await loadKernelModule(
	new URL(import.meta.resolve("unkernel/unkernel.wasm")),
);
const template = bundledBoot(module).datadisk;
if (!template) throw new Error("No data disk template");
const work = mkdtempSync(join(tmpdir(), "hobo-nod-check-"));
const image = join(work, "data.img");
await createImageFromKwsparse(image, template);

async function boot() {
	return createKernel({
		kernel: module,
		distro: imageDisk(
			manifest.distro,
			async (part) => new Uint8Array(readFileSync(join(out, part.url))),
		),
		disks: [await openDisk(image)],
		memoryMiB: Number(process.env.NOD_CHECK_MEMORY ?? 1536),
		net,
	});
}

const jar = (
	vm: Awaited<ReturnType<typeof boot>>,
	path: string,
	init?: RequestInit,
) =>
	vm.fetch(`http://127.0.0.1:${ingressPort}${path}`, {
		...init,
		headers: {
			accept: "application/json",
			"x-hobo-same-origin": "1",
			...init?.headers,
		},
	});

try {
	let vm = await boot();
	const token = await deployNod(vm, assets, download, say, (bytes) =>
		process.stderr.write(bytes),
	);
	say(`Nod is ready; owner token has ${token.length} characters`);
	const anonymous = await jar(vm, "/api/session");
	say(`GET /api/session before claim: ${anonymous.status}`);
	const claim = await jar(vm, "/api/access", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: token }),
	});
	say(`POST /api/access with owner token: ${claim.status}`);
	const session = await jar(vm, "/api/session");
	say(`GET /api/session after claim: ${session.status}`);
	const page = await jar(vm, "/", {
		headers: { accept: "text/html", "x-hobo-navigate": "1" },
	});
	say(
		`GET / as a page: ${page.status} ${page.headers.get("content-security-policy")}`,
	);
	await page.body?.cancel();
	const sent = await jar(vm, "/api/messages", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			text: "Which is earlier, Friday at 2 pm or Friday at 4 pm?",
		}),
	});
	say(`POST /api/messages: ${sent.status}`);
	await sent.body?.cancel();
	let reply = "";
	for (let i = 0; i < 60 && !reply; i++) {
		await new Promise((done) => setTimeout(done, 2000));
		const list = await (await jar(vm, "/api/messages")).json();
		const items: { role?: string; author?: string; text?: string }[] =
			list.messages ?? list.items ?? list;
		reply = JSON.stringify(
			items
				.filter((item) => item.role === "assistant" || item.author === "nod")
				.at(-1) ?? "",
		);
		if (reply === '""') reply = "";
	}
	say(`Nod's reply: ${reply.slice(0, 400)}`);
	const models = await (await jar(vm, "/api/models")).json();
	say(
		`Model selection issue: ${JSON.stringify(models.selectionIssue ?? null)}`,
	);
	const memory = await vm.exec("sh", ["-c", "free -m | sed -n 2p"]);
	say(`Guest memory: ${memory.stdout.trim()}`);
	say(`Model requests so far: ${modelCalls.length}`);
	await stopNod(vm);
	await vm.sync();
	await vm.stop();
	say("Stopped; booting again from the same disk");
	vm = await boot();
	const again = await deployNod(vm, assets, download, say, (bytes) =>
		process.stderr.write(bytes),
	);
	const tokenKept = constantTimeEqual(again, token);
	say(`Second start kept the owner token: ${tokenKept}`);
	const kept = await jar(vm, "/api/session");
	say(`GET /api/session with the saved session: ${kept.status}`);
	await stopNod(vm);
	await vm.stop();
	if (
		models.selectionIssue ||
		!reply ||
		anonymous.status !== 401 ||
		claim.status !== 204 ||
		session.status !== 200 ||
		kept.status !== 200 ||
		!tokenKept
	)
		process.exitCode = 1;
} finally {
	rmSync(work, { recursive: true, force: true });
}
