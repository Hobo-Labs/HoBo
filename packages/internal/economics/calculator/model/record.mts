import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { Schema } from "./schema.mts";

export function recordsProof(schemas: ReadonlyMap<string, Schema>) {
	const rows: string[] = [];
	const answers: string[] = [];
	const remaining = new Set<string>();
	const verified = new Set<string>();
	function visit(name: string) {
		if (verified.has(name)) return;
		ok(!remaining.has(name), name);
		remaining.add(name);
		const schema = schemas.get(name);
		ok(schema, name);
		for (const field of Object.values(schema.properties ?? {})) {
			const ref = field.$ref ?? field.items?.$ref ?? field.allOf?.[0]?.$ref;
			if (ref) visit(ref.slice("#/$defs/".length));
		}
		remaining.delete(name);
		verified.add(name);
	}
	for (const name of schemas.keys()) visit(name);
	function query(condition: string, result: "sat" | "unsat") {
		rows.push(`(push)(assert ${condition})(check-sat)(pop)`);
		answers.push(result);
	}
	function record(name: string, fields: string[], required: string[]) {
		const schema = schemas.get(name);
		ok(schema?.properties && schema.additionalProperties === false, name);
		rows.push("(push)(declare-const object Bool)(declare-const extra Bool)");
		function index(key: string) {
			const i = fields.indexOf(key);
			ok(i >= 0, key);
			return i;
		}
		for (const [i] of fields.entries())
			rows.push(`(declare-const p${i} Bool)(declare-const v${i} Bool)`);
		const truth = Object.keys(schema.properties).map((key) => {
			const i = index(key);
			return schema.required?.includes(key)
				? `(and p${i} v${i})`
				: `(=> p${i} v${i})`;
		});
		rows.push(
			`(define-fun expected () Bool (and object (not extra) ${truth.join(" ")}))`,
		);
		const missing = required.map((key) => `(not p${index(key)})`);
		rows.push(`(define-fun missing () Bool (or false ${missing.join(" ")}))`);
		let result = "true";
		for (let i = fields.length - 1; i >= 0; i--)
			result = `(ite (ite p${i} v${i} true) ${result} false)`;
		rows.push(
			`(define-fun accepted () Bool (ite object (ite missing false (ite extra false ${result})) false))`,
		);
		query("(distinct accepted expected)", "unsat");
		query("accepted", "sat");
		query("(and object extra (not missing) (not accepted))", "sat");
		for (const [i, key] of fields.entries()) {
			const rest = fields
				.map((_, j) => (j === i ? "true" : `(and p${j} v${j})`))
				.join(" ");
			query(
				`(and object (not extra) ${rest} p${i} (not v${i}) (not accepted))`,
				"sat",
			);
			query(
				`(and object (not extra) ${rest} (not p${i}) ${required.includes(key) ? "(not accepted)" : "accepted"})`,
				"sat",
			);
		}
		rows.push("(pop)");
	}
	function finish() {
		rows.push(`(push)
 (declare-const grant Bool)(declare-const present Bool)
 (declare-const number Bool)(declare-const expiry Real)(declare-const childErrors Int)
 (assert (= grant (= childErrors 0)))(assert (>= childErrors 0))
 (define-fun actual () Bool (ite (= childErrors 0)
   (ite (not present) false
   (ite (and number (is_int expiry)) (ite (> expiry 4294967295) false (not (< expiry 0))) false)) false))
 (define-fun requiredExpiry () Bool (and grant present number (is_int expiry) (<= 0 expiry) (< expiry 4294967296)))`);
		query("(distinct actual requiredExpiry)", "unsat");
		query("(and actual (= expiry 4294967295))", "sat");
		query("(and grant (not present) (not actual))", "sat");
		query("(and (not grant) present number (= expiry 0) (not actual))", "sat");
		rows.push("(pop)");
		ok(answers.length);
		const output = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
			input: rows.join("\n"),
			encoding: "utf8",
		});
		strictEqual(output.trim(), answers.join("\n"));
		console.log(
			verified.size,
			"acyclic schema definitions and",
			answers.length,
			"record equivalence and branch queries checked",
		);
	}
	return { record, finish };
}
