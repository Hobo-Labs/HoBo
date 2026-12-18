import { defineRule } from "@oxlint/plugins";

import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";

const joseVerifiers = new Set([
	"compactVerify",
	"flattenedVerify",
	"generalVerify",
	"jwtVerify",
]);
const cryptoVerifiers = new Set(["createVerify", "verify"]);
const cryptoModules = new Set(["crypto", "node:crypto"]);
const joseHeaderMembers = new Set(["alg", "kid"]);

type ImportedCallee = Readonly<{ source: string; name: string }>;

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

function importOf(
	sourceCode: SourceCode,
	identifier: ESTree.IdentifierReference,
): ImportedCallee | null {
	const variable = resolveVariable(sourceCode, identifier);
	if (variable === null) return null;
	for (const definition of variable.defs) {
		if (
			definition.type !== "ImportBinding" ||
			definition.parent?.type !== "ImportDeclaration"
		)
			continue;
		const source = String(definition.parent.source.value);
		const node = definition.node;
		if (node.type === "ImportSpecifier") {
			const name =
				node.imported.type === "Identifier"
					? node.imported.name
					: String(node.imported.value);
			return { source, name };
		}
		return { source, name: "*" };
	}
	return null;
}

function memberName(callee: ESTree.Expression): string | null {
	if (!("property" in callee) || !("computed" in callee)) return null;
	const property = callee.property;
	if (callee.computed)
		return property.type === "Literal" && typeof property.value === "string"
			? property.value
			: null;
	return property.type === "Identifier" ? property.name : null;
}

function verifierCalled(
	sourceCode: SourceCode,
	callee: ESTree.Expression,
): "jose" | "crypto" | null {
	if (callee.type === "Identifier") {
		const imported = importOf(sourceCode, callee);
		if (imported === null) return null;
		if (imported.source === "jose" && joseVerifiers.has(imported.name))
			return "jose";
		if (
			cryptoModules.has(imported.source) &&
			cryptoVerifiers.has(imported.name)
		)
			return "crypto";
		return null;
	}
	const method = memberName(callee);
	if (method === null || !("object" in callee)) return null;
	const target = callee.object;
	if (method === "verify" && memberName(target) === "subtle") return "crypto";
	if (target.type !== "Identifier") return null;
	const imported = importOf(sourceCode, target);
	if (imported === null || imported.name !== "*") return null;
	if (imported.source === "jose" && joseVerifiers.has(method)) return "jose";
	if (cryptoModules.has(imported.source) && cryptoVerifiers.has(method))
		return "crypto";
	return null;
}

function keyName(key: ESTree.Node): string | null {
	if (key.type === "Identifier") return key.name;
	if (key.type === "Literal" && typeof key.value === "string") return key.value;
	return null;
}

function splitsOnDot(node: ESTree.CallExpression): boolean {
	if (memberName(node.callee) !== "split") return false;
	const [separator] = node.arguments;
	return separator?.type === "Literal" && separator.value === ".";
}

function joinsTwoSegments(node: ESTree.TemplateLiteral): boolean {
	const cooked = node.quasis.map((quasi) => quasi.value.cooked);
	return (
		node.expressions.length === 2 &&
		cooked[0] === "" &&
		cooked[1] === "." &&
		cooked[2] === ""
	);
}

export const noDirectTokenVerifyRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow direct jose or node:crypto signature verification of JOSE tokens; verify through verifyJws or verifyJwt from @hobo/fleet-core/keys.",
		},
		messages: {
			directTokenVerify:
				"Verify this token with verifyJws or verifyJwt from @hobo/fleet-core/keys, which binds each JWK to its alg, kty and use and checks the claims against an injected clock.",
		},
	},
	createOnce(context) {
		let cryptoCalls: ESTree.CallExpression[] = [];
		let handlesJoseHeader = false;
		let handlesCompactSerialization = false;
		return {
			before() {
				cryptoCalls = [];
				handlesJoseHeader = false;
				handlesCompactSerialization = false;
			},
			CallExpression(node) {
				if (
					node.callee.type === "Super" ||
					node.callee.type === "V8IntrinsicExpression"
				)
					return;
				const verifier = verifierCalled(context.sourceCode, node.callee);
				if (verifier === "jose")
					context.report({ node, messageId: "directTokenVerify" });
				if (verifier === "crypto") cryptoCalls.push(node);
				if (splitsOnDot(node)) handlesCompactSerialization = true;
			},
			TemplateLiteral(node) {
				if (joinsTwoSegments(node)) handlesCompactSerialization = true;
			},
			MemberExpression(node) {
				const name = memberName(node);
				if (name !== null && joseHeaderMembers.has(name))
					handlesJoseHeader = true;
			},
			Property(node) {
				const name = keyName(node.key);
				if (name !== null && joseHeaderMembers.has(name))
					handlesJoseHeader = true;
			},
			Literal(node) {
				if (
					typeof node.value === "string" &&
					node.value.includes("/.well-known/jwks")
				)
					handlesJoseHeader = true;
			},
			"Program:exit"() {
				if (!handlesJoseHeader || !handlesCompactSerialization) return;
				for (const node of cryptoCalls)
					context.report({ node, messageId: "directTokenVerify" });
			},
		};
	},
});
