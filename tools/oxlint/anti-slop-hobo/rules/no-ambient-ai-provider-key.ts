import type { ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import type { Property } from "../shared/nodes.ts";

const AI_SDK_SCOPE = "@ai-sdk/";
const AI_SDK_CORE = "ai";
const CORE_PROVIDER_FACTORIES = new Set(["createGateway"]);
const PROVIDER_FACTORY = /^create[A-Z][A-Za-z0-9]*$/u;
const NO_AMBIENT_KEY_PACKAGES =
	/^@ai-sdk\/(?:openai-compatible|provider|provider-utils|ui-utils|react|vue|svelte|angular|rsc|mcp|devtools|harness(?:-[a-z0-9-]+)?)(?:\/|$)/u;
const CREDENTIAL_OPTIONS = new Set([
	"apiKey",
	"authToken",
	"accessKeyId",
	"secretAccessKey",
	"sessionToken",
	"credentialProvider",
	"googleAuthOptions",
	"googleCredentials",
]);
const OWNER_STORE =
	"Pass the key the owner store session resolves from owner://<NAME> (apps/cli/src/owner-store-session.ts) as apiKey or authToken; without one the SDK reads its provider's key from the environment.";

type Node = ESTree.Node;

function isProviderPackage(source: string): boolean {
	return (
		source.startsWith(AI_SDK_SCOPE) && !NO_AMBIENT_KEY_PACKAGES.test(source)
	);
}

function isProviderFactory(source: string, name: string): boolean {
	if (source === AI_SDK_CORE) return CORE_PROVIDER_FACTORIES.has(name);
	return isProviderPackage(source) && PROVIDER_FACTORY.test(name);
}

function importedName(specifier: ESTree.ImportSpecifier): string {
	return specifier.imported.type === "Identifier"
		? specifier.imported.name
		: String(specifier.imported.value);
}

function dynamicImportSource(node: Node): string | undefined {
	const target = node.type === "AwaitExpression" ? node.argument : node;
	if (target.type !== "ImportExpression") return undefined;
	const source = target.source;
	return source.type === "Literal" ? String(source.value) : undefined;
}

function propertyName(property: Property): string | undefined {
	if (property.computed) return undefined;
	if (property.key.type === "Identifier") return property.key.name;
	return property.key.type === "Literal"
		? String(property.key.value)
		: undefined;
}

function suppliesCredential(argument: Node | undefined): boolean {
	if (argument === undefined) return false;
	if (argument.type !== "ObjectExpression") return true;
	return argument.properties.some(
		(property) =>
			property.type === "SpreadElement" ||
			CREDENTIAL_OPTIONS.has(propertyName(property) ?? ""),
	);
}

export const noAmbientAiProviderKeyRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Refuse AI SDK provider factories called without an explicit apiKey or authToken, which read the provider's key from the environment; an argument whose shape is not visible (a variable, a call or an object with a spread) is accepted.",
		},
		messages: {
			ambient:
				"Calls {{factory}} without an explicit apiKey or authToken, so the SDK reads the provider's key from the environment. {{remedy}}",
		},
		schema: [],
	},
	create(context) {
		const factories = new Map<string, string>();
		function check(node: ESTree.CallExpression, factory: string) {
			const [first] = node.arguments;
			if (suppliesCredential(first)) return;
			context.report({
				node,
				messageId: "ambient",
				data: { factory, remedy: OWNER_STORE },
			});
		}
		return {
			ImportDeclaration(node: ESTree.ImportDeclaration) {
				const source = String(node.source.value);
				for (const specifier of node.specifiers) {
					if (specifier.type !== "ImportSpecifier") continue;
					const name = importedName(specifier);
					if (isProviderFactory(source, name))
						factories.set(specifier.local.name, name);
				}
			},
			CallExpression(node: ESTree.CallExpression) {
				const callee = node.callee;
				if (callee.type === "Identifier") {
					const factory = factories.get(callee.name);
					if (factory !== undefined) check(node, factory);
					return;
				}
				if (callee.type !== "MemberExpression" || callee.computed) return;
				if (callee.property.type !== "Identifier") return;
				const source = dynamicImportSource(callee.object);
				if (
					source !== undefined &&
					isProviderFactory(source, callee.property.name)
				)
					check(node, callee.property.name);
			},
		};
	},
});
