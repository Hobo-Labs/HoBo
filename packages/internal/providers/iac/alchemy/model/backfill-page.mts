import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const spec = parse(`const api={list:(options)=>Effect.sync(()=>{
const out=[];
for(const key of [...data.keys()].sort()){
if($prefix)continue;
if($cursor)continue;
out.push([key,data.get(key)]);
if($stop)break;
}
return out;
})};`);
function listing(source: ts.Node) {
	const nodes: ts.Node[] = [];
	function visit(node: ts.Node) {
		if (
			ts.isPropertyAssignment(node) &&
			node.name.getText() === "list" &&
			node.getText().includes("data.keys()")
		)
			nodes.push(node);
		ts.forEachChild(node, visit);
	}
	visit(source);
	strictEqual(nodes.length, 1);
	const first = nodes[0];
	ok(first);
	return first;
}
const { capture, match } = matcher();
match(
	listing(spec),
	listing(parse(read("../node_modules/@alchemy.run/domain/lib/InMemory.js"))),
);
const emit = translator(
	new Map(
		Object.entries({
			"key.startsWith(options.prefix)": "matches",
			"options.startAfter !== undefined": "cursor",
			"options.limit !== undefined": "bounded",
			key: "key",
			"options.startAfter": "start",
			"options.limit": "limit",
			"out.length": "length",
		}),
	),
);
const page = read("BackfillListing.smt2").replace(
	/@(\w+)/g,
	(_, id: string) => {
		const guard = capture.get(`$${id}`);
		ok(guard);
		return emit(guard);
	},
);
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(check(page), `unsat${"\nsat".repeat(5)}`);
for (const [from, to] of [
	["(not matches)", "false"],
	["(<= key start)", "(< key start)"],
	["(and cursor", "(and true"],
	["(>= length limit)", "(> length limit)"],
	["(and bounded (>= length limit))", "(>= length limit)"],
	["(ite skip 0 1)", "1"],
	["(ite skip previous key)", "previous"],
	["(- total length)", "total"],
] as const)
	strictEqual(check(page.replace(from, to)).split("\n")[0], "sat", from);
