import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, fromJsonString } from "@bufbuild/protobuf";
import {
	createBoundedFetchTransport,
	type HttpTransport,
	type JsonObject,
} from "@hobo/core";
import { Pact, Verifier } from "@pact-foundation/pact";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	ActionExecutionRequestRecordSchema,
	TaskArgumentRecordSchema,
} from "../../src/_generated/cd_pb.js";
import {
	createHttpActionExecutor,
	parseActionExecutors,
} from "../../src/adapters/action-executor.js";
import type { ActionRequest } from "../../src/ports.js";
import { context } from "../builds/fakes.js";

const PROVIDER = "HoboActionExecutor";
const KEY = "a".repeat(64);
const PATH = `/executions/${KEY}`;
const TOKEN = "synthetic-executor-token";
const DEADLINE = "2026-12-01T00:10:00.000Z";
const body = {
	action: "schema.apply",
	attempt: 1,
	inputs: [{ name: "table", value: { text: "orders" } }],
	subject: {
		promotionId: "promo-1",
		campId: "east/shop",
		buildId: "sha256:one",
		pipeline: "shop",
		node: "prod",
	},
	deadlineAt: DEADLINE,
};
const request: ActionRequest = {
	action: "schema.apply",
	idempotencyKey: KEY,
	attempt: 1,
	inputs: [
		create(TaskArgumentRecordSchema, {
			name: "table",
			value: { value: { case: "text", value: "orders" } },
		}),
	],
	subject: body.subject as ActionRequest["subject"],
	deadlineAtMs: Date.parse(DEADLINE),
};
const execution = (status: string, attempt = 1): JsonObject => ({
	idempotencyKey: KEY,
	attempt,
	status: `ACTION_EXECUTION_STATUS_${status}`,
});

const CASES = [
	{
		state: "the operation has not run",
		recorded: undefined,
		description: "run a new operation",
		sent: body,
		answer: execution("SUCCEEDED"),
		outcome: { ok: true, value: { status: "succeeded" } },
		effects: 1,
	},
	{
		state: "the operation already succeeded",
		recorded: execution("SUCCEEDED"),
		description: "ask again for a finished operation",
		sent: body,
		answer: execution("SUCCEEDED"),
		outcome: { ok: true, value: { status: "succeeded" } },
		effects: 0,
	},
	{
		state: "the operation is still running",
		recorded: execution("RUNNING"),
		description: "ask about a running operation",
		sent: body,
		answer: execution("RUNNING"),
		outcome: { ok: true, value: { status: "running" } },
		effects: 0,
	},
	{
		state: "the first attempt failed",
		recorded: execution("FAILED"),
		description: "ask again for a failed attempt",
		sent: body,
		answer: execution("FAILED"),
		outcome: { ok: false, reasons: [{ code: "action-failed" }] },
		effects: 0,
	},
	{
		state: "the first attempt failed",
		recorded: execution("FAILED"),
		description: "run the second attempt",
		sent: { ...body, attempt: 2 },
		answer: execution("SUCCEEDED", 2),
		outcome: { ok: true, value: { status: "succeeded" } },
		effects: 1,
	},
] as const;

const executorAt = (endpoint: string) =>
	createHttpActionExecutor({
		executors: parseActionExecutors([
			{
				name: "migrations",
				endpoint,
				credentialRef: "owner://EXECUTOR_TOKEN",
				actions: ["schema.apply"],
			},
		]),
		http: createBoundedFetchTransport({ fetchImpl: fetch }),
		credentials: { resolve: async () => ({ token: TOKEN }) },
		onUnanswered: () => {},
	});

async function openProvider() {
	const recorded = new Map<string, JsonObject>();
	let effects = 0;
	const server = createServer(async (incoming, outgoing) => {
		const chunks: Buffer[] = [];
		for await (const chunk of incoming) chunks.push(chunk);
		if (incoming.headers.authorization !== `Bearer ${TOKEN}`) {
			outgoing.writeHead(401).end();
			return;
		}
		const key = String(incoming.url).split("/").at(-1) ?? "";
		const asked = fromJsonString(
			ActionExecutionRequestRecordSchema,
			Buffer.concat(chunks).toString("utf8"),
		);
		const known = recorded.get(key);
		const runs =
			!known ||
			(known.status === "ACTION_EXECUTION_STATUS_FAILED" &&
				asked.attempt > Number(known.attempt));
		if (runs) {
			effects += 1;
			recorded.set(key, execution("SUCCEEDED", asked.attempt));
		}
		outgoing
			.writeHead(200, { "content-type": "application/json" })
			.end(JSON.stringify(recorded.get(key)));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		reset(known?: JsonObject) {
			recorded.clear();
			effects = 0;
			if (known) recorded.set(KEY, known);
		},
		effects: () => effects,
		close: () => server.close(),
	};
}

describe("the action executor contract", () => {
	let dir = "";
	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "executor-pact-"));
	});
	afterAll(() => rm(dir, { recursive: true, force: true }));

	it.each(CASES)("$description", async (item) => {
		await new Pact({
			consumer: "HoboCdPromotionTasks",
			provider: PROVIDER,
			dir,
			logLevel: "error",
		})
			.addInteraction()
			.given(item.state)
			.uponReceiving(item.description)
			.withRequest("PUT", PATH, (builder) =>
				builder
					.headers({
						"content-type": "application/json",
						authorization: `Bearer ${TOKEN}`,
					})
					.jsonBody(item.sent),
			)
			.willRespondWith(200, (builder) => builder.jsonBody(item.answer))
			.executeTest(async ({ url }) => {
				expect(
					await executorAt(url).execute(
						{ ...request, attempt: item.sent.attempt },
						context(() => 0),
					),
				).toMatchObject(item.outcome);
			});
	});

	it("is met by an executor that keeps one result for each key", async () => {
		const files = await readdir(dir);
		expect(files).toHaveLength(1);
		const provider = await openProvider();
		vi.stubEnv("HTTPS_PROXY", undefined);
		vi.stubEnv("HTTP_PROXY", undefined);
		try {
			await new Verifier({
				provider: PROVIDER,
				providerBaseUrl: provider.url,
				pactUrls: files.map((file) => join(dir, file)),
				logLevel: "error",
				stateHandlers: Object.fromEntries(
					CASES.map(({ state, recorded }) => [
						state,
						async () => provider.reset(recorded),
					]),
				),
			}).verifyProvider();
			const executor = executorAt(provider.url);
			for (const item of CASES) {
				provider.reset(item.recorded);
				await executor.execute(
					{ ...request, attempt: item.sent.attempt },
					context(() => 0),
				);
				expect(provider.effects(), item.description).toBe(item.effects);
			}
		} finally {
			vi.unstubAllEnvs();
			provider.close();
		}
	});
});

describe("answers HoBo cannot use", () => {
	const LOCAL = {
		name: "local",
		endpoint: "http://127.0.0.1:1",
		actions: ["schema.apply"],
	};
	const asking = (
		http: HttpTransport,
		asked: Partial<ActionRequest> = {},
		declared: JsonObject = LOCAL,
	) => {
		const reported: string[] = [];
		const answer = createHttpActionExecutor({
			executors: parseActionExecutors([declared]),
			http,
			credentials: {
				resolve: async () => {
					throw new Error("the store holds no such entry");
				},
			},
			onUnanswered: ({ reason }) => reported.push(reason.code),
		}).execute(
			{ ...request, ...asked },
			context(() => 0),
		);
		return { answer, reported };
	};
	const answering =
		(status: number, answer: string): HttpTransport =>
		async () => ({ status, headers: {}, body: answer });
	const unreachable: HttpTransport = async () => {
		throw new Error("connection refused");
	};

	it.each([
		[
			"the credential is refused",
			answering(401, ""),
			"action-executor-refused",
		],
		["the executor redirects", answering(302, ""), "action-executor-refused"],
		[
			"the answer is not JSON",
			answering(200, "ok"),
			"action-executor-answer-invalid",
		],
		[
			"the status is not known",
			answering(200, JSON.stringify(execution("LOST"))),
			"action-executor-answer-invalid",
		],
		[
			"the answer is for another operation",
			answering(
				200,
				JSON.stringify({
					...execution("SUCCEEDED"),
					idempotencyKey: "b".repeat(64),
				}),
			),
			"action-executor-answer-invalid",
		],
		["nothing answers", unreachable, "action-executor-unreachable"],
	])(
		"leaves the outcome open and says why when %s",
		async (_name, http, code) => {
			const { answer, reported } = asking(http);
			await expect(answer).rejects.toMatchObject({ reason: { code } });
			expect(reported).toEqual([code]);
		},
	);

	it.each([
		[
			"the action is no longer declared",
			{ action: "schema.gone" },
			LOCAL,
			"action-executor-undeclared",
		],
		[
			"the credential cannot be read",
			{},
			{ ...LOCAL, credentialRef: "owner://GONE" },
			"action-credential-unavailable",
		],
	])("sends nothing when %s", async (_name, asked, declared, code) => {
		const http = vi.fn(answering(200, ""));
		await expect(asking(http, asked, declared).answer).rejects.toMatchObject({
			reason: { code },
		});
		expect(http).not.toHaveBeenCalled();
	});

	it("reads an answer that carries more than the contract asks for", async () => {
		expect(
			await asking(
				answering(
					200,
					JSON.stringify({ ...execution("SUCCEEDED"), message: "3 rows" }),
				),
			).answer,
		).toEqual({ ok: true, value: { status: "succeeded" } });
	});

	it("keeps asking when the recorded failure is for an earlier attempt", async () => {
		expect(
			await asking(answering(200, JSON.stringify(execution("FAILED", 1))), {
				attempt: 2,
			}).answer,
		).toEqual({ ok: true, value: { status: "running" } });
	});
});

describe("declared executors", () => {
	const local = {
		name: "local",
		endpoint: "http://localhost:8080",
		actions: ["schema.apply"],
	};
	it.each([
		[
			"plain HTTP away from this machine",
			[{ ...local, endpoint: "http://executor.example" }],
		],
		[
			"HTTPS without a credential",
			[{ ...local, endpoint: "https://executor.example" }],
		],
		[
			"a credential in the address",
			[
				{
					...local,
					endpoint: "https://user:pass@executor.example",
					credentialRef: "owner://TOKEN",
				},
			],
		],
		[
			"a credential from the environment",
			[{ ...local, credentialRef: "vault://TOKEN" }],
		],
		[
			"a credential name no store can hold",
			[{ ...local, credentialRef: "owner://team/token" }],
		],
		[
			"a port that does not exist",
			[{ ...local, endpoint: "http://localhost:80800" }],
		],
		["one name twice", [local, { ...local, actions: ["other"] }]],
		["one action on two executors", [local, { ...local, name: "second" }]],
	])("refuses %s", (_name, declared) => {
		expect(() => parseActionExecutors(declared)).toThrow();
	});
});
