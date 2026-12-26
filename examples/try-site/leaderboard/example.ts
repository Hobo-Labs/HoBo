import { CLOUDFLARE_TEMPORARY_KV } from "@hobo/cloud-cloudflare";
import { createReferenceRedisStore, type KvRedisExecutor } from "@hobo/data-kv";
import { createRespExecutor } from "@hobo/data-kv/resp";
import {
	VALKEY_DATA_MOUNT_PATH,
	VALKEY_PORT,
	valkeyImageReference,
} from "@hobo/packs-valkey-oci";
import type { DeveloperExample } from "../developer/example.js";
import { scoresApi } from "./scores.js";

async function connect(url: string) {
	const store = createRespExecutor({ url });
	try {
		const answer = await store.execute(["INFO", "server"]);
		const version =
			answer.kind === "value" &&
			/^valkey_version:(\S+)/mu.exec(String(answer.value))?.[1];
		if (!version) throw new Error("The store is not ready.");
		return {
			store,
			software: `Valkey ${version}`,
			close: () => store.close(),
		};
	} catch (error) {
		await store.close();
		throw error;
	}
}

export const leaderboard: DeveloperExample<KvRedisExecutor> = {
	id: "leaderboard",
	title: "Leaderboard",
	port: 4329,
	storePort: 14442,
	recipe: "recipe.cloudflare-upstash.live-leaderboard/v1",
	stores: {
		standard: "valkey",
		others: { "workers-kv": CLOUDFLARE_TEMPORARY_KV },
	},
	container: {
		image: valkeyImageReference,
		port: VALKEY_PORT,
		dataPath: VALKEY_DATA_MOUNT_PATH,
		env: [],
		command: ["valkey-server", "--appendonly", "yes"],
		url: (address) => `redis://${address}`,
	},
	openOffline: async () => ({
		store: createReferenceRedisStore(),
		software: "HoBo’s in-memory reference store",
		close: async () => undefined,
	}),
	connect,
	api: scoresApi,
	walkthrough: [
		{ method: "POST", path: "/scores", body: { player: "ana", score: 20 } },
		{ method: "POST", path: "/scores", body: { player: "bo", score: 10 } },
		{ method: "POST", path: "/scores", body: { player: "bo", score: 30 } },
		{ method: "POST", path: "/scores", body: { player: "ana", score: 40 } },
		{ method: "GET", path: "/leaderboard" },
	],
	refused: {
		method: "POST",
		path: "/scores",
		body: { player: "ana", score: "ten" },
	},
	kept: { method: "GET", path: "/leaderboard" },
};
