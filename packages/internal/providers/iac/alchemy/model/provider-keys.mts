import { ok, strictEqual } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import ts from "typescript";
import { arrow, type Handler, visit } from "./domain-frames.mts";

export function symbolicKeys(source: string) {
	const expanded = source.replaceAll(
		"provider: GhHostedProviderKey",
		"provider: Schema.NonEmptyString",
	);
	ok(expanded !== source);
	return expanded;
}
function checkCopies(fn: Handler, from: string, expected: number) {
	let copies = 0;
	visit(arrow(fn), (node) => {
		if (ts.isPropertyAssignment(node) && node.name.getText() === "provider") {
			strictEqual(node.initializer.getText(), `${from}.provider`);
			copies++;
		}
		if (ts.isPropertyAccessExpression(node) && node.name.text === "provider") {
			const parent = node.parent;
			if (
				ts.isPropertyAssignment(parent) &&
				parent.name.getText() === "provider"
			)
				return;
			ok(
				ts.isBinaryExpression(parent) &&
					/^entry\.provider [!=]== event\.provider$/.test(parent.getText()),
				parent.getText(),
			);
		}
	});
	strictEqual(copies, expected);
}
export async function withProviderKeys(
	source: URL,
	check: (file: URL) => Promise<void>,
) {
	const file = new URL(`${source.href}.${randomUUID()}.mjs`);
	const raw = readFileSync(source, "utf8");
	await verifyProviderKeys(source);
	writeFileSync(file, symbolicKeys(raw), { flag: "wx" });
	try {
		await check(file);
	} finally {
		unlinkSync(file);
	}
}
export async function verifyProviderKeys(source: URL) {
	const library = await import(source.href);
	const original = library.GhRelayRouter.definition;
	for (const name of [
		"SyncGhProviderSpend",
		"RecordGhProviderMiss",
		"ClearGhProviderHealth",
	])
		checkCopies(original.decide[name], "cmd", 1);
	for (const name of [
		"GhProviderSpendSynced",
		"GhProviderMissRecorded",
		"GhProviderHealthCleared",
		"GhProviderTrialStarted",
	])
		checkCopies(
			original.evolve[name],
			"event",
			name === "GhProviderSpendSynced" || name === "GhProviderMissRecorded"
				? 1
				: 0,
		);
	const { GH_HOSTED_PROVIDERS } = await import(
		new URL("./ids.js", source).href
	);
	const valid = Schema.is(original.state);
	const aggregateId = "account";
	for (const provider of GH_HOSTED_PROVIDERS) {
		let state = original.initial;
		for (const command of [
			new library.SyncGhProviderSpend({
				aggregateId,
				provider,
				spentCents: 10,
			}),
			new library.RecordGhProviderMiss({ aggregateId, provider, atMs: 100 }),
			new library.ClearGhProviderHealth({ aggregateId, provider }),
		]) {
			const result = library.GhRelayRouter.predict(state, command, {
				now: DateTime.makeUnsafe(1000),
			});
			strictEqual(result._tag, "Accepted");
			strictEqual(result.events[0].provider, provider);
			ok(valid(result.state));
			state = result.state;
			if (command._tag === "RecordGhProviderMiss") {
				for (const trial of GH_HOSTED_PROVIDERS) {
					const after = original.evolve.GhProviderTrialStarted(
						state,
						new library.GhProviderTrialStarted({ provider: trial, atMs: 101 }),
					);
					ok(valid(after));
					strictEqual(after.providerHealth[0].provider, provider);
					strictEqual(
						after.providerHealth[0].nextTrialAtMs !== null,
						trial === provider,
					);
				}
			}
		}
	}
}
