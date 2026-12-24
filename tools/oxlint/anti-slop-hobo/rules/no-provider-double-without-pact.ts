import { defineRule, type ESTree } from "@oxlint/plugins";
import type { FunctionExpression, Property } from "../shared/nodes.ts";

const PACT_REPLAYS = new Set([
	"pactBackedTransport",
	"createMockProviderFromPact",
]);
const DOUBLE_KEYS = new Set(["fetch", "fetchImpl", "transport"]);
const DOUBLE_TYPES = new Set(["HttpTransport"]);

function isFunction(
	node: ESTree.Node | null | undefined,
): node is ESTree.ArrowFunctionExpression | FunctionExpression {
	return (
		node?.type === "ArrowFunctionExpression" ||
		node?.type === "FunctionExpression"
	);
}

function onlyRefuses(node: ESTree.Node | null | undefined): boolean {
	if (
		(node?.type !== "ArrowFunctionExpression" &&
			node?.type !== "FunctionExpression") ||
		node.body?.type !== "BlockStatement"
	)
		return false;
	const statements = node.body.body;
	return (
		statements.at(-1)?.type === "ThrowStatement" &&
		statements.every((statement) => statement.type !== "ReturnStatement")
	);
}

function isDouble(node: ESTree.Node | null | undefined): boolean {
	return isFunction(node) && !onlyRefuses(node);
}

function isFetchTypeQuery(node: ESTree.Node | null | undefined): boolean {
	return (
		node?.type === "TSTypeQuery" &&
		node.exprName.type === "Identifier" &&
		node.exprName.name === "fetch"
	);
}

function isDoubleType(node: ESTree.Node | null | undefined): boolean {
	if (isFetchTypeQuery(node)) return true;
	return (
		node?.type === "TSTypeReference" &&
		node.typeName.type === "Identifier" &&
		DOUBLE_TYPES.has(node.typeName.name)
	);
}

function isDefaultExport(node: Property): boolean {
	const owner = node.parent;
	return (
		owner?.type === "ObjectExpression" &&
		owner.parent?.type === "ExportDefaultDeclaration"
	);
}

function propertyName(node: Property): string | undefined {
	if (node.computed) return undefined;
	if (node.key.type === "Identifier") return node.key.name;
	return node.key.type === "Literal" ? String(node.key.value) : undefined;
}

const PACT_HELPER_MODULE = /(?:^|\/)pact[\w-]*(?:\.[cm]?[jt]s)?$/u;

function importsPactReplay(program: ESTree.Program): boolean {
	return program.body.some(
		(statement) =>
			statement.type === "ImportDeclaration" &&
			((statement.source.value.startsWith(".") &&
				PACT_HELPER_MODULE.test(statement.source.value)) ||
				statement.specifiers.some(
					(specifier) =>
						specifier.type === "ImportSpecifier" &&
						specifier.imported.type === "Identifier" &&
						PACT_REPLAYS.has(specifier.imported.name),
				)),
	);
}

const BINDING_NAME = /^[A-Z][A-Z0-9_]*$/u;
const PRODUCER_MODULE = /^(?:\.|@hobo\/)/u;

function importedProducers(program: ESTree.Program): Set<string> {
	const names = new Set<string>();
	for (const statement of program.body)
		if (
			statement.type === "ImportDeclaration" &&
			statement.importKind !== "type" &&
			PRODUCER_MODULE.test(statement.source.value)
		)
			for (const specifier of statement.specifiers)
				if (
					specifier.type !== "ImportSpecifier" ||
					specifier.importKind !== "type"
				)
					names.add(specifier.local.name);
	return names;
}

function rootName(node: ESTree.Node): string | undefined {
	let current: ESTree.Node = node;
	for (;;) {
		if (current.type === "Identifier") return current.name;
		if (current.type === "MemberExpression") current = current.object;
		else if (current.type === "CallExpression") current = current.callee;
		else if (current.type === "NewExpression") current = current.callee;
		else if (current.type === "AwaitExpression") current = current.argument;
		else return undefined;
	}
}

function children(node: ESTree.Node): ESTree.Node[] {
	return Object.entries(node).flatMap(([key, value]) => {
		if (key === "parent") return [];
		const items: unknown[] = Array.isArray(value) ? value : [value];
		return items.filter(
			(item): item is ESTree.Node =>
				item instanceof Object &&
				Object.prototype.toString.call(item) === "[object Object]" &&
				"type" in item,
		);
	});
}

function returnedValues(fn: ESTree.Node): ESTree.Node[] {
	const values: ESTree.Node[] = [];
	if (
		fn.type === "ArrowFunctionExpression" &&
		fn.body.type !== "BlockStatement"
	)
		values.push(fn.body);
	const pending = [fn];
	for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
		if (node.type === "ReturnStatement" && node.argument !== null)
			values.push(node.argument);
		pending.push(...children(node));
	}
	return values;
}

interface Delegation {
	readonly members: Set<string>;
	readonly calls: Set<string>;
}

function delegatedRoots(fn: ESTree.Node): Delegation {
	const delegation: Delegation = { members: new Set(), calls: new Set() };
	for (const returned of returnedValues(fn)) {
		const value =
			returned.type === "AwaitExpression" ? returned.argument : returned;
		if (value.type !== "CallExpression") continue;
		if (value.callee.type === "MemberExpression") {
			const name = rootName(value.callee.object);
			if (name !== undefined) delegation.members.add(name);
		} else if (value.callee.type === "Identifier")
			delegation.calls.add(value.callee.name);
	}
	return delegation;
}

function directReturns(fn: ESTree.Node): ESTree.Node[] {
	if (
		fn.type === "ArrowFunctionExpression" &&
		fn.body.type !== "BlockStatement"
	)
		return [fn.body];
	const values: ESTree.Node[] = [];
	const pending = children(fn);
	for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
		if (isFunction(node) || node.type === "FunctionDeclaration") continue;
		if (node.type === "ReturnStatement" && node.argument !== null)
			values.push(node.argument);
		pending.push(...children(node));
	}
	return values;
}

function returnsDoubleType(
	node: ESTree.Function | ESTree.ArrowFunctionExpression,
): boolean {
	return isDoubleType(node.returnType?.typeAnnotation);
}

const NETWORK_MODULE = /^(?:node:)?(?:https?|http2|net|tls)$|^undici$/u;

function declaresName(program: ESTree.Program, name: string): boolean {
	const pending: ESTree.Node[] = [program];
	for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
		if (
			(node.type === "VariableDeclarator" ||
				node.type === "FunctionDeclaration") &&
			node.id?.type === "Identifier" &&
			node.id.name === name
		)
			return true;
		pending.push(...children(node));
	}
	return false;
}

function importedNetworkClients(program: ESTree.Program): Set<string> {
	const names = new Set<string>(
		declaresName(program, "fetch") ? [] : ["fetch"],
	);
	for (const statement of program.body)
		if (statement.type === "ImportDeclaration")
			for (const specifier of statement.specifiers)
				if (NETWORK_MODULE.test(statement.source.value))
					names.add(specifier.local.name);
				else names.delete(specifier.local.name);
	return names;
}

function parameterNames(fn: ESTree.Node): Set<string> {
	const names = new Set<string>();
	if (fn.type === "ArrowFunctionExpression" || fn.type === "FunctionExpression")
		for (const param of fn.params)
			if (param.type === "Identifier") names.add(param.name);
	return names;
}

function forwardsToNetwork(fn: ESTree.Node, clients: Set<string>): boolean {
	const shadowed = parameterNames(fn);
	const pending = children(fn);
	for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
		if (node.type === "CallExpression") {
			const name = rootName(node.callee);
			if (name !== undefined && clients.has(name) && !shadowed.has(name))
				return true;
		}
		pending.push(...children(node));
	}
	return false;
}

const FIRST_PARTY_MODULE = /^(?:\.|\/|node:|@hobo\/)/u;

function thirdPartyImports(program: ESTree.Program): Set<string> {
	const names = new Set<string>();
	for (const statement of program.body)
		if (
			statement.type === "ImportDeclaration" &&
			statement.importKind !== "type" &&
			!FIRST_PARTY_MODULE.test(statement.source.value)
		)
			for (const specifier of statement.specifiers)
				names.add(specifier.local.name);
	return names;
}

function callRoots(node: ESTree.Node): string[] {
	const roots: string[] = [];
	let current: ESTree.Node = node;
	for (;;) {
		if (current.type === "CallExpression" || current.type === "NewExpression") {
			const name = rootName(current.callee);
			if (name !== undefined) roots.push(name);
			current = current.callee;
		} else if (current.type === "MemberExpression") current = current.object;
		else if (
			current.type === "AwaitExpression" ||
			current.type === "TSAsExpression" ||
			current.type === "TSNonNullExpression"
		)
			current =
				current.type === "AwaitExpression"
					? current.argument
					: current.expression;
		else return roots;
	}
}

function boundNames(target: ESTree.Node): string[] {
	if (target.type === "Identifier") return [target.name];
	if (target.type === "ObjectPattern")
		return target.properties.flatMap((property) =>
			property.type === "Property" ? boundNames(property.value) : [],
		);
	if (target.type === "AssignmentPattern") return boundNames(target.left);
	return [];
}

function liveClients(program: ESTree.Program): Set<string> {
	const sources = thirdPartyImports(program);
	const clients = new Set<string>();
	const bindings: [ESTree.Node, ESTree.Node][] = [];
	const pending: ESTree.Node[] = [program];
	for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
		if (node.type === "VariableDeclarator" && node.init !== null)
			bindings.push([node.id, node.init]);
		else if (node.type === "AssignmentExpression")
			bindings.push([node.left, node.right]);
		pending.push(...children(node));
	}
	for (let grew = true; grew; ) {
		grew = false;
		for (const [target, value] of bindings) {
			const root = rootName(value);
			const fromClient =
				(root !== undefined && clients.has(root)) ||
				callRoots(value).some((name) => sources.has(name));
			if (!fromClient) continue;
			for (const name of boundNames(target))
				if (!clients.has(name)) {
					clients.add(name);
					grew = true;
				}
		}
	}
	return clients;
}

function passesParameters(
	call: ESTree.CallExpression,
	parameters: Set<string>,
): boolean {
	return call.arguments.some(
		(argument) =>
			(argument.type === "Identifier" && parameters.has(argument.name)) ||
			(argument.type === "ObjectExpression" &&
				argument.properties.some(
					(property) =>
						property.type === "SpreadElement" &&
						property.argument.type === "Identifier" &&
						parameters.has(property.argument.name),
				)),
	);
}

function forwardsToClient(
	fn: ESTree.Node,
	clients: Set<string>,
	sources: Set<string>,
): boolean {
	const shadowed = parameterNames(fn);
	const pending = children(fn);
	for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
		if (
			node.type === "CallExpression" &&
			node.callee.type === "MemberExpression" &&
			passesParameters(node, shadowed)
		) {
			const name = rootName(node.callee);
			if (
				(name !== undefined && clients.has(name) && !shadowed.has(name)) ||
				callRoots(node.callee.object).some((root) => sources.has(root))
			)
				return true;
		}
		pending.push(...children(node));
	}
	return false;
}

function enclosingParameters(fn: ESTree.Node): Set<string> {
	const names = new Set<string>();
	for (
		let node = fn.parent;
		node !== undefined && node !== null;
		node = node.parent
	)
		if (isFunction(node) || node.type === "FunctionDeclaration")
			for (const param of node.params) {
				const target = param.type === "AssignmentPattern" ? param.left : param;
				if (target.type === "Identifier") names.add(target.name);
			}
	for (const own of parameterNames(fn)) names.delete(own);
	return names;
}

function forwardsToCaller(fn: ESTree.Node): boolean {
	return forwardsToNetwork(fn, enclosingParameters(fn));
}

function isBindingKey(node: ESTree.Node | null | undefined): boolean {
	if (node?.type !== "Property") return false;
	const name = propertyName(node);
	return name !== undefined && BINDING_NAME.test(name);
}

function ownerName(node: Property): string | undefined {
	const owner = node.parent;
	if (owner?.type !== "ObjectExpression") return undefined;
	const declarator = owner.parent;
	return declarator?.type === "VariableDeclarator" &&
		declarator.id.type === "Identifier"
		? declarator.id.name
		: undefined;
}

function isAccessor(node: Property): boolean {
	return node.kind === "get" || node.kind === "set";
}

function isServiceBinding(node: Property): boolean {
	const owner = node.parent;
	return owner?.type === "ObjectExpression" && isBindingKey(owner.parent);
}

function stubsGlobalFetch(node: ESTree.CallExpression): boolean {
	const callee = node.callee;
	const [name, value] = node.arguments;
	return (
		callee.type === "MemberExpression" &&
		!callee.computed &&
		callee.object.type === "Identifier" &&
		callee.object.name === "vi" &&
		callee.property.type === "Identifier" &&
		callee.property.name === "stubGlobal" &&
		name?.type === "Literal" &&
		name.value === "fetch" &&
		isDouble(value)
	);
}

function assignsGlobalFetch(node: ESTree.AssignmentExpression): boolean {
	const target = node.left;
	return (
		target.type === "MemberExpression" &&
		!target.computed &&
		target.object.type === "Identifier" &&
		target.object.name === "globalThis" &&
		target.property.type === "Identifier" &&
		target.property.name === "fetch" &&
		isDouble(node.right)
	);
}

export const noProviderDoubleWithoutPactRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow a hand-made fetch or HttpTransport double in a provider test that replays no pact.",
		},
		messages: {
			doubleWithoutPact:
				"This provider test answers requests from a hand-made double, so nothing checks it against the provider's API. Write a hand-authored pact from the provider's documented API under the package's contracts/ and drive the code through pactBackedTransport from @hobo/testing-core, asserting countUnmatched() is 0 and fidelityViolations() is empty.",
		},
	},
	createOnce(context) {
		let replaysPact = false;
		const producers = new Set<string>();
		const bindings = new Set<string>();
		let networkClients = new Set<string>();
		let clients = new Set<string>();
		let sources = new Set<string>();
		const pending: {
			node: ESTree.Node;
			owner: string | undefined;
			roots: Delegation;
		}[] = [];
		const built = new Set<string>();
		const report = (node: ESTree.Node, fn: ESTree.Node, owner?: string) => {
			if (
				forwardsToNetwork(fn, networkClients) ||
				forwardsToCaller(fn) ||
				forwardsToClient(fn, clients, sources)
			)
				return;
			pending.push({ node, owner, roots: delegatedRoots(fn) });
		};
		const grounded = ({ members, calls }: Delegation) =>
			[...members].some((root) => producers.has(root)) ||
			[...calls].some((name) => built.has(name));
		const inspectReturns = (
			fn: ESTree.Function | ESTree.ArrowFunctionExpression,
		) => {
			if (!returnsDoubleType(fn)) return;
			for (const value of directReturns(fn))
				if (isDouble(value)) report(value, value);
		};
		return {
			Program(node) {
				replaysPact = importsPactReplay(node);
				producers.clear();
				built.clear();
				for (const name of importedProducers(node)) producers.add(name);
				bindings.clear();
				networkClients = importedNetworkClients(node);
				sources = thirdPartyImports(node);
				clients = liveClients(node);
				pending.length = 0;
			},
			"Program:exit"() {
				if (replaysPact) return;
				if (pending.some(({ roots }) => grounded(roots))) return;
				for (const { node, owner } of pending)
					if (owner === undefined || !bindings.has(owner))
						context.report({ node, messageId: "doubleWithoutPact" });
			},
			TSAsExpression(node) {
				if (isFetchTypeQuery(node.typeAnnotation) && isDouble(node.expression))
					report(node, node.expression);
			},
			TSSatisfiesExpression(node) {
				if (isFetchTypeQuery(node.typeAnnotation) && isDouble(node.expression))
					report(node, node.expression);
			},
			Property(node) {
				if (isBindingKey(node) && node.value.type === "Identifier")
					bindings.add(node.value.name);
				const name = propertyName(node);
				if (
					name !== undefined &&
					DOUBLE_KEYS.has(name) &&
					isDouble(node.value) &&
					!isAccessor(node) &&
					!isDefaultExport(node) &&
					!isServiceBinding(node)
				)
					report(node, node.value, ownerName(node));
			},
			VariableDeclarator(node) {
				if (node.id.type !== "Identifier") return;
				const source = node.init === null ? undefined : rootName(node.init);
				if (
					source !== undefined &&
					node.init?.type !== "Identifier" &&
					node.init?.type !== "MemberExpression" &&
					producers.has(source)
				) {
					producers.add(node.id.name);
					built.add(node.id.name);
				}
				if (
					isDoubleType(node.id.typeAnnotation?.typeAnnotation) &&
					node.init !== null &&
					isDouble(node.init)
				)
					report(node, node.init);
			},
			CallExpression(node) {
				if (stubsGlobalFetch(node)) report(node, node.arguments[1] ?? node);
			},
			AssignmentExpression(node) {
				if (assignsGlobalFetch(node)) report(node, node.right);
			},
			FunctionDeclaration: inspectReturns,
			FunctionExpression: inspectReturns,
			ArrowFunctionExpression: inspectReturns,
		};
	},
});
