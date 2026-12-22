import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { defineRule, type ESTree } from "@oxlint/plugins";

const SKIPPED_DIRECTORIES = new Set([
	".git",
	"node_modules",
	"dist",
	"external",
	".turbo",
	".cache",
]);
const PACT_FILE = /\.pact\.json$/u;
const VERSION_SEGMENT = /^(?:api|v\d+(?:(?:alpha|beta)\d*)?)$/iu;
const VARIABLE_PACT_SEGMENT = /\d|^\{.*\}$|^:/u;
const PLACEHOLDER = "\u0000";
const STRING_QUOTE = /^["']/u;
const TRANSPORT_TYPE = /Transport$/u;
const RESPONSE_TYPE = /^(?!Pact).*Response$/u;
const PROMISE_TYPE = "Promise";
const PACT_WORLD_FACTORY = "pactBackedTransport";
const NAMES_PACT_WORLD_FACTORY = new RegExp(`\\b${PACT_WORLD_FACTORY}\\b`, "u");
const RELATIVE_IMPORT = /^\.\.?\//u;
const SCRIPT_EXTENSION = /\.[cm]?js$/u;
const TYPESCRIPT_EXTENSIONS = [".ts", ".mts", ".cts", ".tsx"];
const MINIMUM_STATIC_MATCHES = 2;

type Segments = readonly string[];

const PACKAGE_MANIFEST = "package.json";

function isPackageRoot(directory: string): boolean {
	return existsSync(path.join(directory, PACKAGE_MANIFEST));
}

function packageRoot(file: string): string | undefined {
	let directory = path.dirname(path.resolve(file));
	for (;;) {
		if (isPackageRoot(directory)) return directory;
		const parent = path.dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
}

function pactFiles(directory: string, found: string[]): string[] {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			const child = path.join(directory, entry.name);
			if (!SKIPPED_DIRECTORIES.has(entry.name) && !isPackageRoot(child))
				pactFiles(child, found);
		} else if (entry.isFile() && PACT_FILE.test(entry.name)) {
			found.push(path.join(directory, entry.name));
		}
	}
	return found;
}

interface PathRules {
	readonly path?: object;
	readonly "$.path"?: object;
}

interface PactInteraction {
	readonly request?: {
		readonly path?: string;
		readonly matchingRules?: PathRules;
	};
	readonly matchingRules?: { readonly request?: PathRules };
}

function matchesPathByRule(interaction: PactInteraction): boolean {
	const rules = [
		interaction.matchingRules?.request,
		interaction.request?.matchingRules,
	];
	return rules.some(
		(rule) => rule?.path !== undefined || rule?.["$.path"] !== undefined,
	);
}

interface PactFile {
	readonly interactions?: readonly PactInteraction[];
}

function interactionPaths(document: PactFile | null): string[] {
	const interactions = document?.interactions;
	if (!Array.isArray(interactions)) return [];
	return interactions.flatMap((interaction: PactInteraction | null) => {
		if (interaction === null) return [];
		const requestPath = interaction.request?.path;
		if (requestPath === undefined || matchesPathByRule(interaction)) return [];
		return [String(requestPath)];
	});
}

function splitPath(value: string): Segments {
	return value.split(/[?#]/u, 1)[0]?.split("/").filter(Boolean) ?? [];
}

function loadPactPaths(root: string): readonly Segments[] {
	const unique = new Map<string, Segments>();
	for (const file of pactFiles(root, [])) {
		let document: PactFile | null;
		try {
			document = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			continue;
		}
		for (const requestPath of interactionPaths(document))
			unique.set(requestPath, splitPath(requestPath));
	}
	return [...unique.values()];
}

const pactPathsByPackage = new Map<string, readonly Segments[]>();

function packagePactPaths(file: string): readonly Segments[] {
	const root = packageRoot(file);
	if (root === undefined) return [];
	const known = pactPathsByPackage.get(root);
	if (known !== undefined) return known;
	const loaded = loadPactPaths(root);
	pactPathsByPackage.set(root, loaded);
	return loaded;
}

const pactBackedModules = new Map<string, boolean>();

function importCandidates(file: string): string[] {
	if (SCRIPT_EXTENSION.test(file))
		return TYPESCRIPT_EXTENSIONS.map((extension) =>
			file.replace(SCRIPT_EXTENSION, extension),
		).concat(file);
	return [file, ...TYPESCRIPT_EXTENSIONS.map((extension) => file + extension)];
}

function importsPactWorld(importer: string, specifier: string): boolean {
	if (!RELATIVE_IMPORT.test(specifier)) return false;
	const target = path.resolve(path.dirname(importer), specifier);
	const known = pactBackedModules.get(target);
	if (known !== undefined) return known;
	const found = importCandidates(target).some(
		(candidate) =>
			statSync(candidate, { throwIfNoEntry: false })?.isFile() &&
			NAMES_PACT_WORLD_FACTORY.test(readFileSync(candidate, "utf8")),
	);
	pactBackedModules.set(target, found);
	return found;
}

function literalPath(value: string): Segments | undefined {
	if (/^https?:\/\//u.test(value)) {
		const host = value.replace(/^https?:\/\/[^/]*/u, "");
		return host === "" ? undefined : splitPath(host);
	}
	return value.startsWith("/") ? splitPath(value) : undefined;
}

function segmentMatches(
	literal: string,
	pact: string,
): "static" | "variable" | "none" {
	if (literal.includes(PLACEHOLDER) || VARIABLE_PACT_SEGMENT.test(pact))
		return "variable";
	return literal === pact ? "static" : "none";
}

function matchesPactPath(literal: Segments, pact: Segments): boolean {
	if (literal.length === 0 || literal.length > pact.length) return false;
	let staticMatches = 0;
	let specific = false;
	for (const [index, segment] of literal.entries()) {
		const verdict = segmentMatches(segment, pact[index] ?? "");
		if (verdict === "none") return false;
		if (verdict === "static") {
			staticMatches += 1;
			if (!VERSION_SEGMENT.test(segment)) specific = true;
		}
	}
	return specific && staticMatches >= MINIMUM_STATIC_MATCHES;
}

function namesPactPath(value: string, pacts: readonly Segments[]): boolean {
	const literal = literalPath(value);
	return (
		literal !== undefined &&
		pacts.some((pact) => matchesPactPath(literal, pact))
	);
}

function templateText(node: ESTree.TemplateLiteral): string {
	return node.quasis
		.map((quasi) => quasi.value.cooked ?? quasi.value.raw)
		.join(PLACEHOLDER);
}

type FunctionNode = ESTree.ArrowFunctionExpression | ESTree.Function;

const FETCH_PROPERTIES = new Set([
	"fetch",
	"fetchImpl",
	"fetchFn",
	"transport",
]);
const MOCK_METHODS = new Set(["mockImplementation", "mockImplementationOnce"]);

function isFunction(node: ESTree.Node): node is FunctionNode {
	return (
		node.type === "ArrowFunctionExpression" ||
		node.type === "FunctionExpression" ||
		node.type === "FunctionDeclaration"
	);
}

function rightmostName(node: ESTree.Node): string | undefined {
	if (node.type === "Identifier") return node.name;
	if (node.type === "TSQualifiedName") return node.right.name;
	if (node.type === "MemberExpression" && !node.computed)
		return node.property.type === "Identifier" ? node.property.name : undefined;
	return undefined;
}

function isFakeType(annotation: ESTree.Node | null | undefined): boolean {
	if (annotation === null || annotation === undefined) return false;
	if (annotation.type === "TSTypeAnnotation")
		return isFakeType(annotation.typeAnnotation);
	if (annotation.type === "TSTypeQuery")
		return rightmostName(annotation.exprName) === "fetch";
	if (annotation.type === "TSTypeReference") {
		const name = rightmostName(annotation.typeName);
		return name !== undefined && TRANSPORT_TYPE.test(name);
	}
	return false;
}

function returnsResponse(annotation: ESTree.Node | null | undefined): boolean {
	if (annotation === null || annotation === undefined) return false;
	if (annotation.type === "TSTypeAnnotation")
		return returnsResponse(annotation.typeAnnotation);
	if (annotation.type !== "TSTypeReference") return false;
	const name = rightmostName(annotation.typeName);
	if (name === PROMISE_TYPE)
		return (annotation.typeArguments?.params ?? []).some(returnsResponse);
	return name !== undefined && RESPONSE_TYPE.test(name);
}

function isFetchName(node: ESTree.Node | undefined): boolean {
	return node?.type === "Literal" && node.value === "fetch";
}

function isFetchMock(callee: ESTree.Node): boolean {
	if (callee.type !== "MemberExpression") return false;
	if (rightmostName(callee) === "stubGlobal") return false;
	const method = rightmostName(callee);
	const spied = callee.object;
	return (
		method !== undefined &&
		MOCK_METHODS.has(method) &&
		spied.type === "CallExpression" &&
		isFetchName(spied.arguments[1])
	);
}

function standsInForProvider(fake: FunctionNode): boolean {
	const parent = fake.parent;
	if (returnsResponse(fake.returnType)) return true;
	if (fake.type === "FunctionDeclaration") return false;
	switch (parent.type) {
		case "PropertyDefinition":
			return parent.value === fake && isFakeType(parent.typeAnnotation);
		case "VariableDeclarator":
			return (
				parent.id.type === "Identifier" && isFakeType(parent.id.typeAnnotation)
			);
		case "TSAsExpression":
		case "TSSatisfiesExpression":
			return isFakeType(parent.typeAnnotation);
		case "Property":
			return (
				parent.value === fake &&
				!parent.computed &&
				parent.key.type === "Identifier" &&
				FETCH_PROPERTIES.has(parent.key.name)
			);
		case "AssignmentExpression":
			return parent.right === fake && rightmostName(parent.left) === "fetch";
		case "CallExpression":
			return (
				(rightmostName(parent.callee) === "stubGlobal" &&
					isFetchName(parent.arguments[0])) ||
				isFetchMock(parent.callee)
			);
		default:
			return false;
	}
}

export const noHandmadeProviderFakeRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow a hand-made fetch or transport fake in a test when it answers a provider path a pact already records; serve the pact through `pactBackedTransport` from `@hobo/testing-core`.",
		},
		messages: {
			handmadeFake:
				"This fake answers {{path}}, which a pact already records. Serve it from the pact with `pactBackedTransport` from `@hobo/testing-core`, and assert `countUnmatched()` is 0 and `fidelityViolations()` is empty.",
		},
	},
	createOnce(context) {
		let named = new Map<ESTree.Node, string>();
		let standIns: FunctionNode[] = [];
		const enclosingClassPath = (fake: FunctionNode): string | undefined => {
			for (
				let ancestor: ESTree.Node | null = fake.parent;
				ancestor !== null && ancestor !== undefined;
				ancestor = ancestor.parent
			)
				if (ancestor.type === "ClassBody") return named.get(ancestor);
			return undefined;
		};
		let pactBacked = false;
		let pacts: readonly Segments[] = [];
		const remember = (node: ESTree.Node, value: string): void => {
			if (!namesPactPath(value, pacts)) return;
			for (
				let ancestor = node.parent;
				ancestor !== null && ancestor !== undefined;
				ancestor = ancestor.parent
			)
				if (
					(isFunction(ancestor) || ancestor.type === "ClassBody") &&
					!named.has(ancestor)
				)
					named.set(ancestor, value);
		};
		return {
			before() {
				named = new Map();
				standIns = [];
				pactBacked = false;
				pacts = packagePactPaths(context.filename);
			},
			Identifier(node) {
				if (node.name === PACT_WORLD_FACTORY) pactBacked = true;
			},
			ImportDeclaration(node) {
				if (importsPactWorld(context.filename, String(node.source.value)))
					pactBacked = true;
			},
			Literal(node) {
				if (STRING_QUOTE.test(node.raw ?? ""))
					remember(node, String(node.value));
			},
			TemplateLiteral(node) {
				remember(node, templateText(node));
			},
			":function"(node: FunctionNode) {
				if (standsInForProvider(node)) standIns.push(node);
			},
			"Program:exit"() {
				if (pactBacked) return;
				for (const fake of standIns) {
					const path = named.get(fake) ?? enclosingClassPath(fake);
					if (path !== undefined)
						context.report({
							node: fake,
							messageId: "handmadeFake",
							data: { path: path.replaceAll(PLACEHOLDER, "${…}") },
						});
				}
			},
		};
	},
});
