import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

const TESTCONTAINERS_MODULE = /^(?:testcontainers|@testcontainers\/[^/]+)$/u;
const UNKNOWN = "\uFFFD";
const MAX_DEPTH = 8;
const STRING_QUOTES = new Set(["'", '"']);

type Expression = ESTree.Expression | ESTree.SpreadElement | ESTree.Node;

type Imports = {
	readonly classes: Set<string>;
	readonly namespaces: Set<string>;
};

function unwrap(node: Expression): Expression {
	let current = node;
	while (
		current.type === "TSAsExpression" ||
		current.type === "TSSatisfiesExpression" ||
		current.type === "TSNonNullExpression" ||
		current.type === "ParenthesizedExpression"
	)
		current = current.expression;
	return current;
}

function resolveVariable(
	sourceCode: SourceCode,
	identifier: ESTree.IdentifierReference,
): Variable | null {
	let scope: Scope | null = sourceCode.getScope(identifier);
	while (scope !== null) {
		const variable = scope.set.get(identifier.name);
		if (variable !== undefined) return variable;
		scope = scope.upper;
	}
	return null;
}

function constInit(
	sourceCode: SourceCode,
	identifier: ESTree.IdentifierReference,
): Expression | null {
	const variable = resolveVariable(sourceCode, identifier);
	if (variable === null || variable.defs.length !== 1) return null;
	const [definition] = variable.defs;
	if (
		definition === undefined ||
		definition.type !== "Variable" ||
		definition.node.type !== "VariableDeclarator" ||
		definition.parent?.kind !== "const" ||
		definition.node.id.type !== "Identifier"
	)
		return null;
	return definition.node.init ?? null;
}

function objectLiteral(
	sourceCode: SourceCode,
	node: Expression,
	depth: number,
): ESTree.ObjectExpression | null {
	if (depth > MAX_DEPTH) return null;
	const value = unwrap(node);
	if (value.type === "ObjectExpression") return value;
	if (
		value.type === "CallExpression" &&
		value.callee.type === "MemberExpression" &&
		!value.callee.computed &&
		value.callee.object.type === "Identifier" &&
		value.callee.object.name === "Object" &&
		value.callee.property.type === "Identifier" &&
		value.callee.property.name === "freeze" &&
		value.arguments[0] !== undefined
	)
		return objectLiteral(sourceCode, value.arguments[0], depth + 1);
	if (value.type === "Identifier") {
		const init = constInit(sourceCode, value);
		return init === null ? null : objectLiteral(sourceCode, init, depth + 1);
	}
	return null;
}

function stringLiteral(node: Expression): string | null {
	const value = unwrap(node);
	if (value.type !== "Literal" || !STRING_QUOTES.has(value.raw?.[0] ?? ""))
		return null;
	return String(value.value);
}

function propertyName(property: ESTree.Property): string | null {
	if (!property.computed && property.key.type === "Identifier")
		return property.key.name;
	return stringLiteral(property.key);
}

function memberName(member: ESTree.MemberExpression): string | null {
	if (!member.computed)
		return member.property.type === "Identifier" ? member.property.name : null;
	return stringLiteral(member.property);
}

function candidates(
	sourceCode: SourceCode,
	node: Expression,
	depth: number,
): readonly string[] {
	if (depth > MAX_DEPTH) return [UNKNOWN];
	const value = unwrap(node);
	if (value.type === "Literal") return [stringLiteral(value) ?? UNKNOWN];
	if (value.type === "TemplateLiteral") {
		let parts: string[] = [value.quasis[0]?.value.cooked ?? UNKNOWN];
		value.expressions.forEach((expression, index) => {
			const options = candidates(sourceCode, expression, depth + 1);
			const tail = value.quasis[index + 1]?.value.cooked ?? UNKNOWN;
			parts = parts.flatMap((head) =>
				options.map((option) => head + option + tail),
			);
		});
		return parts;
	}
	if (value.type === "ConditionalExpression")
		return [
			...candidates(sourceCode, value.consequent, depth + 1),
			...candidates(sourceCode, value.alternate, depth + 1),
		];
	if (value.type === "Identifier") {
		const init = constInit(sourceCode, value);
		return init === null ? [UNKNOWN] : candidates(sourceCode, init, depth + 1);
	}
	if (value.type === "MemberExpression") {
		const name = memberName(value);
		const owner = objectLiteral(sourceCode, value.object, depth + 1);
		if (name === null || owner === null) return [UNKNOWN];
		for (const property of owner.properties)
			if (property.type === "Property" && propertyName(property) === name)
				return candidates(sourceCode, property.value, depth + 1);
		return [UNKNOWN];
	}
	return [UNKNOWN];
}

function carriesTagAndDigest(reference: string): boolean {
	const at = reference.lastIndexOf("@");
	if (at <= 0 || at === reference.length - 1) return false;
	const name = reference.slice(0, at);
	const known = name.replace(/\uFFFD+$/u, "");
	const colon = known.lastIndexOf(":");
	if (colon <= known.lastIndexOf("/")) return false;
	return known === name ? colon < name.length - 1 : colon === known.length - 1;
}

function isTestcontainersClass(imports: Imports, callee: Expression): boolean {
	const target = unwrap(callee);
	if (target.type === "Identifier") return imports.classes.has(target.name);
	return (
		target.type === "MemberExpression" &&
		!target.computed &&
		target.object.type === "Identifier" &&
		imports.namespaces.has(target.object.name)
	);
}

function isImageNameParse(imports: Imports, callee: Expression): boolean {
	const target = unwrap(callee);
	return (
		target.type === "MemberExpression" &&
		!target.computed &&
		target.property.type === "Identifier" &&
		target.property.name === "fromString" &&
		isTestcontainersClass(imports, target.object)
	);
}

export const noTaggedDigestImageRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Reject a `name:tag@digest` image reference passed to a Testcontainers container or ImageName, which drops the digest and pulls a tag that cannot be found.",
		},
		messages: {
			taggedDigest:
				"Testcontainers splits `name:tag@sha256:…` at `@` and dockerode then reads the digest as the tag, so the pull fails inside the stream and container create reports `No such image`. Pass `name@sha256:…` with the tag removed.",
		},
	},
	create(context) {
		const sourceCode = context.sourceCode;
		const imports: Imports = { classes: new Set(), namespaces: new Set() };
		const check = (argument: Expression | undefined, node: ESTree.Node) => {
			if (argument === undefined) return;
			if (candidates(sourceCode, argument, 0).some(carriesTagAndDigest))
				context.report({ node, messageId: "taggedDigest" });
		};
		return {
			ImportDeclaration(node) {
				if (!TESTCONTAINERS_MODULE.test(String(node.source.value))) return;
				for (const specifier of node.specifiers)
					if (specifier.type === "ImportNamespaceSpecifier")
						imports.namespaces.add(specifier.local.name);
					else imports.classes.add(specifier.local.name);
			},
			NewExpression(node) {
				if (isTestcontainersClass(imports, node.callee))
					check(node.arguments[0], node);
			},
			CallExpression(node) {
				if (isImageNameParse(imports, node.callee))
					check(node.arguments[0], node);
			},
		};
	},
});
