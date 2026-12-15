import { Buffer } from "node:buffer";
import { EventEmitter, once } from "node:events";
import { createServer, type RequestListener, Server } from "node:http";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import {
	nodInferenceScript,
	nodInferenceService,
} from "../src/nod-inference.js";

function address(server: Server) {
	const socket = server.address();
	if (!(socket instanceof Object)) throw new Error("No local fixture address.");
	return `http://127.0.0.1:${socket.port}`;
}

async function trial(
	handler: RequestListener,
	run: (origin: string) => Promise<void>,
) {
	const launch = 'serve("http://inference:18114", 18114, "0.0.0.0");';
	if (!nodInferenceScript.endsWith(launch))
		throw new Error("Cannot isolate the listener.");
	const local = nodInferenceScript.replace(
		launch,
		'serve(origin, 0, "127.0.0.1");',
	);
	const upstream = createServer(handler).listen(0, "127.0.0.1");
	try {
		await once(upstream, "listening");
		const adapter: unknown = runInNewContext(local, {
			origin: address(upstream),
			require: createRequire(import.meta.url),
			Buffer,
			clearTimeout,
			setTimeout,
		});
		if (!(adapter instanceof Server)) throw new Error("No inference listener.");
		try {
			await once(adapter, "listening");
			await run(address(adapter));
		} finally {
			adapter.closeAllConnections();
			adapter.close();
		}
	} finally {
		upstream.closeAllConnections();
		upstream.close();
	}
}

it("reports the active llama.cpp context and refuses malformed or oversized discovery replies", async () => {
	const model = { id: "test", meta: { n_ctx: 64128, n_ctx_train: 262144 } };
	let body = JSON.stringify({ data: [model] });
	let count = 0;
	await trial(
		(_request, response) => {
			count++;
			response.setHeader("content-type", "application/json");
			response.end(body);
		},
		async (origin) => {
			const discover = () => fetch(`${origin}/v1/models`);
			expect(await (await discover()).json()).toEqual({
				data: [{ ...model, context_length: model.meta.n_ctx }],
			});
			for (const bad of [
				"invalid",
				"x".repeat(1_048_577),
				'{"data":[]}',
				'{"data":[{"id":"test","context_length":65536}]}',
				'{"data":[{"id":"test","meta":{"n_ctx":-1}}]}',
			]) {
				body = bad;
				expect((await discover()).status).toBe(502);
			}
			const before = count;
			expect((await fetch(`${origin}/v1/models?query=x`)).status).toBe(404);
			expect((await fetch(`${origin}/v1/chat/completions`)).status).toBe(404);
			expect(
				(await fetch(`${origin}/v1/models`, { method: "POST" })).status,
			).toBe(404);
			expect(
				(
					await fetch(`${origin}/v1/chat/completions`, {
						method: "POST",
						body: "text",
					})
				).status,
			).toBe(415);
			expect(count).toBe(before);
		},
	);
});

it("streams chat bytes intact without forwarding credentials or cookies", async () => {
	const payload = '{ "model": "x", "stream":true }';
	const event = "data: test\n\n";
	const received: Buffer[] = [];
	let privateHeader = false;
	await trial(
		(request, response) => {
			privateHeader = Boolean(
				request.headers.authorization || request.headers.cookie,
			);
			request.on("data", (chunk) => received.push(chunk));
			request.on("end", () => {
				response.writeHead(200, {
					"content-type": "text/event-stream",
					"set-cookie": "test=fixture",
				});
				response.write(event);
				response.end("data: [DONE]\n\n");
			});
		},
		async (origin) => {
			const response = await fetch(`${origin}/v1/chat/completions`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer fixture",
					cookie: "test=fixture",
				},
				body: payload,
			});
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("text/event-stream");
			expect(response.headers.get("set-cookie")).toBeNull();
			expect(await response.text()).toBe(`${event}data: [DONE]\n\n`);
			expect(Buffer.concat(received).toString()).toBe(payload);
			expect(privateHeader).toBe(false);
		},
	);
});

it("delivers the first event before completion and cancels inference on disconnect", async () => {
	const signal = new EventEmitter();
	await trial(
		(request, response) => {
			request.resume();
			response.on("close", () => signal.emit("closed", response.writableEnded));
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.write("data: first\n\n");
		},
		async (origin) => {
			const closed = once(signal, "closed");
			const response = await fetch(`${origin}/v1/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			const stream = response.body?.getReader();
			if (!stream) throw new Error("No chat stream.");
			expect(new TextDecoder().decode((await stream.read()).value)).toBe(
				"data: first\n\n",
			);
			await stream.cancel();
			expect(await closed).toEqual([false]);
		},
	);
});

it("keeps transport private and uses the digest-pinned Node runtime", () => {
	const image = `node:24.21.0-bookworm-slim@sha256:${"0".repeat(64)}`;
	const service = nodInferenceService(image);
	expect(service).toContain(`image: ${image}`);
	expect(service).toContain("networks: [local-model]");
	expect(service).not.toMatch(/\$|ports:|environment:|volumes:/u);
	expect(() => nodInferenceService("node:24")).toThrow(/pinned/u);
});

it("disables extra reasoning for short tool-free checks and preserves chat turns and replies", async () => {
	const incoming: Buffer[] = [];
	const messages = [
		{ role: "system", content: "Return JSON" },
		{ role: "user", content: "Résumé" },
	];
	await trial(
		(request, response) => {
			request.on("data", (chunk) => incoming.push(chunk));
			request.on("end", () => response.end("upstream"));
		},
		async (origin) => {
			const send = async (body: string) => {
				incoming.length = 0;
				const result = await fetch(`${origin}/v1/chat/completions`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body,
				});
				if (result.ok) expect(await result.text()).toBe("upstream");
				return result.status;
			};
			expect(await send(JSON.stringify({ messages, stream: true }))).toBe(200);
			expect(JSON.parse(Buffer.concat(incoming).toString())).toEqual({
				messages,
				stream: true,
				chat_template_kwargs: { enable_thinking: false },
			});
			for (const options of [
				{ tools: [{ type: "function" }] },
				{ messages: [...messages, { role: "assistant", content: "ok" }] },
				{ reasoning_effort: "high" },
				{ chat_template_kwargs: { enable_thinking: true } },
				{ padding: ".".repeat(17000) },
			]) {
				const body = JSON.stringify({ messages, ...options });
				expect(await send(body)).toBe(200);
				expect(Buffer.concat(incoming).toString()).toBe(body);
			}
			expect(await send("{")).toBe(400);
		},
	);
});
