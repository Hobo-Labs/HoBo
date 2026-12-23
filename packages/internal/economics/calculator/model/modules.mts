import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { solveSmt } from "@hobo/model-check/smt";
import ts from "typescript";
import { bind, parse } from "./bind.mts";

function inside(directory: string, file: string) {
	const path = relative(directory, file);
	return (
		!!path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`)
	);
}
strictEqual(inside("package", "package/dist/index.js"), true);
strictEqual(inside("package", "package-other/dist/index.js"), false);
strictEqual(inside("package", "package"), false);

function closure(
	roots: Iterable<string>,
	dependencies: (source: string) => Iterable<string>,
) {
	const seen = new Set(roots);
	for (const source of seen) {
		for (const target of dependencies(source)) seen.add(target);
	}
	return seen;
}
function verifyClosure() {
	const expected = parse(
		"function closure(roots,dependencies){const seen=new Set(roots);for(const source of seen){for(const target of dependencies(source))seen.add(target);}return seen;}",
	);
	const actual = ts
		.transpileModule(closure.toString(), {
			compilerOptions: { target: ts.ScriptTarget.ESNext, alwaysStrict: false },
		})
		.outputText.replace(/^"use strict";\s*/u, "");
	const compare = (text: string) => bind(expected, parse(text), new Map());
	compare(actual);
	for (const [from, to] of [
		["of seen", "of [...seen]"],
		["seen.add(target)", "seen.add(source)"],
		["new Set(roots)", "new Set()"],
	] as const) {
		ok(actual.includes(from));
		throws(() => compare(actual.replace(from, to)), { name: "AssertionError" });
	}
	const proof = readFileSync(
		new URL("./EpsilonClosure.smt2", import.meta.url),
		"utf8",
	).replace("@empty", "epsilon");
	const solve = (input: string) =>
		solveSmt(15, {
			encoding: "utf8",
			input,
		}).trim();
	strictEqual(solve(proof), "unsat" + "\nsat".repeat(5));
	for (const [from, to] of [
		["(<= cursor size)", "(< cursor size)"],
		["(store ranks target (+ size 1))", "(store ranks source (+ size 1))"],
		["(ite finish 0 (+ offset 1))", "0"],
	] as const) {
		ok(proof.includes(from));
		strictEqual(solve(proof.replace(from, to)).split("\n")[0], "sat", from);
	}
}
verifyClosure();
type Liveness = (fn: ts.FunctionDeclaration) => boolean;
const uncalled: Liveness = () => false;
function eager(node: ts.Node, live: Liveness = uncalled): boolean {
	const parent = node.parent;
	if (!parent) return false;
	if (ts.isSourceFile(parent))
		return ts.isVariableStatement(node) || ts.isExpressionStatement(node);
	if (ts.isBlock(parent) && ts.isFunctionDeclaration(parent.parent))
		return (
			(ts.isVariableStatement(node) ||
				ts.isExpressionStatement(node) ||
				ts.isReturnStatement(node)) &&
			live(parent.parent)
		);
	if (
		ts.isVariableStatement(parent) ||
		ts.isVariableDeclarationList(parent) ||
		ts.isVariableDeclaration(parent) ||
		ts.isExpressionStatement(parent) ||
		ts.isReturnStatement(parent) ||
		ts.isParenthesizedExpression(parent) ||
		ts.isAwaitExpression(parent)
	)
		return eager(parent, live);
	if (
		(ts.isPropertyAccessExpression(parent) || ts.isCallExpression(parent)) &&
		!ts.isOptionalChain(parent)
	)
		return eager(parent, live);
	return false;
}
function reachable(node: ts.Node, live: Liveness): boolean {
	const parent = node.parent;
	if (!parent) return false;
	if (ts.isSourceFile(parent)) return true;
	if (ts.isFunctionDeclaration(parent)) return live(parent);
	if (ts.isFunctionLike(parent) || ts.isOptionalChain(parent)) return false;
	if (
		ts.isIfStatement(parent) &&
		node !== parent.expression &&
		parent.expression.kind ===
			(node === parent.thenStatement
				? ts.SyntaxKind.FalseKeyword
				: ts.SyntaxKind.TrueKeyword)
	)
		return false;
	if (
		ts.isBinaryExpression(parent) &&
		node === parent.right &&
		[
			ts.SyntaxKind.AmpersandAmpersandToken,
			ts.SyntaxKind.BarBarToken,
			ts.SyntaxKind.QuestionQuestionToken,
		].includes(parent.operatorToken.kind)
	)
		return false;
	if (ts.isConditionalExpression(parent) && node !== parent.condition)
		return false;
	return reachable(parent, live);
}
function callees(
	files: ReadonlyMap<string, ts.SourceFile>,
): ReadonlySet<ts.FunctionDeclaration> {
	function declared(file: ts.SourceFile, name: string, exported: boolean) {
		return file.statements.find(
			(n): n is ts.FunctionDeclaration =>
				ts.isFunctionDeclaration(n) &&
				n.name?.text === name &&
				!!n.body &&
				(!exported ||
					!!n.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)),
		);
	}
	function resolve(href: string, file: ts.SourceFile, name: string) {
		const local = declared(file, name, false);
		if (local) return local;
		for (const n of file.statements) {
			if (
				!ts.isImportDeclaration(n) ||
				!ts.isStringLiteral(n.moduleSpecifier) ||
				n.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
			)
				continue;
			const bindings = n.importClause?.namedBindings;
			if (!bindings || !ts.isNamedImports(bindings)) continue;
			const element = bindings.elements.find(
				(e) => !e.isTypeOnly && e.name.text === name,
			);
			const source = files.get(new URL(n.moduleSpecifier.text, href).href);
			if (element && source)
				return declared(
					source,
					(element.propertyName ?? element.name).text,
					true,
				);
		}
		return undefined;
	}
	const live = new Set<ts.FunctionDeclaration>();
	const isLive: Liveness = (fn) => live.has(fn);
	let grown = true;
	while (grown) {
		grown = false;
		for (const [href, file] of files) {
			function visit(node: ts.Node) {
				if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
					const fn = resolve(href, file, node.expression.text);
					if (fn && !live.has(fn) && reachable(node, isLive)) {
						live.add(fn);
						grown = true;
					}
				}
				ts.forEachChild(node, visit);
			}
			visit(file);
		}
	}
	return live;
}
function imported(file: ts.SourceFile, name: string, specifier: string) {
	return file.statements.some((n) => {
		if (
			!ts.isImportDeclaration(n) ||
			!ts.isStringLiteral(n.moduleSpecifier) ||
			n.moduleSpecifier.text !== specifier ||
			n.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
		)
			return false;
		const bindings = n.importClause?.namedBindings;
		return (
			bindings &&
			ts.isNamedImports(bindings) &&
			bindings.elements.some(
				(e) => !e.isTypeOnly && !e.propertyName && e.name.text === name,
			)
		);
	});
}
function reader(file: ts.SourceFile, shared: boolean) {
	ok(imported(file, "readFileSync", "node:fs"));
	const declaration = file.statements.find(
		(n) =>
			ts.isVariableStatement(n) &&
			n.declarationList.declarations[0]?.name.getText() === "read",
	);
	ok(declaration);
	const expected = parse(
		(shared ? "export " : "") +
			'const read=($arg:string)=>readFileSync(new URL($path,import.meta.url),"utf8");',
	).statements[0];
	ok(expected);
	const holes = new Map<string, ts.Node>();
	bind(expected, declaration, holes);
	const arg = holes.get("$arg");
	ok(arg && ts.isIdentifier(arg));
	strictEqual(holes.get("$path")?.getText(), arg.text);
}
const helper =
	'import {readFileSync} from "node:fs"; const read=(key:string)=>readFileSync(new URL(key,import.meta.url),"utf8");';
reader(parse(helper), false);
for (const wrong of ['"other.js"', "other"])
	throws(() => reader(parse(helper.replace("URL(key", "URL(" + wrong)), false));
function inputs(
	file: ts.SourceFile,
	validate: (callee: string) => void,
	live: Liveness = uncalled,
) {
	const result = new Set<string>();
	function collect(node: ts.Node) {
		if (
			ts.isCallExpression(node) &&
			eager(node, live) &&
			!ts.isOptionalChain(node)
		) {
			const first = node.arguments[0];
			const callee = node.expression.getText();
			let path: ts.Expression | undefined;
			if (callee === "read" && node.arguments.length === 1) path = first;
			if (
				callee === "readFileSync" &&
				first &&
				ts.isNewExpression(first) &&
				first.expression.getText() === "URL" &&
				first.arguments?.length === 2 &&
				first.arguments[1]?.getText() === "import.meta.url" &&
				node.arguments.length === 2 &&
				node.arguments[1]?.getText() === '"utf8"'
			)
				path = first.arguments[0];
			if (
				path &&
				ts.isStringLiteral(path) &&
				/^\.\.\/dist\/[\w-]+\.js$/.test(path.text)
			) {
				validate(callee);
				result.add(path.text);
			}
		}
		ts.forEachChild(node, collect);
	}
	collect(file);
	return result;
}
const probe = 'read("../dist/probe.js")';
const location = 'new URL("../dist/probe.js",import.meta.url)';
for (const unreachable of [
	location,
	`if(false)${probe}`,
	`const f=()=>${probe}`,
	`false&&${probe}`,
	`check?.(${probe})`,
	`readFileSync(${location},"hex")`,
])
	strictEqual(inputs(parse(unreachable), () => undefined).size, 0, unreachable);
for (const live of [
	`const file=parse(${probe})`,
	`bind(grammar,parse(readFileSync(${location},"utf8")),holes)`,
])
	deepStrictEqual(
		[...inputs(parse(live), () => undefined)],
		["../dist/probe.js"],
	);
for (const [body, expected] of [
	[`function f(){const x=${probe};}`, []],
	[`function f(){const x=${probe};}const g=()=>f();`, []],
	[`function f(){if(false)${probe};}f();`, []],
	[`function f(){const x=${probe};}if(false)f();`, []],
	[`function f(){const x=${probe};}false&&f();`, []],
	[`function f(){const x=${probe};}if(ready){f();}`, ["../dist/probe.js"]],
	[`function f(){const x=${probe};}f();`, ["../dist/probe.js"]],
	[`function f(){return parse(${probe});}const y=f().x;`, ["../dist/probe.js"]],
	[`function g(){f();}function f(){${probe};}g();`, ["../dist/probe.js"]],
] as const) {
	const file = parse(body);
	const called = callees(new Map([["file:///probe.mts", file]]));
	deepStrictEqual(
		[
			...inputs(
				file,
				() => undefined,
				(fn) => called.has(fn),
			),
		],
		expected,
		body,
	);
}
function imports(file: ts.SourceFile, runtime: boolean) {
	const dependencies = new Set<string>();
	function visit(node: ts.Node) {
		if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
			const specifier = node.moduleSpecifier;
			if (specifier) {
				ok(ts.isStringLiteral(specifier));
				if (
					!(ts.isImportDeclaration(node)
						? node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
						: node.isTypeOnly)
				)
					dependencies.add(specifier.text);
			}
		}
		if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword
		) {
			ok(!runtime, "dynamic runtime import");
			const target = node.arguments[0];
			ok(target && ts.isStringLiteral(target));
			if (eager(node) && ts.isAwaitExpression(node.parent))
				dependencies.add(target.text);
		}
		ts.forEachChild(node, visit);
	}
	visit(file);
	return dependencies;
}

for (const dead of [
	'import type { T } from "./proof.mts";',
	'if(false)await import("./proof.mts");',
	'const lazy=()=>import("./proof.mts");',
]) {
	strictEqual(imports(parse(dead), false).size, 0, dead);
}
deepStrictEqual(
	[...imports(parse('await import("./proof.mts");'), false)],
	["./proof.mts"],
);
export function verifyModules(
	root: URL,
	generated: ReadonlySet<string>,
	surface: string,
	external: Record<string, URL> = {},
) {
	const read = (url: URL) => readFileSync(url, "utf8");
	const manifest = JSON.parse(read(new URL("package.json", root)));
	const { ".": main, ...models } = manifest.exports;
	deepStrictEqual(main, {
		types: "./dist/index.d.ts",
		default: "./dist/index.js",
	});
	for (const [subpath, target] of Object.entries(models)) {
		ok(subpath.startsWith("./model/"), subpath);
		strictEqual(target, `${subpath}.mts`);
	}
	strictEqual(manifest.type, "module");
	const entry = new URL(manifest.exports["."].default, root);
	const expected = parse(surface);
	const compare = (body: string) => bind(expected, parse(body), new Map());
	compare(read(entry));
	const first = expected.statements[0];
	ok(first && ts.isExportDeclaration(first));
	for (const mutation of [
		surface.slice(first.end),
		surface + 'export * from "./unverified.js";',
	])
		throws(() => compare(mutation), { name: "AssertionError" });
	throws(() =>
		compare(surface.replace(/from "[^"]+"/, 'from "./unverified.js"')),
	);
	throws(
		() => imports(parse('import("./late.js")'), true),
		/dynamic runtime import/,
	);
	const checked = new Set<string>();
	const proofs = new Set<string>();
	for (const command of manifest.scripts.verify.split(" && ")) {
		const target = /^node (model\/[\w-]+\.mts)$/.exec(command)?.[1];
		ok(target, command);
		proofs.add(new URL(target, root).href);
	}
	const files = new Map<string, ts.SourceFile>();
	closure(proofs, function* (href) {
		const file = ts.createSourceFile(
			href,
			read(new URL(href)),
			ts.ScriptTarget.ESNext,
			true,
			ts.ScriptKind.TS,
		);
		files.set(href, file);
		for (const target of imports(file, false)) {
			if (target.startsWith("./") && target.endsWith(".mts"))
				yield new URL(target, href).href;
		}
	});
	const called = callees(files);
	for (const [href, file] of files) {
		function validate(callee: string) {
			if (callee === "readFileSync")
				ok(imported(file, "readFileSync", "node:fs"));
			else if (imported(file, "read", "./syntax.mts"))
				reader(parse(read(new URL("./syntax.mts", href))), true);
			else reader(file, false);
		}
		for (const path of inputs(file, validate, (fn) => called.has(fn)))
			checked.add(new URL(path, href).href);
	}
	for (const input of generated) checked.add(input);

	const linked = new Set<string>();
	const runtime = closure([entry.href], function* (href) {
		for (const target of imports(parse(read(new URL(href))), true)) {
			if (target.startsWith(".")) yield new URL(target, href).href;
			else {
				const destination = external[target];
				ok(destination, target);
				const resolved = execFileSync(
					process.execPath,
					[
						"--experimental-import-meta-resolve",
						"--input-type=module",
						"-e",
						"process.stdout.write(import.meta.resolve(process.argv[1], process.argv[2]))",
						"--",
						target,
						href,
					],
					{ encoding: "utf8" },
				);
				const actual = realpathSync(new URL(resolved));
				const expected = realpathSync(destination);
				if (statSync(expected).isDirectory()) {
					ok(inside(expected, actual), target);
				} else {
					strictEqual(actual, expected);
					yield destination.href;
				}
				linked.add(target);
			}
		}
	});
	runtime.delete(entry.href);
	deepStrictEqual(linked, new Set(Object.keys(external)));
	deepStrictEqual(runtime, checked);
	console.log(
		manifest.name,
		runtime.size,
		"reachable modules matched to verification inputs",
	);
}
