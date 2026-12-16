import fc from "fast-check";
import assert from "node:assert/strict";

import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { githubRepo } from "../scripts/github-journey.mts";
import { production } from "../scripts/observe.mts";
import { appKeys } from "../scripts/managed.mts";

import { fixture, repo } from "./github-fixture.mts";
test("only canonical GitHub checkout origins identify the target", () => {
	for (const root of [
		"https://github.com/",
		"git@github.com:",
		"ssh://git@github.com/",
	])
		assert.equal(githubRepo(root + repo + ".git"), repo);
	for (const value of [
		"https://example.org/widget/relay",
		"https://github.com/owner/..",
		"https://github.com/owner/thing?x",
		"https://github.com/owner/thing/another",
		"https://token@github.com/other/repo",
	])
		assert.equal(githubRepo(value), undefined);
});
test("manifest conversion, install, link and restart reuse one verified identity", async () => {
	await using work = await mkdtempDisposable(join(tmpdir(), "journey-"));
	const record = join(work.path, "receipt");
	const { flow, open, start, state, port } = fixture(record);
	const pinned = open(true);
	for (const step of ["review", "create", "install", "authorize"] as const) {
		assert.equal(await pinned.inspect(step), undefined);
		assert.equal(pinned.get().issue, "REPORTED");
	}
	const { query, browser } = await start();
	const bad = new URLSearchParams(query);
	bad.append("state", "other");
	assert.equal(await flow.callback(query, "wrong"), false);
	assert.equal(await flow.callback(bad, browser), false);
	assert.equal(state.conversions, 0);
	assert.deepEqual(
		await Promise.all([
			flow.callback(query, browser),
			flow.callback(query, browser),
		]),
		[true, false],
	);
	assert.deepEqual([...port.names()].sort(), [...appKeys].sort());
	assert.equal(await flow.callback(query, browser), false);
	assert.equal(state.conversions, 1);
	assert.equal(flow.get().action, "install", JSON.stringify(flow.get()));
	assert.deepEqual(await flow.inspect("install"), {
		kind: "navigate",
		url: "https://github.com/apps/fixture/installations/new",
	});
	assert.equal(await flow.inspect("install"), undefined);
	const resumed = open();
	assert.equal(await resumed.inspect("install"), undefined);
	assert.equal(resumed.get().action, "wait");
	state.installed = true;
	state.ready = false;
	await resumed.inspect();
	assert.equal(resumed.get().phase, "installed");
	assert.equal(resumed.get().action, "check");
	state.ready = true;
	state.principal = false;
	assert.equal(await resumed.inspect("authorize"), undefined);
	assert.equal(state.probes, 0);
	state.principal = true;
	assert.deepEqual(await resumed.inspect("authorize"), {
		kind: "navigate",
		url: production + "/ci/app-registration/existing?repository=widget%2Frelay",
	});
	assert.equal(await resumed.inspect("authorize"), undefined);
	state.linked = true;
	const saved = open();
	const previous = state.probes;
	for (const action of [
		"check",
		"review",
		"create",
		"install",
		"authorize",
	] as const) {
		assert.equal(await saved.inspect(action), undefined);
		assert.equal(saved.get().action, "reuse");
	}
	assert.equal(state.probes, previous);
	assert(await saved.confirm());
	state.configured = false;
	assert(!(await saved.confirm()));
	assert.equal(saved.get().issue, "BINDING");
	state.configured = true;
	state.moved = true;
	assert(!(await saved.confirm()));
	assert.equal(saved.get().action, "check");
	state.moved = false;
	state.suspended = true;
	await saved.inspect();
	assert.equal(saved.get().action, "manage");
	state.denied = true;
	assert.equal(await saved.inspect("install"), undefined);
	assert.equal(saved.get().phase, "unknown");
	assert.equal(state.conversions, 1);
	assert.deepEqual(state.unexpected, []);
});
test("partial, expired and ambiguous creation never retry or persist conversion material", async () => {
	for (const outcome of ["lost", "expired", "race", "restart"]) {
		await using work = await mkdtempDisposable(join(tmpdir(), "journey-"));
		const record = join(work.path, "receipt");
		const { flow, open, start, state, port } = fixture(record);
		state.available = false;
		await flow.inspect("review");
		assert.equal(flow.get().phase, "locked");
		state.available = true;
		state.eligible = false;
		await flow.inspect("review");
		assert.equal(flow.get().phase, "locked");
		state.eligible = true;
		const { query, browser } = await start();
		if (outcome === "expired") state.time += 600001;
		if (outcome === "lost") state.malformed = true;
		if (outcome === "race") await port.put(appKeys[0], "prior");
		assert.equal(
			await (outcome === "restart" ? open() : flow).callback(query, browser),
			false,
		);
		const next = open();
		assert.equal(await next.inspect("review"), undefined);
		assert.equal(await next.inspect("create"), undefined);
		assert.equal(state.conversions, outcome === "lost" ? 1 : 0);
		assert.equal(port.names().length, outcome === "race" ? 1 : 0);
		const pending = await readFile(record + ".github", "utf8");
		for (const secret of [
			query.get("state")!,
			browser,
			"example",
			"PRIVATE KEY",
		])
			assert(!pending.includes(secret));
	}
});

test("arbitrary clicks, time, restarts and unavailable providers never reauthorize a linked target", async () => {
	await using work = await mkdtempDisposable(join(tmpdir(), "github-traces-"));
	const { flow, open, start, state, port } = fixture(
		join(work.path, "journal"),
	);
	const { query, browser } = await start();
	assert(await flow.callback(query, browser));
	state.installed = true;
	state.linked = true;
	const record = appKeys.map((key) => port.listVersions(key));
	const versions = await Promise.all(record);
	const observation = fc.record({
		step: fc.constantFrom(
			"create" as const,
			"review" as const,
			"check" as const,
			"cancel" as const,
			"authorize" as const,
			"install" as const,
		),
		restart: fc.boolean(),
		denied: fc.boolean(),
		moved: fc.boolean(),
		available: fc.boolean(),
		ready: fc.boolean(),
		suspended: fc.boolean(),
		advance: fc.nat({ max: 1200000 }),
	});
	await fc.assert(
		fc.asyncProperty(
			fc.array(observation, { minLength: 1, maxLength: 12 }),
			async (trace) => {
				let current = open(true);
				for (const { step, restart, advance, ...inputs } of trace) {
					if (restart) current = open(true);
					Object.assign(state, inputs);
					state.time += advance;
					assert.equal(await current.inspect(step), undefined);
					assert(
						!["create", "install", "authorize"].includes(current.get().action),
					);
					if (
						inputs.ready &&
						inputs.available &&
						!inputs.denied &&
						!inputs.suspended &&
						!inputs.moved
					)
						assert.equal(current.get().action, "reuse");
				}
			},
		),
		{ seed: 191469, numRuns: 100 },
	);
	assert.equal(state.conversions, 1);
	assert.equal(state.probes, 0);
	assert.deepEqual(
		await Promise.all(appKeys.map((key) => port.listVersions(key))),
		versions,
	);
	assert.deepEqual(state.unexpected, []);
});
