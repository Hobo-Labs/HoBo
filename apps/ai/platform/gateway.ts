import { timingSafeEqual } from "node:crypto";
import { collectUnique } from "@hobo/core/collect-unique";
import { parseJsonObject } from "@hobo/core/json";
import { isJsonArray, isJsonNumber, isJsonString } from "@hobo/core/json-value";
import type { Settings } from "../config/index.js";
import { COST_SOURCE, type TokenRates } from "../core/catalog.js";
import { chatError } from "../core/chat-wire.js";
import { priceQuestion, runGateway } from "../core/index.js";
import { automatic, modelId } from "../core/model-route.js";
import { modelRouter } from "../core/model-router.js";
import { routeId } from "../core/models.js";
import { modelRates } from "../core/offers.js";
import { parsePolicy } from "../core/policy.js";
import { relayToProvider } from "../core/provider-fetch.js";
import { sampling } from "../core/sampling.js";
import { selectChat } from "../core/selection.js";
import { autoChat } from "./auto.js";
import { type Ledger, ledger } from "./ledger.js";
import { meter } from "./meter.js";

function perToken(rates: TokenRates) {
	const dollars = (price?: string) =>
		price === undefined
			? undefined
			: Number(price + "e-6")
					.toFixed(12)
					.replace(/0+$/u, "");
	return {
		input: dollars(rates.input),
		output: dollars(rates.output),
		input_cache_read: dollars(rates.cacheRead),
		input_cache_write_5m: dollars(rates.write5m),
		input_cache_write_1h: dollars(rates.write1h),
	};
}

const native = new Map([
	["/v1/messages", "anthropic"],
	["/v1/responses", "openai"],
	["/v1/embeddings", "openai"],
	["/v1/images/generations", "openai"],
	["/v1/audio/speech", "openai"],
]);

export function gateway(config: Settings, fetcher: typeof fetch = fetch) {
	const db = ledger(config.database);
	const teams = config.accounts.map((account) => ({
		expected: Buffer.from("Bearer " + account.token),
		handle: teamGateway(
			account,
			config.connections.filter((c) => account.models.has(routeId(c))),
			config.rerankKey,
			db,
			fetcher,
			config.trials ?? [],
		),
	}));
	async function handle(request: Request) {
		const key = request.headers.get("x-api-key");
		const auth = Buffer.from(
			request.headers.get("authorization") ?? (key ? "Bearer " + key : ""),
		);
		const team = teams.find(
			({ expected }) =>
				expected.length === auth.length && timingSafeEqual(auth, expected),
		);
		if (!team) return chatError(401, "Unauthorized");
		return team.handle(request);
	}
	return Object.assign(handle, { close: db.close });
}
function teamGateway(
	account: Settings["accounts"][number],
	connections: Settings["connections"],
	rerankKey: string | undefined,
	db: Ledger,
	fetcher: typeof fetch,
	trials: NonNullable<Settings["trials"]>,
) {
	const track = meter(db, account, fetcher);
	const unique = collectUnique(connections, routeId, Object.is);
	if (unique.kind !== "ok") throw Error("Duplicate model.");
	const models = unique.entries;
	const defaults = connections.filter(
		(c, i) => connections.findIndex((other) => other.tag === c.tag) === i,
	);
	const chat = modelRouter({
		exposeRoute: true,
		routes: () => defaults,
		fetcher,
	});
	const allowed = defaults
		.filter((c) => c.tag !== "kilo")
		.map((c) => ({ tag: c.tag, id: c.model }));
	const keys = Object.fromEntries(connections.map((c) => [c.tag, c.key ?? ""]));

	return async (request: Request): Promise<Response> => {
		const url = new URL(request.url);
		const path = url.pathname;
		if (request.method === "GET") {
			const usage = db.read(account, url);
			if (usage) return usage;
			const visible = [...account.models];
			if (defaults.length) visible.unshift(modelId, automatic);
			const rates = await modelRates(fetcher, visible);
			const data = visible.map((id) => {
				const offer = rates.get(id);
				const name = id.split("/").slice(1).join("/");
				const type = name.includes("embedding")
					? "embedding"
					: name.includes("image")
						? "image"
						: name.includes("rerank")
							? "reranking"
							: "language";
				const pricing = offer
					? {
							...perToken(offer),
							source:
								offer.tag === "openai" || offer.tag === "anthropic"
									? COST_SOURCE[offer.tag]
									: offer.source,
							long_context: offer.longContext
								? {
										above_input_tokens: offer.longContext.above,
										...perToken(offer.longContext),
									}
								: undefined,
						}
					: undefined;
				return {
					id,
					name: offer?.name ?? id,
					object: "model",
					owned_by:
						models.get(id)?.tag ??
						(id === modelId || id === automatic ? "hobo" : "cohere"),
					type,
					pricing,
				};
			});
			if (path === "/v1/models") return Response.json({ object: "list", data });
			if (path.startsWith("/v1/models/")) {
				const item = data.find(
					(m) => path === "/v1/models/" + m.id + "/endpoints",
				);
				if (item)
					return Response.json({
						data: {
							...item,
							endpoints: [
								{ provider_name: item.owned_by, pricing: item.pricing },
							],
						},
					});
			}
		}
		if (request.method !== "POST")
			return chatError(404, "Unknown gateway route.");
		const body = parseJsonObject(await request.text());
		if (path === "/run" || path === "/quote") {
			const { prompt, preference, cents } = body;
			if (
				!isJsonString(prompt) ||
				(preference !== "quality" &&
					preference !== "economy" &&
					preference !== "auto") ||
				!isJsonNumber(cents) ||
				body.keys !== undefined ||
				body.endpoints !== undefined
			)
				return chatError(
					400,
					"Supply prompt, preference and cents. Credentials are server-managed.",
				);
			try {
				const auto = preference === "auto";
				const routes = auto
					? connections
							.filter((c) => c.tag !== "kilo")
							.map((c) => ({ tag: c.tag, id: c.model }))
					: allowed;
				const policy = parsePolicy(body.policy ?? { routes }, auto);
				if (policy.routes.some((r) => !models.has(r.tag + "/" + r.id)))
					return chatError(403, "Model unavailable.");
				const input = { prompt, preference, cents, policy } as const;
				const quote = await priceQuestion(input, fetcher, trials);
				if (path === "/quote") return Response.json(quote);
				return track(
					path,
					body,
					policy.routes.map((r) => r.tag + "/" + r.id),
					async () =>
						Response.json(
							await runGateway({ ...input, keys }, fetcher, {}, {}, trials),
						),
				);
			} catch (error) {
				return chatError(
					400,
					error instanceof Error ? error.message : "Invalid question.",
				);
			}
		}
		if (path === "/v1/rerank" || path === "/v2/rerank") {
			const { model, query, documents } = body;
			if (
				!rerankKey ||
				!isJsonString(model) ||
				!model.startsWith("cohere/") ||
				!account.models.has(model)
			)
				return chatError(403, "Model unavailable.");
			if (
				!isJsonString(query) ||
				!isJsonArray(documents) ||
				!documents.length ||
				!documents.every(isJsonString)
			)
				return chatError(400, "Supply a query and documents.");
			return track(path, body, [model], async () => {
				const upstream = await fetcher("https://api.cohere.com" + path, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: "Bearer " + rerankKey,
					},
					body: JSON.stringify({
						query,
						documents,
						model: model.slice(7),
						top_n: body.top_n,
						return_documents: body.return_documents,
					}),
					redirect: "error",
					signal: request.signal,
				});
				if (!upstream.ok)
					return chatError(upstream.status, "Provider request failed.");
				return new Response(upstream.body, {
					headers: { "content-type": "application/json" },
				});
			});
		}
		const provider = native.get(path);
		if (!provider && path !== "/v1/chat/completions")
			return chatError(404, "Unknown gateway route.");
		if (!isJsonString(body.model)) return chatError(400, "Supply a model.");
		const connection = models.get(body.model);
		if (
			provider
				? connection?.tag !== provider
				: !connection && body.model !== modelId && body.model !== automatic
		)
			return chatError(403, "Model unavailable.");
		if (!provider) {
			try {
				sampling(body);
			} catch {
				return chatError(400, "Invalid chat options.");
			}
			const max = body.max_completion_tokens ?? body.max_tokens;
			if (
				max !== undefined &&
				(!isJsonNumber(max) ||
					!Number.isSafeInteger(max) ||
					max < 1 ||
					max > 8192)
			)
				return chatError(400, "Invalid output limit.");
		}
		let selected: Settings["connections"] | undefined;
		let auto: Awaited<ReturnType<typeof autoChat>> | undefined;
		if (!provider && body.model === automatic) {
			try {
				auto = await autoChat(body, connections, fetcher, trials);
				selected = auto.selected;
			} catch (error) {
				return chatError(
					400,
					error instanceof Error ? error.message : "Invalid automatic route.",
				);
			}
		} else if (
			!provider &&
			(body.model !== modelId || body.providerOptions !== undefined)
		) {
			try {
				selected = selectChat(
					body.model,
					body.providerOptions,
					body.model === modelId ? defaults : connections,
				);
				if (!selected.length) return chatError(403, "No eligible providers.");
			} catch {
				return chatError(400, "Invalid gateway routing options.");
			}
		}
		const headers = new Headers({ "content-type": "application/json" });
		if (provider === "anthropic")
			headers.set(
				"anthropic-version",
				request.headers.get("anthropic-version") ?? "2023-06-01",
			);
		const routed = new Request("http://localhost" + path, {
			method: "POST",
			headers,
			signal: request.signal,
			body: JSON.stringify(
				provider
					? Object.assign(Object.create(null), body, {
							model: connection?.model,
						})
					: (auto?.payload ?? body),
			),
		});
		if (!provider && (!isJsonArray(body.messages) || !body.messages.length))
			return chatError(400, "Supply messages.");
		const response = await track(
			path,
			auto?.payload ?? body,
			provider ? [body.model] : (selected ?? defaults).map(routeId),
			async () => {
				try {
					const result =
						provider && connection
							? await relayToProvider(
									routed,
									provider + path,
									[connection],
									fetcher,
									true,
								)
							: await chat(routed, selected);
					return result.ok
						? result
						: chatError(result.status, "Provider request failed.");
				} catch {
					return chatError(502, "Provider request failed.");
				}
			},
			auto?.rates,
		);
		if (auto && response.ok) {
			const route = auto.plan.routes.find(
				(o) => o.tag + "/" + o.id === response.headers.get("x-hobo-model"),
			);
			if (auto.plan.task && route?.estimate) {
				response.headers.set("x-hobo-tier", auto.plan.task.tier);
				response.headers.set("x-hobo-category", auto.plan.task.category);
				response.headers.set(
					"x-hobo-estimated-success-cents",
					String(route.estimate.perSuccessCents),
				);
				response.headers.set("x-hobo-benchmark", route.estimate.evidence.name);
			}
		}
		return response;
	};
}
