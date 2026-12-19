import { verifyUriBlocks } from "./uri-blocks.mts";
import "./rivet-gate.mts";
import "./input-gate.mts";
import "./backfill-page.mts";
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { FleetId } from "../dist/domain/backend-routing/ids.js";
import { RoutingSignal } from "../dist/domain/backend-routing/RoutingSignal.aggregate.js";
import { TrafficRouteId } from "../dist/domain/stations/ids.js";
import { TrafficRoute } from "../dist/domain/stations/TrafficRoute.aggregate.js";
import { verifyDiscovery } from "./backfill-pass.mts";
import { schemaValue } from "./domain-schema.mts";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const script = read("RoutingKey.smt2");
const prove = (first: number, last: number) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
		input: script
			.replace("@first", String(first))
			.replace("@last", String(last)),
		encoding: "utf8",
	}).trim();
for (const [folder, name, codec] of [
	["backend-routing", "FleetId", FleetId],
	["stations", "TrafficRouteId", TrafficRouteId],
] as const) {
	const ids = parse(read("../dist/domain/" + folder + "/ids.js"));
	const expr = schemaValue(ids, name);
	const expected = schemaValue(
		parse(
			'const key=Schema.NonEmptyString.check(Schema.isPattern($range)).pipe(Schema.brand("' +
				name +
				'"));',
		),
		"key",
	);
	const { match, capture } = matcher();
	match(expected, expr);
	const literal = capture.get("$range");
	ok(literal && ts.isRegularExpressionLiteral(literal));
	const parts =
		/^\/\^\[\^\\u([0-9a-fA-F]{4})-\\u([0-9a-fA-F]{4})\]\+\$\/u$/.exec(
			literal.getText(),
		);
	ok(parts?.[1] && parts[2]);
	const first = Number.parseInt(parts[1], 16),
		last = Number.parseInt(parts[2], 16);
	strictEqual(prove(first, last), "unsat\nsat\nsat\nsat\nsat");
	for (const [a, b] of [
		[first - 1, last],
		[first + 1, last],
		[first, last - 1],
		[first, last + 1],
	] as const)
		strictEqual(prove(a, b).split("\n")[0], "sat");
	throws(() => codec.make(""));
	for (const key of [
		"a\ud800",
		"\udfff",
		"x\ud800y",
		"\udc00\ud800",
		"\ud800\ud801\udc00",
	]) {
		throws(() => encodeURIComponent(key), URIError);
		throws(() => codec.make(key));
	}
	for (const key of [
		"\0",
		"a/b%:",
		"\ud7ff",
		"\ue000",
		"\ud800\udc00",
		"\udbff\udfff",
		"🚄\n",
	])
		strictEqual(decodeURIComponent(encodeURIComponent(codec.make(key))), key);
}
console.log(
	"Fleet and station identifier filters accept exactly nonempty URI-encodable UTF-16",
);
export function keyChecks(file: "TrafficRoute" | "RoutingSignal") {
	const station = file === "TrafficRoute";
	const aggregate = station ? TrafficRoute : RoutingSignal;
	const codec = station ? TrafficRouteId : FleetId;
	strictEqual(aggregate.definition.id, codec);
	const fields = [];
	for (const command of aggregate.definition.commands) {
		strictEqual(command.fields.aggregateId, codec);
		fields.push(
			command.tag +
				String.raw`.aggregateId: a string matching the RegExp ^[^\uD800-\uDFFF]+$`,
		);
	}
	return fields;
}
function namespace(value: string) {
	return Array.from(value).reduceRight(
		(suffix, c) => `(put ${c.charCodeAt(0)} ${suffix})`,
		"s",
	);
}
function verifyBackfill(path: string) {
	const src = read(`../node_modules/@alchemy.run/domain/${path}`);
	const module = ts.createSourceFile(path, src, ts.ScriptTarget.ES2022, true);
	const entries = new Map<string, ts.Expression[]>();
	function visit(node: ts.Node) {
		if (ts.isVariableDeclaration(node) && node.initializer) {
			const name = node.name.getText();
			entries.set(name, [...(entries.get(name) ?? []), node.initializer]);
		}
		ts.forEachChild(node, visit);
	}
	visit(module);
	verifyPages(module, get);
	if (path.endsWith(".js")) verifyBarrier(module, get("init"));
	function get(name: string) {
		const values = entries.get(name);
		strictEqual(values?.length, 1, name);
		const expr = values?.[0];
		ok(expr);
		return expr;
	}
	strictEqual(get("enc").getText(), "encodeURIComponent");
	function format(name: string, ...fields: string[]) {
		const expr = get(name);
		ok(ts.isArrowFunction(expr));
		strictEqual(
			expr.parameters.map((p) => p.name.getText()).join(","),
			name === "feedKey"
				? "target,stream"
				: name === "refKey"
					? "ref"
					: "target",
		);
		const body = expr.body;
		ok(ts.isTemplateExpression(body));
		strictEqual(body.templateSpans.length, fields.length);
		for (const [i, span] of body.templateSpans.entries())
			strictEqual(span.expression.getText(), fields[i]);
		return [
			body.head.text,
			...body.templateSpans.map((span) => span.literal.text),
		];
	}
	const [scanner, separator] = format("keysPrefix", "enc(target)");
	ok(scanner && separator && separator.length === 1);
	const [feed, split, end] = format("feedKey", "T(target)", "enc(stream)");
	ok(feed);
	strictEqual(split, separator);
	strictEqual(end, "");
	const wrapper = get("T");
	ok(ts.isArrowFunction(wrapper));
	strictEqual(wrapper.parameters.length, 1);
	strictEqual(wrapper.parameters[0]?.name.getText(), "target");
	strictEqual(wrapper.body.getText(), "enc(target)");
	strictEqual(scanner, "bf:sk:");
	strictEqual(feed, "bf:f:");
	deepStrictEqual(format("refKey", "enc(ref.source)", "enc(ref.id)"), [
		"",
		separator,
		"",
	]);
	verifyUriBlocks(separator);
	for (const fragment of [
		`keys[\`\${keysPrefix(target)}\${enc(key)}\`] = true;`,
		"prefix: keysPrefix(target),",
		"const key = decodeURIComponent(row.slice(keysPrefix(target).length));",
	])
		strictEqual(src.split(fragment).length, 2, fragment);
	const program = read("BackfillKeys.smt2")
		.replace("@delimiter", String(separator.charCodeAt(0)))
		.replace("@scanner", namespace(scanner))
		.replace("@feed", namespace(feed));
	function check(input: string) {
		return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
			input,
			encoding: "utf8",
		}).trim();
	}
	strictEqual(
		check(program),
		"unsat\nunsat\nunsat\nsat\nunsat\nunsat\nunsat\nsat\nsat",
	);
	for (const [from, to, index] of [
		["() Int 58", "() Int 59", 0],
		["(distinct h 58)", "true", 1],
		["(= (suffix second) y)", "true", 2],
		["(cut (tail p) (tail s))", "(tail s)", 1],
		[namespace(feed), namespace(scanner), 6],
		[namespace(scanner), namespace(feed), 6],
	] as const)
		strictEqual(
			check(program.replace(from, to)).split("\n")[index],
			"sat",
			from,
		);
}
for (const path of ["lib/Backfill.js", "src/Backfill.ts"]) verifyBackfill(path);
function verifyPages(
	module: ts.SourceFile,
	get: (name: string) => ts.Expression,
) {
	const scans: ts.WhileStatement[] = [];
	function walk(n: ts.Node) {
		if (
			ts.isWhileStatement(n) &&
			n.statement.getText().includes("prefix: keysPrefix(target)")
		)
			scans.push(n);
		ts.forEachChild(n, walk);
	}
	walk(module);
	strictEqual(scans.length, 1);
	const loop = scans[0];
	ok(loop && ts.isBlock(loop.parent));
	const generator = loop.parent.parent;
	ok(ts.isFunctionExpression(generator) && generator.asteriskToken);
	const call = generator.parent;
	ok(
		ts.isCallExpression(call) &&
			call.expression.getText() === "Effect.gen" &&
			call.arguments.length === 1,
	);
	const method = call.parent;
	ok(ts.isArrowFunction(method) && ts.isPropertyAssignment(method.parent));
	strictEqual(method.parent.name.getText(), "ready");
	strictEqual(
		method.parameters.map((p) => p.name.getText()).join(","),
		"target,waitMillis",
	);
	const typed = module.fileName.endsWith(".ts");
	const block = loop.parent.statements;
	strictEqual(block.at(-1), loop);
	const { match, capture } = matcher();
	const fn = ts.createSourceFile(
		"scan.ts",
		`function* scan(){const until=$until;let after${typed ? ": string | undefined" : ""};
let done=true;
while(true){
const rows=yield* storage.list({
prefix:keysPrefix(target),
...(after===undefined?{}:{startAfter:after}),
limit:$limit,
});
if($empty)return done;
const settled=yield* Effect.forEach(rows,([row])=>Effect.gen(function*(){
const key=decodeURIComponent(row.slice(keysPrefix(target).length));
while(true){
const left=$left;
const wait=Math.max(0,Math.min(RELAY_KEY_WAIT_MS,left));
const result=yield* net.consumer.ready(target,key,wait).pipe(Effect.timeout(\`\${$timeout} millis\`),Effect.orDie);
if($accepted)return true;
if($expired)return false;
}
}),{concurrency:limits.concurrency}${typed ? "," : ""});
done=$done;
after=rows[$row]${typed ? "!" : ""}[0];
}}`,
		ts.ScriptTarget.ES2022,
		true,
	).statements[0];
	ok(fn && ts.isFunctionDeclaration(fn) && fn.body);
	const grammar = fn.body;
	for (const [i, item] of grammar.statements.entries()) {
		const actual = block[block.length - grammar.statements.length + i];
		ok(actual);
		match(item, actual);
	}
	const emit = translator(
		new Map([
			["yield* Clock.currentTimeMillis", "now"],
			["wait", "wait"],
			["waitMillis", "budget"],
			["until", "until"],
			["CALL_TIMEOUT_MS", "20000"],
			["result", "reply"],
			['"settled"', "1"],
			["rows.length", "size"],
			["0", "0"],
			["1", "1"],
			["done", "done"],
			["settled.every(Boolean)", "pageOK"],
		]),
	);
	const program = read("BackfillPage.smt2").replace(
		/@(\w+)/g,
		(_, key: string) => {
			const node = capture.get("$" + key);
			ok(node);
			if (key === "limit") {
				ok(ts.isNumericLiteral(node));
				strictEqual(node.text, "256");
				return node.text;
			}
			return emit(node);
		},
	);
	const check = (input: string) =>
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
			input,
			encoding: "utf8",
		}).trim();
	function millis(name: string) {
		const value = get(name);
		ok(ts.isNumericLiteral(value));
		return value.text;
	}
	strictEqual(millis("CALL_TIMEOUT_MS"), "20000");
	const readiness = read("BackfillReady.smt2").replace(
		/@(\w+)/g,
		(_, key: string) => {
			if (key === "cap") return millis("RELAY_KEY_WAIT_MS");
			const node = capture.get("$" + key);
			ok(node, key);
			const term = emit(node);
			return key === "until"
				? term.replace(/\bnow\b/g, "start")
				: key === "expired"
					? term.replace(/\bnow\b/g, "checked")
					: term;
		},
	);
	strictEqual(check(readiness), "unsat" + "\nsat".repeat(6));
	for (const [from, to] of [
		["(+ start budget)", "start"],
		["(- until now)", "(- now until)"],
		["(> left 10000)", "false"],
		["(+ wait 20000)", "20000"],
		["(= reply 1)", "true"],
		["(>= checked until)", "(> checked until)"],
		[
			"(ite accepted 1 (ite expired 0 2))",
			"(ite expired 0 (ite accepted 1 2))",
		],
		["(and done pageOK)", "pageOK"],
		["(and done pageOK)", "done"],
	] as const)
		strictEqual(check(readiness.replace(from, to)).split("\n")[0], "sat", from);
	strictEqual(check(program), "unsat\nsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(+ cursor 1)", "cursor"],
		["(- size 1)", "0"],
		["(- size 1)", "size"],
		["(and done pageOK)", "pageOK"],
		["(and done pageOK)", "done"],
		["empty () Bool (= size 0)", "empty () Bool (< size 256)"],
	] as const)
		strictEqual(check(program.replace(from, to)).split("\n")[0], "sat", from);
}

function verifyBarrier(module: ts.SourceFile, init: ts.Expression) {
	const marked = `yield* storage.exclusive(Effect.gen(function*(){
const current=yield* getState(target);
if(current!==undefined&&!current.readied)
yield* storage.put({[stateKey(target)]:{...current,readied:true}});
}));`;
	const pattern = parse(`function* barrier(){
if($known)return true;
if($inactive)return false;
const phase=yield* net.run.phase(target);
if(phase!=="ready"&&phase!=="complete")return false;
${marked}
return true;
}
function* reader(){
${marked}
const until=(yield* Clock.currentTimeMillis)+waitMillis;
let after;
let done=true;
while(true){}
}
function* writer(){
const keys={};
for(const key of byKey.keys())keys[\`\${keysPrefix(target)}\${enc(key)}\`]=true;
yield* storage.exclusive(storage.put(keys));
const current=yield* getState(target);
if(current===undefined||current.through!==state.through)return {pushed:state.scanned,next:"now"};
if(yield* pastBarrier(target,current))
yield* Effect.forEach(byKey.keys(),(key)=>bounded(net.consumer.ready(target,key,0)).pipe(Effect.orDie),{concurrency:limits.concurrency,discard:true});
yield* storage.exclusive(Effect.gen(function*(){
const latest=yield* getState(target);
if(latest!==undefined&&latest.through===state.through)
yield* storage.put({[stateKey(target)]:{...latest,through}});
}));
}`);
	const { match, capture } = matcher();
	const initial =
		parse(`const init=(target,ref,kicked=false)=>storage.exclusive(Effect.gen(function*(){
const state=yield* getState(target);
if($existing)return state;
const fresh={ref,through:0,scanned:false,live:false,...(kicked?{kicked}:{}),};
yield* storage.put({[stateKey(target)]:fresh});
return fresh;
}));`).statements[0];
	ok(initial && ts.isVariableStatement(initial));
	const expected = initial.declarationList.declarations[0]?.initializer;
	ok(expected);
	match(expected, init);
	const bodies: ts.Block[] = [];
	const writes: string[] = [];
	const starts: string[] = [];
	const calls: string[] = [];
	function walk(node: ts.Node) {
		if (ts.isCallExpression(node) && node.expression.getText() === "init") {
			let owner: ts.Node = node;
			while (!ts.isPropertyAssignment(owner) && owner.parent)
				owner = owner.parent;
			ok(ts.isPropertyAssignment(owner));
			calls.push(
				owner.name.getText() + " " + node.getText().replaceAll(/\s/g, ""),
			);
		}
		if (
			ts.isVariableDeclaration(node) &&
			node.name.getText() === "started" &&
			node.initializer?.getText().includes("current.through")
		)
			starts.push(node.initializer.getText().replaceAll(/\s/g, ""));
		if (
			ts.isComputedPropertyName(node) &&
			node.expression.getText() === "stateKey(target)" &&
			ts.isPropertyAssignment(node.parent)
		) {
			writes.push(node.parent.initializer.getText().replaceAll(/\s/g, ""));
		}
		if (
			ts.isFunctionExpression(node) &&
			node.asteriskToken &&
			ts.isCallExpression(node.parent) &&
			ts.isArrowFunction(node.parent.parent)
		) {
			const owner = node.parent.parent.parent;
			if (
				ts.isVariableDeclaration(owner) &&
				owner.name.getText() === "pastBarrier"
			) {
				ok(!bodies[0]);
				bodies[0] = node.body;
			}
			if (
				ts.isPropertyAssignment(owner) &&
				owner.name.getText() === "ready" &&
				node.body.getText().includes("keysPrefix(target)")
			) {
				ok(!bodies[1]);
				bodies[1] = node.body;
			}
		}
		if (
			ts.isVariableDeclaration(node) &&
			node.name.getText() === "keys" &&
			ts.isVariableStatement(node.parent.parent) &&
			ts.isBlock(node.parent.parent.parent) &&
			node.parent.parent.parent
				.getText()
				.includes("pastBarrier(target, current)")
		) {
			ok(!bodies[2]);
			bodies[2] = node.parent.parent.parent;
		}
		ts.forEachChild(node, walk);
	}
	walk(module);
	strictEqual(
		starts.join(""),
		"{...current,started:true,through:Math.max(current.through,cursor)}",
	);
	deepStrictEqual(calls, [
		"scan init(target,ref)",
		"kick init(target,ref,true)",
	]);
	deepStrictEqual(writes, [
		"started",
		"{...current,readied:true}",
		"fresh",
		"{...latest,through}",
		'{...current,scanned:true,live:handoff==="live"}',
		"{...current,readied:true}",
	]);
	for (const [i, fn] of pattern.statements.entries()) {
		const actual = bodies[i];
		ok(actual && ts.isFunctionDeclaration(fn) && fn.body);
		if (i === 0) {
			match(fn.body, actual);
			continue;
		}
		if (i === 1) {
			const last = actual.statements.at(-1);
			ok(
				last &&
					ts.isWhileStatement(last) &&
					last.statement.getText().includes("prefix: keysPrefix(target)"),
			);
			strictEqual(actual.statements.length, fn.body.statements.length);
			for (const [j, item] of fn.body.statements.slice(0, -1).entries()) {
				const stmt = actual.statements[j];
				ok(stmt);
				match(item, stmt);
			}
			continue;
		}
		const start = actual.statements.findIndex(
			(n) => n.getText() === "const keys = {};",
		);
		ok(
			start > 0 &&
				actual.statements[start - 1]
					?.getText()
					.includes("net.consumer.push(target, key, deliveries)"),
		);
		for (const [j, statement] of fn.body.statements.entries()) {
			const part = actual.statements[start + j];
			ok(part);
			match(statement, part);
		}
	}
	const emit = translator(
		new Map([
			["state.readied", "readied"],
			["state.kicked", "kicked"],
			["state", "existsNow"],
			["undefined", "false"],
		]),
	);
	const program = read("BackfillBarrier.smt2").replace(
		/@(\w+)/g,
		(_, key: string) => {
			const node = capture.get("$" + key);
			ok(node);
			return emit(node);
		},
	);
	const check = (input: string) =>
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
			input,
			encoding: "utf8",
		}).trim();
	strictEqual(check(program), "unsat" + "\nsat".repeat(11));
	verifyDiscovery(program);
	for (const [from, to] of [
		["(distinct existsNow false)", "false"],
		["(ite keep firstKick nextKick)", "nextKick"],
		["(and keep wasReady)", "false"],
		["(and initialized (< marked observed))", "false"],
		["(ite readied true", "(ite readied false"],
		["(not kicked)", "kicked"],
		["(< published observed)", "true"],
		["(< marked listed)", "true"],
		["(or (not immediate) notified)", "true"],
		["sameVersion stillCurrent (or", "sameVersion (or"],
		["(not finished) (<= key lastKey)", "(not finished) (< key lastKey)"],
		["(and present (> key cursor) (not finished) (<= key lastKey))", "false"],
	] as const)
		strictEqual(check(program.replace(from, to)).split("\n")[0], "sat", from);
}
