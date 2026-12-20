import { ok, strictEqual } from "node:assert/strict";
import ts from "typescript";

export function diagnosticChecker(file: ts.SourceFile) {
	const patterns = new Map<string, string>();
	const enums = new Set<string>();
	for (const stmt of file.statements) {
		if (!ts.isVariableStatement(stmt)) continue;
		for (const declaration of stmt.declarationList.declarations) {
			const name = declaration.name.getText(),
				value = declaration.initializer;
			if (!value) continue;
			if (/^pattern\d+$/.test(name)) {
				ok(ts.isNewExpression(value));
				const pattern = value.arguments?.[0];
				ok(pattern && ts.isStringLiteral(pattern));
				patterns.set(name, pattern.getText());
			}
			if (/^schema\d+$/.test(name)) {
				const schema = JSON.parse(value.getText());
				for (const key of Object.keys(schema.properties ?? {}))
					if (Array.isArray(schema.properties[key].enum))
						enums.add(`${name}.properties.${key}.enum`);
			}
		}
	}
	return (node: ts.ObjectLiteralExpression) => {
		const guard = ts.findAncestor(node, ts.isIfStatement);
		ok(guard);
		const test = guard.expression.getText();
		const owner = ts.findAncestor(
			node,
			(n) =>
				ts.isIfStatement(n) &&
				/^data\.\w+ !== undefined$/.test(n.expression.getText()),
		);
		const field =
			owner && ts.isIfStatement(owner)
				? owner.expression.getText().split(" ")[0]?.slice(5)
				: undefined;
		const nested = ts.findAncestor(
			node,
			(n) =>
				ts.isIfStatement(n) &&
				/^data\d+\.\w+ !== undefined$/.test(n.expression.getText()),
		);
		let suffix = "",
			refinement = "";
		if (nested && ts.isIfStatement(nested)) {
			const match = /^(data\d+)\.(\w+) !== undefined$/.exec(
				nested.expression.getText(),
			);
			ok(field && match?.[1] && match[2] && owner && ts.isIfStatement(owner));
			const block = owner.thenStatement;
			ok(ts.isBlock(block));
			strictEqual(
				block.statements[0]?.getText(),
				`let ${match[1]} = data.${field};`,
			);
			suffix = `/${match[2]}`;
			refinement = `/allOf/1/properties/${match[2]}`;
		}
		const path = field
			? `instancePath: instancePath + "/${field}${suffix}"`
			: "instancePath";
		const base = field ? `#/properties/${field}${refinement}` : "#";
		const [location, schema] = node.properties;
		strictEqual(location?.getText(), path);
		ok(
			schema &&
				ts.isPropertyAssignment(schema) &&
				ts.isStringLiteral(schema.initializer),
		);
		const pointer = schema.initializer.text;
		function check(keyword: string, params: string, message: string) {
			const part = pointer.slice(base.length, -keyword.length - 1);
			ok(part === "" || (field && !nested && /^\/allOf\/\d+$/.test(part)));
			strictEqual(
				node.getText(),
				`{ ${path}, schemaPath: "${base}${part}/${keyword}", keyword: "${keyword}", params: ${params}, message: ${message} }`,
			);
		}
		const bound = /^data\d* (>|<|>=|<=) (\d+) \|\| isNaN/.exec(test);
		if (bound) {
			const [, op, n] = bound;
			const mapping = new Map([
				["<", ["minimum", ">="]],
				[">", ["maximum", "<="]],
				["<=", ["exclusiveMinimum", ">"]],
				[">=", ["exclusiveMaximum", "<"]],
			]);
			const pair = op && mapping.get(op);
			ok(pair);
			const [keyword, comparison] = pair;
			ok(keyword && comparison);
			return check(
				keyword,
				`{ comparison: "${comparison}", limit: ${n} }`,
				`"must be ${comparison} ${n}"`,
			);
		}
		const key = /\bkey\d+\b/.exec(test)?.[0];
		if (key)
			return check(
				"additionalProperties",
				`{ additionalProperty: ${key} }`,
				'"must NOT have additional properties"',
			);
		const missing = /\bmissing\d+\b/.exec(test)?.[0];
		if (missing)
			return check(
				"required",
				`{ missingProperty: ${missing} }`,
				`"must have required property '" + ${missing} + "'"`,
			);
		if (/^valid\d+$/.test(test))
			return check("not", "{}", '"must NOT be valid"');
		if (test.startsWith('"review-previous-target" !== '))
			return check(
				"const",
				'{ allowedValue: "review-previous-target" }',
				'"must be equal to constant"',
			);
		if (/^data\d+\.length < 1$/.test(test))
			return check(
				"minItems",
				"{ limit: 1 }",
				'"must NOT have fewer than 1 items"',
			);
		const pattern = /^!(pattern\d+)\.test/.exec(test)?.[1];
		if (pattern) {
			const literal = patterns.get(pattern);
			ok(literal);
			return check(
				"pattern",
				`{ pattern: ${literal} }`,
				`"must match pattern \\"" + ${literal} + "\\""`,
			);
		}
		if (/^!\(+data\d+ === "/.test(test)) {
			const ref = /allowedValues: (schema\d+\.properties\.\w+\.enum)/.exec(
				node.getText(),
			)?.[1];
			ok(ref && enums.has(ref) && ref.endsWith(`.properties.${field}.enum`));
			return check(
				"enum",
				`{ allowedValues: ${ref} }`,
				'"must be equal to one of the allowed values"',
			);
		}
		const type = test.startsWith("Array.isArray(")
			? "array"
			: test.includes("% 1")
				? "integer"
				: /typeof [\w.]+ [!=]+ "(object|boolean|string|number)"/.exec(
						test,
					)?.[1];
		ok(type, test);
		check("type", `{ type: "${type}" }`, `"must be ${type}"`);
	};
}
