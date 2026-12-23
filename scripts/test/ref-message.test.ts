import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { REF_TREE_PATH, writeRefMessage } from "../ci/ref-message.mts";
import {
	asObject,
	type JsonValue,
	parseJson,
	REF_READ_ATTEMPTS,
	REF_READ_TIMEOUT_MS,
	readRefMessage,
} from "../ci/runner-routing.mts";

type Answer = { status: number; body: JsonValue };
const recorded = asObject(
	parseJson(
		readFileSync(
			new URL("./fixtures/ref-message/git-data-api.json", import.meta.url),
			"utf8",
		),
	),
);
/** One recorded answer; `ref` has no status of its own (200 or 201). */
function answer(name: string): Answer {
	const entry = asObject(recorded?.[name]);
	const body = entry?.body;
	assert.ok(entry && body !== undefined, `recorded answer ${name}`);
	return { status: Number(entry.status ?? 200), body };
}
const API = "https://api.github.test";
const REPOSITORY = "Hobo-Labs/HoBo";
const REF = "refs/hobo/record";
const MESSAGE = JSON.stringify({ record: "first" });

/** Fills a recorded answer's placeholders. */
function fill(
	template: JsonValue,
	values: Readonly<Record<string, string>>,
): JsonValue {
	let text = JSON.stringify(template);
	for (const [name, value] of Object.entries(values))
		text = text.replaceAll(name, JSON.stringify(value).slice(1, -1));
	const filled = parseJson(text);
	assert.ok(filled !== undefined);
	return filled;
}
const sha = (text: string) => createHash("sha1").update(text).digest("hex");

/**
 * A fake repository answering the Git Data API calls with the recorded
 * answers: refs, parentless commits and trees, kept in memory. `main` is the
 * recorded head.
 */
function fakeGithub(options: { slow?: boolean } = {}) {
	const refs = new Map<string, string>([
		["heads/main", "e7c50e35bb9d9c3e184957c0709e531a10201978"],
	]);
	const commits = new Map<string, { message: string; tree: string }>();
	const trees = new Set<string>();
	const calls: string[] = [];
	const json = (recordedAnswer: Answer) =>
		new Response(JSON.stringify(recordedAnswer.body), {
			status: recordedAnswer.status,
			headers: { "content-type": "application/json" },
		});
	const fetchFake: typeof fetch = async (url, init) => {
		const method = init?.method ?? "GET";
		const path = String(url).slice(`${API}/repos/${REPOSITORY}/git`.length);
		calls.push(`${method} ${path}`);
		assert.equal(
			String(url).startsWith(`${API}/repos/${REPOSITORY}/git/`),
			true,
		);
		const headers = new Headers(init?.headers);
		assert.equal(headers.get("authorization"), "Bearer test-token");
		assert.equal(headers.get("x-github-api-version"), "2022-11-28");
		if (options.slow)
			await new Promise((resolve, reject) => {
				const timer = setTimeout(resolve, 5_000);
				init?.signal?.addEventListener("abort", () => {
					clearTimeout(timer);
					reject(init.signal?.reason);
				});
			});
		const body = init?.body ? JSON.parse(String(init.body)) : undefined;
		const refAnswer = (name: string) =>
			json({
				status: 200,
				body: fill(answer("ref").body, {
					REF: `refs/${name}`,
					COMMIT_SHA: refs.get(name) ?? "",
				}),
			});
		let match = /^\/ref\/(.+)$/u.exec(path);
		if (method === "GET" && match?.[1]) {
			const name = match[1];
			if (!refs.has(name)) return json(answer("getRefMissing"));
			if (name === "heads/main") return json(answer("getRef"));
			return refAnswer(name);
		}
		match = /^\/commits\/([0-9a-f]{40})$/u.exec(path);
		if (method === "GET" && match?.[1]) {
			if (match[1] === refs.get("heads/main")) return json(answer("getCommit"));
			const commit = commits.get(match[1]);
			if (!commit) return json(answer("getRefMissing"));
			return json({
				status: 200,
				body: fill(answer("createCommit").body, {
					COMMIT_SHA: match[1],
					TREE_SHA: commit.tree,
					MESSAGE: commit.message,
				}),
			});
		}
		if (method === "POST" && path === "/trees") {
			assert.deepEqual(
				body.tree.map((entry: { path: string }) => entry.path),
				[REF_TREE_PATH],
			);
			const tree = sha(JSON.stringify(body.tree));
			trees.add(tree);
			return json({
				status: 201,
				body: fill(answer("createTree").body, {
					TREE_SHA: tree,
					BLOB_SHA: sha(body.tree[0].content),
				}),
			});
		}
		if (method === "POST" && path === "/commits") {
			assert.deepEqual(body.parents, []);
			assert.equal(trees.has(body.tree), true);
			const commit = sha(`${body.tree}\n${body.message}\n${commits.size}`);
			commits.set(commit, { message: body.message, tree: body.tree });
			return json({
				status: 201,
				body: fill(answer("createCommit").body, {
					COMMIT_SHA: commit,
					TREE_SHA: body.tree,
					MESSAGE: body.message,
				}),
			});
		}
		match = /^\/refs\/(.+)$/u.exec(path);
		if (method === "PATCH" && match?.[1]) {
			assert.equal(body.force, true);
			if (!refs.has(match[1])) return json(answer("updateRefMissing"));
			refs.set(match[1], body.sha);
			return refAnswer(match[1]);
		}
		if (method === "POST" && path === "/refs") {
			const name = String(body.ref).replace(/^refs\//u, "");
			refs.set(name, body.sha);
			const created = refAnswer(name);
			return new Response(await created.text(), { status: 201 });
		}
		if (method === "DELETE" && match?.[1]) {
			refs.delete(match[1]);
			return new Response(null, { status: 204 });
		}
		return new Response("{}", { status: 404 });
	};
	return { fetch: fetchFake, refs, calls };
}

const io = (github: ReturnType<typeof fakeGithub>) => ({
	apiUrl: API,
	repository: REPOSITORY,
	token: "test-token",
	fetch: github.fetch,
});

describe("a ref message's Git Data API calls (recorded fake)", () => {
	it("reads nothing when the ref does not exist", async () => {
		const github = fakeGithub();
		assert.deepEqual(await readRefMessage({ ...io(github), ref: REF }), {
			kind: "none",
			why: "no such ref",
		});
		assert.deepEqual(github.calls, ["GET /ref/hobo/record"]);
	});

	it("writes a parentless commit and creates the ref the first time, then moves it", async () => {
		const github = fakeGithub();
		const first = await writeRefMessage({
			...io(github),
			ref: REF,
			message: MESSAGE,
		});
		assert.deepEqual(
			first.calls.map(
				(entry) =>
					`${entry.method} ${entry.path.split("/git")[1]} ${entry.status}`,
			),
			[
				"POST /trees 201",
				"POST /commits 201",
				"PATCH /refs/hobo/record 422",
				"POST /refs 201",
			],
		);
		const second = await writeRefMessage({
			...io(github),
			ref: REF,
			message: MESSAGE.replace("first", "second"),
			treeSha: first.treeSha,
		});
		assert.deepEqual(
			second.calls.map((entry) => `${entry.method} ${entry.status}`),
			["POST 201", "PATCH 200"],
		);
		assert.equal(github.refs.get("hobo/record"), second.commitSha);
	});

	it("reads back what was written, in two GET calls", async () => {
		const github = fakeGithub();
		const { commitSha } = await writeRefMessage({
			...io(github),
			ref: REF,
			message: MESSAGE,
		});
		github.calls.length = 0;
		assert.deepEqual(await readRefMessage({ ...io(github), ref: REF }), {
			kind: "found",
			sha: commitSha,
			text: MESSAGE,
		});
		assert.deepEqual(github.calls, [
			"GET /ref/hobo/record",
			`GET /commits/${commitSha}`,
		]);
	});

	it("gives up within its time limit, which is three seconds unless the caller sets one", async (context) => {
		const github = fakeGithub({ slow: true });
		const started = Date.now();
		const late = { kind: "none", why: "the ref was not read in time" };
		assert.deepEqual(
			await readRefMessage({ ...io(github), ref: REF, timeoutMs: 100 }),
			late,
		);
		assert.equal(Date.now() - started < 3_000, true);
		const controller = new AbortController();
		const timeout = context.mock.method(
			AbortSignal,
			"timeout",
			() => controller.signal,
		);
		const hanging: typeof fetch = (_, init) => {
			assert.equal(init?.signal, controller.signal);
			controller.abort(new DOMException("request timed out", "TimeoutError"));
			return Promise.reject(controller.signal.reason);
		};
		assert.deepEqual(
			await readRefMessage({ ...io(github), ref: REF, fetch: hanging }),
			late,
		);
		assert.equal(REF_READ_TIMEOUT_MS, 3_000);
		assert.deepEqual(
			timeout.mock.calls.map((call) => call.arguments),
			[[3_000]],
		);
	});
});

describe("reading a ref message through GitHub failures", () => {
	const COMMIT = "5".repeat(40);
	const REF_SUFFIX = "/git/ref/hobo/record";
	const COMMIT_SUFFIX = `/git/commits/${COMMIT}`;
	const FOUND = { kind: "found", sha: COMMIT, text: MESSAGE };
	const failed = (status: number, headers: Record<string, string> = {}) =>
		Response.json({ message: "no" }, { status, headers });
	const readThrough = async (
		failures: ReadonlyMap<string, Response | Error>,
	) => {
		const asked: string[] = [];
		const left = new Map(failures);
		const get: typeof fetch = async (url) => {
			const path = String(url);
			asked.push(path);
			for (const [suffix, answer] of left)
				if (path.endsWith(suffix)) {
					left.delete(suffix);
					if (answer instanceof Error) throw answer;
					return answer;
				}
			return path.endsWith(REF_SUFFIX)
				? Response.json({ object: { type: "commit", sha: COMMIT } })
				: Response.json({ sha: COMMIT, message: MESSAGE });
		};
		const read = await readRefMessage({
			apiUrl: API,
			repository: REPOSITORY,
			token: "test-token",
			ref: REF,
			fetch: get,
		});
		return { read, asked };
	};

	it("reads the message when GitHub answers 503 once at either call (#1975)", async () => {
		for (const suffix of [REF_SUFFIX, COMMIT_SUFFIX]) {
			const { read, asked } = await readThrough(
				new Map([[suffix, failed(503)]]),
			);
			assert.deepEqual(read, FOUND, suffix);
			assert.equal(asked.filter((url) => url.endsWith(suffix)).length, 2);
		}
	});

	it("waits the Retry-After GitHub gives when it fits the time limit, and no longer", async () => {
		const startedMs = performance.now();
		const soon = await readThrough(
			new Map([[REF_SUFFIX, failed(503, { "retry-after": "1" })]]),
		);
		const tookMs = performance.now() - startedMs;
		assert.deepEqual(soon.read, FOUND);
		assert.ok(tookMs >= 900, `took ${tookMs} ms`);
		const late = await readThrough(
			new Map([[REF_SUFFIX, failed(503, { "retry-after": "120" })]]),
		);
		assert.deepEqual(late.read, {
			kind: "none",
			why: "the ref could not be read (HTTP 503)",
		});
		assert.equal(late.asked.length, 1);
	});

	it("retries a dropped connection and 5xx or 429 answers, never a 4xx answer", async () => {
		const dropped = await readThrough(
			new Map([[REF_SUFFIX, new TypeError("fetch failed")]]),
		);
		assert.deepEqual(dropped.read, FOUND);
		for (const status of [429, 500, 502, 504]) {
			const { read } = await readThrough(
				new Map([[REF_SUFFIX, failed(status)]]),
			);
			assert.deepEqual(read, FOUND, `HTTP ${status} was not retried`);
		}
		for (const status of [401, 403, 422]) {
			const { read, asked } = await readThrough(
				new Map([[REF_SUFFIX, failed(status)]]),
			);
			assert.deepEqual(read, {
				kind: "none",
				why: `the ref could not be read (HTTP ${status})`,
			});
			assert.equal(asked.length, 1);
		}
	});

	it("stops after three tries at a GitHub API that keeps answering 503", async () => {
		let asked = 0;
		const startedMs = performance.now();
		const read = await readRefMessage({
			apiUrl: API,
			repository: REPOSITORY,
			token: "test-token",
			ref: REF,
			fetch: async () => {
				asked += 1;
				return failed(503);
			},
		});
		const tookMs = performance.now() - startedMs;
		assert.deepEqual(read, {
			kind: "none",
			why: "the ref could not be read (HTTP 503)",
		});
		assert.equal(asked, REF_READ_ATTEMPTS);
		assert.ok(tookMs < REF_READ_TIMEOUT_MS, `took ${tookMs} ms`);
	});
});
