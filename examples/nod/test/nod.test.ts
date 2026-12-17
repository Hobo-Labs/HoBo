import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

import nod from "../src/bindle.js";
import { completionBody, modelCatalog } from "../src/model-api.mts";

it("waits for all eight healthy containers before exposing one local assistant", async () => {
	const path = new URL("../local.compose.json", import.meta.url);
	const { services, networks } = JSON.parse(await readFile(path, "utf8"));
	const publicPorts = [];
	const internet = new Set<string>();
	const reachable = new Set(["ingress"]);
	for (const from of reachable) {
		const service = services[from];
		const definition = nod.resources[from];
		expect(definition?.annotations[0]?.config).toMatchObject({
			runtime: "oci",
			image: service.image,
		});
		expect(service.healthcheck.test[0]).toBe("CMD");
		publicPorts.push(...(service.ports ?? []));
		if (service.network_mode !== "none") {
			for (const name of service.networks) {
				if (!networks[name].internal) internet.add(from);
			}
		}
		const dependencies = nod.edges
			.filter((edge) => edge.from === from)
			.map((edge) => edge.to);
		expect(Object.keys(service.depends_on ?? {}).sort()).toEqual(
			dependencies.sort(),
		);
		for (const to of dependencies) {
			expect(service.depends_on[to].condition).toBe("service_healthy");
			reachable.add(to);
		}
	}
	expect(reachable.size).toBe(8);
	expect(reachable).toEqual(new Set(Object.keys(nod.resources)));
	expect(reachable).toEqual(new Set(Object.keys(services)));
	expect(internet).toEqual(new Set(["ingress"]));
	expect(publicPorts).toEqual(["127.0.0.1:4311:4311"]);
	expect(services.server.environment.NOD_PUBLIC_URL).toBe(
		"http://127.0.0.1:4311",
	);
});

it("reports the active llama.cpp context and rejects a missing or mismatched model", () => {
	const model = {
		id: "Qwen3.5-2B",
		meta: { n_ctx: 64_128, n_ctx_train: 262_144 },
	};
	const catalog = (data: object[]) =>
		modelCatalog(Buffer.from(JSON.stringify({ data })));
	expect(JSON.parse(catalog([model]))).toEqual({
		data: [{ ...model, context_length: 64_128 }],
	});
	for (const data of [
		[],
		[model, model],
		[{ ...model, id: "another" }],
		[{ ...model, meta: {} }],
	])
		expect(() => catalog(data)).toThrow(/model or context/u);
});

it("skips thinking on short model checks and preserves tool calls and conversation history byte for byte", () => {
	const messages = [
		{ role: "system", content: "Return JSON" },
		{ role: "user", content: "Résumé" },
	];
	const request = { messages, stream: true };
	expect(
		JSON.parse(completionBody(Buffer.from(JSON.stringify(request))).toString()),
	).toEqual({
		messages,
		stream: true,
		chat_template_kwargs: { enable_thinking: false },
	});
	for (const options of [
		{ tools: [{ type: "function" }] },
		{ messages: [...messages, { role: "assistant", content: "ok" }] },
		{ reasoning_effort: "high" },
		{ chat_template_kwargs: { enable_thinking: true } },
		{ padding: ".".repeat(17_000) },
	]) {
		const body = Buffer.from(JSON.stringify({ ...request, ...options }));
		expect(completionBody(body)).toBe(body);
	}
});
