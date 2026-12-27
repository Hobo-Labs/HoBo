import { isJsonArray, isJsonNumber, isJsonString } from "@hobo/core/json";
import type { KvRedisExecutor, RedisCommand, RedisValue } from "@hobo/data-kv";
import { jsonApi, readJsonObject, reply } from "../developer/example.js";

const board = "leaderboard";
const shown = 10;
const highest = 1_000_000_000;
const validPlayer = /^[^\p{C}]{1,40}$/u;

async function command(store: KvRedisExecutor, ...sent: RedisCommand) {
	const answer = await store.execute(sent);
	if (answer.kind === "error") throw new Error(answer.message);
	return answer.value;
}

async function leaders(store: KvRedisExecutor) {
	const value: RedisValue = await command(
		store,
		"ZRANGE",
		board,
		`${-shown}`,
		"-1",
	);
	if (!isJsonArray(value)) throw new Error("The store returned no list.");
	return value.filter(isJsonString).reverse();
}

async function standings(store: KvRedisExecutor) {
	let players = await leaders(store);
	for (let attempt = 0; attempt < 3; attempt++) {
		const scores = await Promise.all(
			players.map(async (player) => {
				const score = await command(store, "ZSCORE", board, player);
				return { player, score: score === null ? Number.NaN : Number(score) };
			}),
		);
		const current = await leaders(store);
		if (
			current.length === players.length &&
			scores.every(
				({ player, score }, i) =>
					player === current[i] && Number.isInteger(score),
			)
		)
			return scores.sort((a, b) => b.score - a.score);
		players = current;
	}
	throw new Error("The leaderboard kept changing during the read.");
}

async function setScore(store: KvRedisExecutor, request: Request) {
	const { player, score } = (await readJsonObject(request)) ?? {};
	if (
		!isJsonString(player) ||
		!validPlayer.test(player) ||
		!isJsonNumber(score) ||
		!Number.isInteger(score) ||
		score < 0 ||
		score > highest
	)
		return reply(400, {
			error: `Send a player of 1 to 40 characters and a whole score from 0 to ${highest}.`,
		});
	await command(store, "ZADD", board, `${score}`, player);
	return reply(200, await standings(store));
}

export const scoresApi = (store: KvRedisExecutor) =>
	jsonApi(
		store,
		(request, path) => {
			if (request.method === "POST" && path === "/scores")
				return setScore(store, request);
			if (request.method === "GET" && path === "/leaderboard")
				return standings(store).then((list) => reply(200, list));
			return undefined;
		},
		async () => {
			await command(store, "PING");
		},
	);
