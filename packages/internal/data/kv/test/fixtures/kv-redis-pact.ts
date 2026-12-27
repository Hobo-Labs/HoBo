import { readFileSync } from "node:fs";
import { expect } from "vitest";

import { isJsonNumber } from "../../src/json.js";
import {
	type CommandTemplate,
	type KvRedisExecutor,
	type RedisCommand,
	type RedisReply,
	resolveCommand,
	resolveFillSizes,
} from "../../src/protocol.js";

export type KvPactInteraction = {
	readonly description: string;
	readonly providerState: string;
	readonly request: { readonly body: CommandTemplate };
	readonly response: {
		readonly status: number;
		readonly body: RedisReply;
		readonly matchingRules?: {
			readonly body: {
				readonly "$.value": {
					readonly matchers: readonly [{ readonly regex: string }];
				};
			};
		};
	};
};

const pact: { readonly interactions: readonly KvPactInteraction[] } =
	JSON.parse(
		readFileSync(
			new URL(
				"../../contracts/pacts/kv-redis-executor.pact.json",
				import.meta.url,
			),
			"utf8",
		),
	);

export const kvPactInteractions = pact.interactions;

const ARRANGEMENTS = new Map<string, readonly RedisCommand[]>([
	["an empty store", []],
	[
		"run-42:hobo:conf:utf8 holds the multi-byte value",
		[["SET", "run-42:hobo:conf:utf8", "café — 🚀"]],
	],
	[
		"run-42:hobo:conf:not-a-number holds a word",
		[["SET", "run-42:hobo:conf:not-a-number", "word"]],
	],
	[
		"run-42:hobo:conf:ttl expires in 60 seconds",
		[["SET", "run-42:hobo:conf:ttl", "held", "EX", "60"]],
	],
	["the store declares a maximum value size", []],
	["the store cannot be reached", []],
]);

function numberAsString(reply: RedisReply): RedisReply {
	return reply.kind === "value" && isJsonNumber(reply.value)
		? { kind: "value", value: String(reply.value) }
		: reply;
}

export async function verifyKvPactInteraction(
	{ providerState, request, response }: KvPactInteraction,
	executor: KvRedisExecutor,
	maxValueBytes?: number,
): Promise<void> {
	const arrangement = ARRANGEMENTS.get(providerState);
	if (arrangement === undefined)
		throw new Error(`no arrangement for provider state: ${providerState}`);
	for (const command of arrangement) {
		expect(await executor.execute(command)).toEqual({
			kind: "value",
			value: "OK",
		});
	}
	const answer = executor.execute(
		resolveCommand(request.body, {
			keyPrefix: "",
			fills: resolveFillSizes(maxValueBytes),
		}),
	);
	if (response.status !== 200) {
		await expect(answer).rejects.toThrow();
		return;
	}
	const reply = numberAsString(await answer);
	const rule = response.matchingRules?.body["$.value"].matchers[0];
	expect(reply).toEqual(
		rule === undefined
			? response.body
			: { kind: "value", value: expect.stringMatching(new RegExp(rule.regex)) },
	);
}
