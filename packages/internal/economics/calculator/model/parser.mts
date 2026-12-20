import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";
import { diagnosticChecker } from "./diagnostics.mts";

function childContext(call: ts.CallExpression) {
	strictEqual(call.arguments.length, 2);
	const [value, options] = call.arguments;
	ok(value && options);
	const input = value.getText();
	if (input === "data") {
		strictEqual(
			options.getText(),
			"{ instancePath, parentData, parentDataProperty, rootData, dynamicAnchors }",
		);
		return;
	}
	const item = /^(data\d+)\[(0|i\d+)\]$/.exec(input);
	const local = item?.[1] ?? input;
	let read = local;
	if (/^data\d+$/.test(local)) {
		const owner = ts.findAncestor(call, ts.isFunctionDeclaration);
		ok(owner?.body);
		const sources: ts.VariableDeclaration[] = [];
		function find(n: ts.Node) {
			if (ts.isVariableDeclaration(n) && n.name.getText() === local)
				sources.push(n);
			ts.forEachChild(n, find);
		}
		find(owner.body);
		strictEqual(sources.length, 1);
		const source = sources[0];
		ok(source?.initializer && source.end < call.pos);
		ok(ts.findAncestor(call, (n) => n === source.parent.parent.parent));
		read = source.initializer.getText();
	}
	const key = /^data\.(\w+)$/.exec(read)?.[1];
	ok(key, read);
	const index = item?.[2];
	const suffix =
		index === undefined
			? `"/${key}"`
			: index === "0"
				? `"/${key}/0"`
				: `"/${key}/" + ${index}`;
	strictEqual(
		options.getText(),
		`{ instancePath: instancePath + ${suffix}, parentData: ${item ? local : "data"}, parentDataProperty: ${index ?? JSON.stringify(key)}, rootData, dynamicAnchors }`,
	);
}
function initialization(file: ts.SourceFile, functions: ReadonlySet<string>) {
	const initialized = new Set<string>(),
		names = new Set(functions);
	for (const statement of file.statements) {
		if (ts.isFunctionDeclaration(statement)) {
			ok(
				statement.name &&
					statement.body &&
					!statement.modifiers &&
					!statement.asteriskToken,
			);
			const prefix = statement.body.statements
				.filter((s) => !ts.isEmptyStatement(s))
				.slice(0, 3);
			strictEqual(
				prefix.map((s) => s.getText()).join(" "),
				`let vErrors = null; let errors = 0; const evaluated0 = ${statement.name.text}.evaluated;`,
			);
			continue;
		}
		if (ts.isVariableStatement(statement)) {
			const list = statement.declarationList;
			ok(list.flags & ts.NodeFlags.Const);
			strictEqual(list.declarations.length, 1);
			const declaration = list.declarations[0];
			ok(declaration?.initializer && ts.isIdentifier(declaration.name));
			const id = declaration.name.text,
				init = declaration.initializer;
			ok(!names.has(id));
			names.add(id);
			if (statement.modifiers) {
				strictEqual(statement.modifiers.length, 1);
				strictEqual(statement.modifiers[0]?.kind, ts.SyntaxKind.ExportKeyword);
				ok(ts.isIdentifier(init) && functions.has(init.text));
			} else if (/^schema\d+$/.test(id)) {
				ok(ts.isObjectLiteralExpression(init));
				JSON.parse(init.getText(), (key, value) => {
					ok(key !== "__proto__");
					return value;
				});
			} else if (/^func\d+$/.test(id)) {
				strictEqual(init.getText(), "Object.prototype.hasOwnProperty");
			} else {
				ok(
					/^pattern\d+$/.test(id) &&
						ts.isNewExpression(init) &&
						init.expression.getText() === "RegExp",
				);
				const args = init.arguments;
				ok(
					args &&
						args.length === 2 &&
						args[0] &&
						ts.isStringLiteral(args[0]) &&
						args[1]?.getText() === '"u"',
				);
				new RegExp(args[0].text, "u");
			}
			continue;
		}
		ok(ts.isExpressionStatement(statement));
		const assignment =
			/^(validate\d+)\.evaluated = \{ (?:"props": true, )?"dynamicProps": false, "dynamicItems": false \};$/.exec(
				statement.getText(),
			);
		const target = assignment?.[1];
		ok(
			target && functions.has(target) && !initialized.has(target),
			statement.getText().slice(0, 90),
		);
		initialized.add(target);
	}
	strictEqual(initialized.size, functions.size);
}
function effects(text: string) {
	const file = parse(text);
	const verifyDiagnostic = diagnosticChecker(file);
	let checked = 0;
	const functions = new Set<string>();
	for (const s of file.statements)
		if (ts.isFunctionDeclaration(s)) {
			ok(
				s.name &&
					/^validate\d+$/.test(s.name.text) &&
					!functions.has(s.name.text),
			);
			functions.add(s.name.text);
		}
	ok(functions.size > 0);
	function privateWrite(target: string, expression: ts.Expression) {
		const rhs = expression.getText();
		if (target === "vErrors") {
			ok(
				/^(null|\[err\d+\]|vErrors === null \? validate(\d+)\.errors : vErrors\.concat\(validate\2\.errors\))$/.test(
					rhs,
				),
				rhs,
			);
			if (ts.isConditionalExpression(expression)) {
				const guard = ts.findAncestor(expression, ts.isIfStatement);
				ok(guard);
				const child = /^!\((validate\d+)\(/.exec(
					guard.expression.getText(),
				)?.[1];
				ok(child && functions.has(child));
				strictEqual(expression.whenTrue.getText(), `${child}.errors`);
			}
		} else if (/^validate\d+\.errors$/.test(target)) {
			const owner = ts.findAncestor(expression, ts.isFunctionDeclaration);
			ok(owner?.name);
			strictEqual(target, `${owner.name.text}.errors`);
			if (rhs !== "vErrors") {
				ok(ts.isArrayLiteralExpression(expression));
				strictEqual(expression.elements.length, 1);
				const diagnostic = expression.elements[0];
				ok(diagnostic && ts.isObjectLiteralExpression(diagnostic));
				verifyDiagnostic(diagnostic);
				checked++;
			}
		} else if (/^validate\d+\.evaluated$/.test(target))
			ok(ts.isObjectLiteralExpression(expression));
		else
			ok(
				/^(errors|missing\d+|evaluated\d+\.(props|items)|vErrors\.length)$/.test(
					target,
				),
				target,
			);
	}
	function walk(n: ts.Node) {
		if (ts.isFunctionLike(n)) {
			ok(ts.isFunctionDeclaration(n) && ts.isSourceFile(n.parent));
			strictEqual(
				n.parameters.map((p) => p.getText()).join(","),
				'data,{ instancePath = "", parentData, parentDataProperty, rootData = data, dynamicAnchors = {} } = {}',
			);
		}
		if (ts.isVariableDeclaration(n)) {
			const id = n.name.getText(),
				init = n.initializer?.getText();
			ok(ts.isIdentifier(n.name) && !functions.has(id));
			if (id === "vErrors") strictEqual(init, "null");
			if (/^evaluated\d+$/.test(id))
				ok(init && /^validate\d+\.evaluated$/.test(init));
			if (/^func\d+$/.test(id))
				strictEqual(init, "Object.prototype.hasOwnProperty");
			if (/^pattern\d+$/.test(id))
				ok(n.initializer && ts.isNewExpression(n.initializer));
		}
		if (ts.isCallExpression(n)) {
			const callee = n.expression.getText();
			if (functions.has(callee)) childContext(n);
			ok(
				functions.has(callee) ||
					/^(pattern\d+\.test|func\d+\.call|Array\.isArray|isFinite|isNaN|vErrors\.(push|concat))$/.test(
						callee,
					),
				callee,
			);
		}
		if (ts.isNewExpression(n)) strictEqual(n.expression.getText(), "RegExp");
		if (
			ts.isBinaryExpression(n) &&
			n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
			n.operatorToken.kind <= ts.SyntaxKind.LastAssignment
		) {
			strictEqual(n.operatorToken.kind, ts.SyntaxKind.EqualsToken);
			privateWrite(n.left.getText(), n.right);
		}
		if (ts.isPostfixUnaryExpression(n) || ts.isPrefixUnaryExpression(n)) {
			if (
				n.operator === ts.SyntaxKind.PlusPlusToken ||
				n.operator === ts.SyntaxKind.MinusMinusToken
			)
				ok(/^(errors|i\d+)$/.test(n.operand.getText()));
		}
		ok(
			!ts.isDeleteExpression(n) &&
				!ts.isTaggedTemplateExpression(n) &&
				!ts.isWithStatement(n) &&
				!ts.isClassDeclaration(n) &&
				!ts.isClassExpression(n),
		);
		if (ts.isForInStatement(n) || ts.isForOfStatement(n))
			ok(ts.isVariableDeclarationList(n.initializer));
		ts.forEachChild(n, walk);
	}
	walk(file);
	initialization(file, functions);
	const names: string[] = [];
	for (const s of file.statements)
		if (
			ts.isVariableStatement(s) &&
			s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
		) {
			for (const d of s.declarationList.declarations) {
				ok(d.initializer && functions.has(d.initializer.getText()));
				names.push(d.name.getText());
			}
		}
	ok(checked > 0);
	console.log(checked, "diagnostics match emitted rejection guards");
	return names;
}
export function verifyParser(
	root: URL,
	required: string[],
	group: "data_models" | "approved_move" = "data_models",
) {
	return verifyParserContract(root, required, group).inputs;
}

export function verifyParserContract(
	root: URL,
	required: string[],
	group: "data_models" | "approved_move" = "data_models",
) {
	const inputs = new Set<string>();
	const read = (path: string) => {
		const url = new URL(path, root);
		if (path.endsWith(".js")) inputs.add(url.href);
		return readFileSync(url, "utf8");
	};
	const validators = read(`${group}/validate.js`);
	const names = effects(validators);
	if (names.includes("PlacementTerms")) {
		for (const [from, to] of [
			['"/credit/expires"', '"/credit"'],
			['"/credit/expires"', '"/credit/starts"'],
			[
				"#/properties/credit/allOf/1/properties/expires/",
				"#/properties/credit/allOf/0/properties/expires/",
			],
		] as const) {
			ok(validators.includes(from), from);
			throws(() => effects(validators.replace(from, to)));
		}
	}
	const init = /^validate\d+\.evaluated = .*;$/m.exec(validators)?.[0];
	ok(init);
	for (const change of [
		validators.replace(init, ""),
		validators + "\n" + init,
		validators.replace("function validate", "async function validate"),
		validators.replace("function validate", "function* validate"),
		validators.replace("let errors = 0;", "let errors = 1;"),
		validators.replace(
			/const evaluated0 = validate\d+\.evaluated;/,
			"const evaluated0 = validate999999.evaluated;",
		),
		validators.replace('"dynamicProps": false', '"dynamicProps": true'),
		validators + "\nconst Array = {};",
		validators + "\nthrow 0;",
	]) {
		ok(change !== validators);
		throws(() => effects(change));
	}
	for (const [from, to] of [
		[
			"errors = [{ instancePath: instancePath +",
			'errors = [{ instancePath: "wrong" +',
		],
		['keyword: "type"', 'keyword: "minimum"'],
		['message: "must be object"', "message: validate0(data)"],
		[
			'message: "must NOT have additional properties"',
			'message: "must be object"',
		],
		[
			"params: { missingProperty: missing0 }",
			"params: { missingProperty: data }",
		],
		['keyword: "maximum"', 'keyword: "exclusiveMaximum"'],
	] as const) {
		ok(validators.includes(from), from);
		throws(() => effects(validators.replace(from, to)));
	}
	for (const [from, to] of [
		[
			"{ instancePath, parentData, parentDataProperty, rootData, dynamicAnchors }",
			"{ instancePath, parentData, parentDataProperty, rootData, dynamicAnchors: null }",
		],
		[", { instancePath: instancePath +", ', { instancePath: "wrong" +'],
		[
			"parentData: data, parentDataProperty:",
			"parentData: rootData, parentDataProperty:",
		],
	] as const) {
		ok(validators.includes(from));
		throws(() => effects(validators.replace(from, to)));
	}
	if (group === "data_models") {
		for (const from of [
			/parentDataProperty: i\d+,/,
			/parentDataProperty: 0,/,
		]) {
			ok(from.test(validators));
			throws(() => effects(validators.replace(from, "parentDataProperty: 1,")));
		}
	}
	const coverage: {
		total: number;
		supported: number;
		definitions: { name: string; supported: boolean; file: string }[];
	} = JSON.parse(read("../../../src/_generated/cue/coverage.json"));
	strictEqual(coverage.total, coverage.definitions.length);
	strictEqual(
		coverage.supported,
		coverage.definitions.filter((d) => d.supported).length,
	);
	const definitions =
		group === "data_models"
			? coverage.definitions
			: coverage.definitions.filter((d) => d.file === `${group}.cue`);
	strictEqual(definitions.length, names.length);
	const declared = new Set(definitions.map((d) => d.name));
	strictEqual(declared.size, names.length);
	for (const entry of definitions) ok(entry.supported);
	for (const name of names) ok(declared.delete(name), name);
	for (const name of required) ok(names.includes(name), name);
	throws(
		() =>
			effects(
				`${validators}\nfunction validate999999(data, { instancePath = "", parentData, parentDataProperty, rootData = data, dynamicAnchors = {} } = {}){data.cost=0;}`,
			),
		/data.cost/,
	);
	const failure = /(validate\d+)\.errors = \[\{[^\n]*\}\];/.exec(validators);
	ok(failure?.[1]);
	for (const replacement of [
		`${failure[1]}.errors = [];`,
		failure[0].replace(failure[1], "validate999999"),
	])
		throws(() => effects(validators.replace(failure[0], replacement)));
	const readFailure =
		/vErrors === null \? (validate\d+)\.errors : vErrors\.concat\(\1\.errors\)/.exec(
			validators,
		);
	const childName = readFailure?.[1];
	ok(childName);
	throws(() =>
		effects(
			validators.replace(
				readFailure[0],
				readFailure[0].replaceAll(childName, "validate999999"),
			),
		),
	);
	const wrappers = names
		.map(
			(name) => `const ${name}Parser=cueParser("${name}",validate${name});
 export function parse${name}(value){return ${name}Parser.parse(value);}
 export function check${name}(value){return ${name}Parser.check(value);}`,
		)
		.join("\n");
	const imports = names.map((name) => `${name} as validate${name}`).join(",");
	const grammar = parse(
		`import {cueParser} from "${group === "data_models" ? "../cue.js" : "@hobo/core/cue"}";import {${imports}} from "./validate.js";${wrappers}`,
	);
	bind(grammar, parse(read(`${group}/parse.js`)), new Map());
	let acceptance: string;
	if (group === "data_models") acceptance = verifyRuntime(read("cue.js"));
	else {
		const core = JSON.parse(
			read("../../../node_modules/@hobo/core/package.json"),
		);
		strictEqual(core.exports["./cue"].default, "./dist/cue.js");
		acceptance = verifyRuntime(
			read("../../../node_modules/@hobo/core/dist/cue.js"),
		);
	}
	console.log(
		names.length,
		"generated parser bindings and validator write sets checked",
	);
	return { inputs, acceptance };
}

function verifyRuntime(code: string) {
	const holes = new Map<string, ts.Node>();
	bind(
		parse(`export class CueConstraintError extends TypeError {
    definition;
    violations;
    constructor(definition, violations) {
        super(\`#\${definition}: \${violations
            .map((violation) => \`\${$display} \${violation.message}\`)
            .join("; ")}\`);
        this.name = "CueConstraintError";
        this.definition = definition;
        this.violations = violations;
    }
}
const LONE_SURROGATE = $unicode;
function pointer(path, segment) {
    return \`\${path}/\${String(segment).replaceAll($from1, $to1).replaceAll($from2, $to2)}\`;
}
function jsonViolation(value, path) {
    if ($unit)
        return undefined;
    if ($string) {
        return $text
            ? { path, keyword: "utf8", message: "must be valid Unicode text" }
            : undefined;
    }
    if ($number) {
        return $finite
            ? undefined
            : { path, keyword: "number", message: "must be a finite number" };
    }
    if ($array) {
        for (let index = 0; index < value.length; index += 1) {
            if ($hole)
                return {
                    path: pointer(path, index),
                    keyword: "json",
                    message: "must not be a hole",
                };
            const found = jsonViolation(value[index], pointer(path, index));
            if ($arrayChild)
                return found;
        }
        return undefined;
    }
    if ($object) {
        const prototype = Object.getPrototypeOf(value);
        if ($prototype)
            return { path, keyword: "json", message: "must be a plain object" };
        for (const [key, entry] of Object.entries(value)) {
            const at = pointer(path, key);
            if ($key)
                return {
                    path: at,
                    keyword: "utf8",
                    message: "field name must be valid Unicode text",
                };
            const found = jsonViolation(entry, at);
            if ($recordChild)
                return found;
        }
        return undefined;
    }
    return { path, keyword: "json", message: \`must not be \${typeof value}\` };
}
function deepFreeze(value) {
    if ($freeze) {
        for (const entry of Object.values(value))
            deepFreeze(entry);
        Object.freeze(value);
    }
    return value;
}
export function cueParser(definition, validate) {
    const check = (value) => {
        const unrepresentable = jsonViolation(value, "");
        if ($invalid)
            return { ok: false, violations: [unrepresentable] };
        const copy = structuredClone(value);
        if ($accepted)
            return { ok: true, value: deepFreeze(copy) };
        return {
            ok: false,
            violations: (validate.errors ?? []).map((error) => ({
                path: $location,
                keyword: $rule,
                message: $detail,
            })),
        };
    };
    return Object.freeze({
        definition,
        check,
        parse(value) {
            const result = check(value);
            if ($success)
                return result.value;
            throw new CueConstraintError(definition, result.violations);
        },
    });
}
`),
		parse(code),
		holes,
	);
	const diagnostic = readFileSync(
		new URL("ParserDiagnostic.smt2", import.meta.url),
		"utf8",
	).replace(/@(location|rule|detail|display)\b/g, (_, id: string) => {
		const node = holes.get("$" + id);
		ok(node && ts.isBinaryExpression(node) && ts.isStringLiteral(node.right));
		holes.delete("$" + id);
		const fallback = node.right.text;
		ok(/^[a-z /]*$/.test(fallback));
		const field = new Map([
			["error.instancePath", "path"],
			["error.keyword", "keyword"],
			["error.message", "message"],
			["violation.path", "location"],
		]).get(node.left.getText());
		ok(field && (field === "location") === (id === "display"));
		const present =
			field === "location"
				? "true"
				: "has" + field.charAt(0).toUpperCase() + field.slice(1);
		const op = node.operatorToken.kind;
		ok(
			op === ts.SyntaxKind.QuestionQuestionToken ||
				op === ts.SyntaxKind.BarBarToken,
		);
		const test =
			op === ts.SyntaxKind.QuestionQuestionToken
				? present
				: `(and ${present} (distinct ${field} ""))`;
		return `(ite ${test} ${field} "${fallback}")`;
	});
	const pointerLiterals = new Map<string, string>();
	for (const id of ["from1", "to1", "from2", "to2"]) {
		const node = holes.get(`$${id}`);
		ok(node && ts.isStringLiteral(node));
		strictEqual(node.text.length, id.startsWith("from") ? 1 : 2);
		ok(/^[~01/]+$/.test(node.text));
		pointerLiterals.set(id, JSON.stringify(node.text));
		holes.delete(`$${id}`);
	}
	const pattern = holes.get("$unicode");
	ok(pattern && ts.isRegularExpressionLiteral(pattern));
	holes.delete("$unicode");
	const match =
		/^\/\[\\u([\dA-F]{4})-\\u([\dA-F]{4})\]\(\?!\[\\u([\dA-F]{4})-\\u([\dA-F]{4})\]\)\|\(\?<!\[\\u([\dA-F]{4})-\\u([\dA-F]{4})\]\)\[\\u([\dA-F]{4})-\\u([\dA-F]{4})\]\/$/.exec(
			pattern.getText(),
		);
	ok(match);
	const intervals = match.slice(1).map((v) => Number.parseInt(v, 16));
	const ranges = ["high", "following", "preceding", "low"].map(
		(name, i) =>
			`(define-fun ${name} ((x Int)) Bool (and (<= ${intervals[i * 2]} x) (<= x ${intervals[i * 2 + 1]})))`,
	);
	const jsonGuards = new Map<string, string>();
	for (const [id, expected, term] of [
		[
			"unit",
			'value === null || typeof value === "boolean"',
			"(or (= kind 0) (= kind 1))",
		],
		["string", 'typeof value === "string"', "(= kind 2)"],
		["text", "LONE_SURROGATE.test(value)", "invalidText"],
		["number", 'typeof value === "number"', "(= kind 3)"],
		["finite", "Number.isFinite(value)", "finite"],
		["array", "Array.isArray(value)", "array"],
		["hole", "!(index in value)", "(not present)"],
		["object", 'typeof value === "object"', "(or (= kind 0) (<= 4 kind 5))"],
		[
			"prototype",
			"prototype !== Object.prototype && prototype !== null",
			"(and (not plain) (not nullPrototype))",
		],
		["key", "LONE_SURROGATE.test(key)", "invalidKey"],
		[
			"freeze",
			'value !== null && typeof value === "object" && !Object.isFrozen(value)',
			"(and (distinct kind 0) (or (= kind 0) (<= 4 kind 5)) (not frozen))",
		],
		["arrayChild", "found", "childBad"],
		["recordChild", "found", "childBad"],
	] as const) {
		const key = `$${id}`;
		const expr = holes.get(key);
		ok(expr, id);
		strictEqual(expr.getText(), expected);
		holes.delete(key);
		jsonGuards.set(id, term);
	}
	const tree = readFileSync(new URL("JsonTree.smt2", import.meta.url), "utf8");
	function translateTree(mutation?: string) {
		return tree.replace(/@(\w+)/g, (_, id: string) => {
			const term = jsonGuards.get(id);
			ok(term, id);
			return mutation === id ? `(not ${term})` : term;
		});
	}
	const predicates = new Map([
		["unrepresentable", "invalid"],
		["validate(copy)", "valid"],
		["result.ok", "ok"],
	]);
	const signals = new Map<string, string>();
	const substitutions = [...holes].map(([name, node]) => {
		const term = predicates.get(node.getText());
		ok(term, node.getText());
		signals.set(name, term);
		return `(define-fun impl_${name.slice(1)} () Bool ${term})`;
	});
	const source = readFileSync(new URL("Parser.smt2", import.meta.url), "utf8");
	const proof = source.replace("; predicates", substitutions.join("\n"));
	const run = (input: string) =>
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
			encoding: "utf8",
			input,
		}).trim();
	strictEqual(run(diagnostic), "unsat\nsat\nsat\nsat");
	for (const [from, to] of [
		['hasPath path ""', 'hasPath keyword ""'],
		["hasKeyword keyword", "hasKeyword path"],
		["hasMessage message", "hasMessage keyword"],
		["hasKeyword keyword", '(and hasKeyword (distinct keyword "")) keyword'],
		["hasMessage message", '(and hasMessage (distinct message "")) message'],
		['(distinct location "")', "true"],
		['location "/"', 'location ""'],
		['"constraint"', '"invalid"'],
	] as const) {
		ok(diagnostic.includes(from));
		strictEqual(run(diagnostic.replace(from, to)).split("\n")[0], "sat", from);
	}
	console.log(
		"Parser diagnostics preserve the first violation and render empty root paths",
	);
	const contexts = readFileSync(
		new URL("./ValidatorPath.smt2", import.meta.url),
		"utf8",
	);
	strictEqual(run(contexts), "unsat" + "\nsat".repeat(4));
	for (const [from, to] of [
		["alias prefix", "alias field"],
		['field "/" index', 'index "/" field'],
		['(str.++ prefix "/" field)', "prefix"],
		["(= prefix expected)", "true"],
	] as const) {
		ok(contexts.includes(from));
		strictEqual(run(contexts.replace(from, to)).split("\n")[0], "sat", from);
	}
	console.log(
		"Child validator paths extend the exact parent read for aliases, fields and indexed calls",
	);
	const pointer = readFileSync(
		new URL("Pointer.smt2", import.meta.url),
		"utf8",
	);
	function encoding(fields: Map<string, string>) {
		return pointer.replace(/@(\w+)/g, (_, id: string) => {
			const value = fields.get(id);
			ok(value, id);
			return value;
		});
	}
	strictEqual(run(encoding(pointerLiterals)), "unsat\nsat\nsat\nsat");
	const tokenRules = encoding(pointerLiterals).split("(push)")[0];
	ok(tokenRules?.includes("(define-fun decode"));
	const decimalBase = Array.from({ length: 10 }, (_, n) => n).reduceRight(
		(tail, n) => `(ite (= k ${n}) ${10n ** BigInt(n)} ${tail})`,
		"10000000000",
	);
	const prefixWidth = Array.from({ length: 9 }, (_, n) => n).reduceRight(
		(tail, n) => `(ite (< parent (base ${n})) ${n} ${tail})`,
		"9",
	);
	const indexProof =
		tokenRules +
		`(define-fun base ((k Int)) Int ${decimalBase})\n` +
		readFileSync(new URL("PointerIndex.smt2", import.meta.url), "utf8").replace(
			"@width",
			prefixWidth,
		);
	strictEqual(run(indexProof), "sat\nunsat" + "\nsat".repeat(4));
	for (const [from, to] of [
		["(< parent (base 0))", "(<= parent (base 0))"],
		["(div value 10)", "(div value 11)"],
		["(mod value 10)", "(mod value 9)"],
		["(+ 48 digit)", "(+ 47 digit)"],
		["(* 10 readBack)", "(* 9 readBack)"],
		["(= readBack parent)", "true"],
		["(= length n)", "true"],
		["(= unit code)", "true"],
	] as const) {
		ok(indexProof.includes(from));
		strictEqual(run(indexProof.replace(from, to)).split("\n")[1], "sat", from);
	}
	console.log(
		"Decimal array indices preserve their exact numeric value and width through pointer encoding",
	);

	const fullPath =
		tokenRules +
		readFileSync(new URL("PointerPath.smt2", import.meta.url), "utf8");
	strictEqual(run(fullPath), "unsat" + "\nsat".repeat(4));
	for (const [from, to] of [
		['(ite boundary "/"', '(ite boundary "~1"'],
		["(piece boundary x) suffix", "suffix (piece boundary x)"],
		['(str.at s 0) "/"', '(str.at s 1) "/"'],
		['"~") 2 1', '"~") 1 1'],
		["(str.substr s (width s) (str.len s))", "(str.substr s 1 (str.len s))"],
		['(= x "~1") "/"', '(= x "~1") "~"'],
	] as const) {
		ok(fullPath.includes(from), from);
		strictEqual(run(fullPath.replace(from, to)).split("\n")[0], "sat", from);
	}
	console.log(
		"Every JSON pointer step recovers its exact boundary or UTF-16 unit and remaining path",
	);
	for (const [id, value] of [
		["from1", "0"],
		["from2", "~"],
		["to1", "~1"],
		["to2", "~0"],
	] as const) {
		strictEqual(
			run(
				encoding(new Map(pointerLiterals).set(id, JSON.stringify(value))),
			).split("\n")[0],
			"sat",
			id,
		);
	}
	const payload = readFileSync(
		new URL("ValidatorPayload.smt2", import.meta.url),
		"utf8",
	);
	strictEqual(run(payload), "unsat\nsat\nsat");
	for (const [from, to] of [
		["(result expected expected)", "(result expected 0)"],
		["(and (= prior 0) present)", "present"],
		["(and (= prior 0) present)", "(= prior 0)"],
		["child previous))", "previous child))"],
		["(result first prior)", "(result first (+ prior 1))"],
	] as const) {
		ok(payload.includes(from));
		strictEqual(run(payload.replace(from, to)).split("\n")[0], "sat", from);
	}
	const diagnostics = readFileSync(
		new URL("ValidatorErrors.smt2", import.meta.url),
		"utf8",
	);
	strictEqual(run(diagnostics), "unsat\nsat\nsat");
	for (const [from, to] of [
		["(result false false 1)", "(result false false 0)"],
		["(+ errors childErrors)", "errors"],
		["(not agreed)", "agreed"],
		["(and (success count) present)", "present"],
		["(and (success count) present)", "(success count)"],
		["(result prior (success count) count)", "(result prior true count)"],
	] as const)
		strictEqual(run(diagnostics.replace(from, to)).split("\n")[0], "sat", from);
	console.log(
		"Every failed child validator propagates one error through arbitrary enclosing records and lists",
	);
	const unicode = readFileSync(
		new URL("Unicode.smt2", import.meta.url),
		"utf8",
	).replace("; ranges", ranges.join("\n"));
	strictEqual(run(unicode), "unsat\nsat\nunsat\nsat\nsat\nsat");
	for (const range of ranges)
		strictEqual(
			run(
				unicode.replace(range, range.replace(/Bool .*/, "Bool false)")),
			).split("\n")[2],
			"sat",
			range,
		);
	strictEqual(
		run(translateTree()),
		"sat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat",
	);
	for (const [from, to] of [
		["(store done entry true)", "done"],
		["(store done root true)", "done"],
		["(store done root true)", "(store fresh root true)"],
		[
			"(prefix done width)\n  (and (closed published)",
			"(prefix done cursor)\n  (and (closed published)",
		],
		["(select entries cursor)", "(select entries (+ cursor 1))"],
		["(Array Int Bool)) false", "(Array Int Bool)) true"],
	] as const) {
		const program = translateTree();
		ok(program.includes(from), from);
		strictEqual(run(program.replace(from, to)).split("\n")[5], "sat", from);
	}
	const bound = tree.match(
		/\(> size 0\)[\s\S]*?\(\+ childSize visited\) size\)\)\)/,
	)?.[0];
	ok(bound);
	const work = readFileSync(new URL("JsonWork.smt2", import.meta.url), "utf8")
		.replaceAll("@bounds", bound)
		.replace(/@(\w+)/g, (_, id: string) => {
			const term = jsonGuards.get(id);
			ok(term, id);
			return term;
		});
	strictEqual(run(work), "unsat\nsat\nsat\nunsat\nsat\nsat\nsat\nsat");
	strictEqual(
		run(work.replace("(size (+ visited 1))", "(size visited)")).split("\n")[0],
		"sat",
	);
	for (const [from, to] of [
		["(< 0 childSize)", "(<= 0 childSize)"],
		["(forest cursor visited)", "true"],
		["(forest pending rest)", "true"],
		["(+ childSize rest)", "rest"],
		["(- (* 3 n) 1)", "(* 3 n)"],
		["(+ suspended (scan rest))", "(+ suspended (scan remaining))"],
		["(ite array (not present) invalidKey)", "invalidKey"],
		["(ite array childBad childBad)", "false"],
	] as const)
		strictEqual(run(work.replace(from, to)).split("\n")[3], "sat", from);
	console.log(
		"Finite JSON forests supply child bounds and a decreasing measure across calls, returns and short circuits",
	);
	const forest = readFileSync(
		new URL("JsonForest.smt2", import.meta.url),
		"utf8",
	).replace(/@(\w+)/g, (_, id: string) => {
		const term = jsonGuards.get(id);
		ok(term, id);
		return term;
	});
	strictEqual(run(forest), "unsat\nsat\nsat");
	for (const [from, to] of [
		["(>= prior 0) prior", "false prior"],
		["(+ width actual)", "actual"],
		["(+ prior 1)", "prior"],
		["(ite array (not present) invalidKey)", "invalidKey"],
		["(ite array childBad childBad)", "(and array childBad)"],
		["(not nullPrototype)", "nullPrototype"],
		["(not finite)", "finite"],
	] as const)
		strictEqual(run(forest.replace(from, to)).split("\n")[0], "sat", from);
	console.log(
		"First JSON rejection agrees with preorder specification over all finite mixed records and arrays",
	);
	const freezeGuard = jsonGuards.get("freeze");
	ok(freezeGuard);
	const closedRoot = "(=> (select state root) (prefix state width))";
	ok(tree.includes(closedRoot));
	const closure = closedRoot
		.replace("(select state root)", "(and container frozen)")
		.replace("(prefix state width)", "childrenFrozen");
	const freeze = readFileSync(new URL("Freeze.smt2", import.meta.url), "utf8")
		.replace("@freeze", freezeGuard)
		.replace("@closure", closure);
	strictEqual(run(freeze), "unsat\nsat\nsat\nsat");
	for (const [from, to] of [
		[freezeGuard, "false"],
		["width false (= width 0)", "width true (= width 0)"],
		["width 0 true", "width 0 false"],
		["(+ cursor 1)", "(+ cursor 2)"],
		[
			"(returned k height width true deep)",
			"(returned k height width false deep)",
		],
		[
			"(visit k height width frozen deep)))",
			"(visit k height width frozen false)))",
		],
		["(or (not (container child)) sealed)", "sealed"],
	] as const)
		strictEqual(run(freeze.replace(from, to)).split("\n")[0], "sat", from);
	console.log(
		"Every frozen container encountered on a cloned JSON graph has recursively frozen children",
	);
	for (const name of jsonGuards.keys())
		strictEqual(run(translateTree(name)).split("\n")[1], "sat", name);
	console.log(
		"JSON node dispatch, first invalid child and structural descent proved",
	);
	strictEqual(run(proof), "sat\nunsat");
	for (const rule of substitutions)
		strictEqual(
			run(proof.replace(rule, rule.replace(/Bool \w+\)$/, "Bool false)"))),
			"sat\nsat",
		);

	const invalid = signals.get("$invalid");
	const accepted = signals.get("$accepted");
	const success = signals.get("$success");
	ok(invalid && accepted && success && signals.size === 3);
	const acceptance = `(define-fun parserReturns ((invalid Bool)(valid Bool)) Bool (let ((ok (and (not ${invalid}) ${accepted}))) ${success}))`;
	const exit = readFileSync(
		new URL("ParserExit.smt2", import.meta.url),
		"utf8",
	).replace("@exit", acceptance);
	strictEqual(run(exit), "unsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(not invalid)", "true"],
		["invalid) valid", "invalid) true"],
		[") ok))", ") valid))"],
	] as const) {
		ok(exit.includes(from));
		strictEqual(run(exit.replace(from, to)).split("\n")[0], "sat", from);
	}
	return acceptance;
}
