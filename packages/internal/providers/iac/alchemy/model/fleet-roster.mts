import "./fleet-replay.mts";
import { ok, strictEqual } from "node:assert/strict";
import ts from "typescript";
import { contract, properties } from "./domain-schema.mts";
import { parse, read } from "./routing-syntax.mts";

function returned(fn: ts.Expression | undefined) {
	ok(fn && ts.isArrowFunction(fn) && ts.isBlock(fn.body));
	const last = fn.body.statements.at(-1);
	ok(last && ts.isReturnStatement(last) && last.expression);
	return last.expression;
}
export function verifyRoster(
	context: string,
	solve: (input: string) => string,
) {
	const file = parse(
		read("../dist/domain/backend-routing/FleetAssignment.aggregate.js"),
	);
	const registration = contract(file, "FleetAssignment", "Domain.Aggregate");
	const decisions = properties(registration.get("decide"));
	const replay = properties(registration.get("evolve"));
	const rows = [
		["InitializeFleetAssignment", "initialize"],
		["ProposeBudgetSwitch", "propose"],
		["CompleteSealedSwitch", "finish"],
		["AbortSealedSwitch", "cancel"],
		["PromoteFailoverStandby", "promote"],
	].map(([name, decision]) => {
		ok(name && decision);
		const sent = returned(decisions.get(name));
		ok(ts.isArrayLiteralExpression(sent) && sent.elements.length === 1);
		const event = sent.elements[0];
		ok(event && ts.isNewExpression(event));
		const values = properties(event.arguments?.[0]);
		const state = properties(returned(replay.get(event.expression.getText())));
		function resolve(field: string) {
			let term = state.get(field)?.getText();
			if (!term && field === "sealedAtMs") return "sealed";
			if (!term && field === "target") return "target";
			if (term?.startsWith("event."))
				term = values.get(term.slice(6))?.getText();
			ok(term);
			const symbol = new Map([
				['"Active"', "1"],
				['"SwitchSealed"', "2"],
				["cmd.target", "candidate"],
				["cmd.active", "candidate"],
				["cmd.members", "supplied"],
				["state.members", "prior"],
				["state.target", "target"],
				["state.active", "active"],
				["EPOCH_ONE", "1"],
				["state.epoch", "epoch"],
				["decodeEpochNumber(state.epoch + 1)", "(+ epoch 1)"],
				["cmd.nowMs", "now"],
				["cmd.completedAtMs", "completed"],
				["state.decidedAtMs", "decided"],
			]).get(term);
			ok(symbol, term);
			return symbol;
		}
		return {
			decision,
			phase: resolve("_tag"),
			active: resolve("active"),
			target: resolve("target"),
			members: resolve("members"),
			epoch: resolve("epoch"),
			decided: resolve("decidedAtMs"),
			sealed: resolve("sealedAtMs"),
		};
	});
	const roster = read("FleetRoster.smt2");
	function instantiate(input: string) {
		let script = input;
		for (const key of [
			"decision",
			"phase",
			"active",
			"target",
			"members",
			"epoch",
			"decided",
			"sealed",
		] as const) {
			const expression = rows
				.map((row) => row[key])
				.reduceRight(
					(rest, term, i) => `(ite (= action ${i}) ${term} ${rest})`,
				);
			script = script.replace("@" + key, expression);
		}
		return context + script;
	}
	const proof = instantiate(roster);
	const cut = roster.indexOf("(push)");
	ok(cut > 0);
	const history = instantiate(roster.slice(0, cut) + read("FleetHistory.smt2"));
	strictEqual(solve(history), `unsat${"\nsat".repeat(6)}`);
	for (const [field, term, prior] of [
		["nextE", "epoch", "epoch"],
		["nextE", "(+ epoch 1)", "epoch"],
		["nextD", "decided", "decided"],
		["nextD", "now", "decided"],
		["nextS", "decided", "sealed"],
		["nextV", "version", "version"],
	] as const) {
		const line = history
			.split("\n")
			.find((row) => row.startsWith("(define-fun " + field + " () Int "));
		ok(line);
		const changed = history.replace(
			line,
			`(define-fun ${field} () Int (ite admitted ${term} ${prior}))`,
		);
		strictEqual(solve(changed).split("\n")[0], "sat", field);
	}
	console.log(
		"Emitted fleet epochs and clocks preserve the capacity and chronology premises at every prefix",
	);
	strictEqual(solve(proof), `unsat${"\nsat".repeat(6)}\nunsat\nsat\nsat\nsat`);
	for (const [from, to, index] of [
		["(ite admitted", "(ite true", 0],
		["(ite (= action 0) supplied", "(ite (= action 0) prior", 0],
		["(ite (= action 2) target", "(ite (= action 2) active", 0],
		["(ite (= action 1) candidate", "(ite (= action 1) active", 0],
		["(ite (= action 1) 2", "(ite (= action 1) 1", 0],
		["(not (select roster candidate))", "false", 0],
		["(or hit match)", "hit", 7],
		["(or hit match)", "match", 7],
		["(store seen item true)", "seen", 7],
		["(ite hit first", "(ite hit cursor", 7],
	] as const) {
		ok(proof.includes(from), from);
		strictEqual(solve(proof.replace(from, to)).split("\n")[index], "sat", from);
	}
	console.log(
		"All five emitted fleet decisions and reducers preserve active and sealed roster membership",
	);
}
