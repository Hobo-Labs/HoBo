import { join } from "node:path";
import { prepareHoboHome } from "@hobo/core/hobo-home";
import { modelId } from "../core/catalog.js";
import { type ModelConnection, parseRoute, routeId } from "../core/models.js";
import { type Account, accounts } from "./accounts.js";
import { trials } from "./trials.js";

export type Settings = {
	port: number;
	trials?: ReturnType<typeof trials>;
	accounts: (Account & { token: string })[];
	database: string;
	rerankKey: string | undefined;
	connections: ModelConnection[];
};

const keyNames = {
	anthropic: "ANTHROPIC_API_KEY",
	openai: "OPENAI_API_KEY",
	openrouter: "OPENROUTER_API_KEY",
	vercel: "AI_GATEWAY_API_KEY",
	kilo: "KILO_API_KEY",
};

export interface Credentials {
	resolve(
		ref: string,
		scope: string,
	): Promise<Readonly<Record<string, string>>>;
}

async function secret(credentials: Credentials, name: string) {
	const { token: value } = await credentials.resolve(
		`owner://${name}`,
		"hobo-ai",
	);
	if (!value || !/^[!-~]{1,1024}$/u.test(value))
		throw new Error("Missing or invalid " + name);
	return value;
}

export async function settings(
	env: NodeJS.ProcessEnv,
	credentials: Credentials,
): Promise<Settings> {
	const port = Number(env.PORT ?? "4312");
	if (!Number.isInteger(port) || port < 1 || port > 65535)
		throw new Error("Invalid PORT");
	const seen = new Set<string>();
	const routes = (env.HOBO_AI_MODELS ?? "").split(",").map((entry) => {
		const id = entry.trim();
		if (id.startsWith("cohere/rerank-") && modelId.test(id) && !seen.has(id)) {
			seen.add(id);
			return undefined;
		}
		const route = parseRoute(id);
		if (
			!route ||
			route.harness ||
			!modelId.test(route.model) ||
			seen.has(entry.trim())
		)
			throw new Error(
				"Set HOBO_AI_MODELS to a list of unique provider/model IDs.",
			);
		seen.add(entry.trim());
		return route;
	});
	const tenants = [];
	const tokens = new Set<string>();
	for (const account of accounts(env.HOBO_AI_ACCOUNTS, seen)) {
		const token = await secret(
			credentials,
			account.name === "default"
				? "HOBO_AI_TOKEN"
				: `HOBO_AI_TOKEN_${account.name.toUpperCase()}`,
		);
		if (tokens.has(token)) throw Error("Use unique gateway tokens.");
		tokens.add(token);
		tenants.push({ ...account, token });
	}
	const keys = new Map<string, string>();
	const connections: ModelConnection[] = [];
	const rerankKey = routes.includes(undefined)
		? await secret(credentials, "COHERE_API_KEY")
		: undefined;
	if (rerankKey && tokens.has(rerankKey))
		throw new Error("Use a separate HOBO_AI_TOKEN.");
	for (const route of routes) {
		if (!route) continue;
		const key =
			keys.get(route.tag) ?? (await secret(credentials, keyNames[route.tag]));
		keys.set(route.tag, key);
		if (tokens.has(key)) throw new Error("Use a separate HOBO_AI_TOKEN.");
		connections.push({ ...route, key });
	}
	return {
		port,
		trials: trials(env.HOBO_AI_TASK_TRIALS, new Set(connections.map(routeId))),
		accounts: tenants,
		rerankKey,
		connections,
		database:
			env.HOBO_AI_DATABASE ?? join(prepareHoboHome(env), "ai-usage.sqlite"),
	};
}
