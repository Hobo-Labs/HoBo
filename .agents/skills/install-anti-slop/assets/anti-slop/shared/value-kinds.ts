import { createTypeEnvironment, type TypeEnvironment } from "./dictionary-types.ts";

import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";

export type ValueKind = "boolean" | "date" | "number" | "record" | "string" | "unknown";

type TypeNode = ESTree.TSType;
type FunctionNode = ESTree.ArrowFunctionExpression | ESTree.Function;

const ARITHMETIC_OPERATORS = new Set(["-", "*", "/", "%", "**", "|", "&", "^", "<<", ">>", ">>>"]);
const BOOLEAN_OPERATORS = new Set(["<", ">", "<=", ">=", "==", "===", "!=", "!==", "in", "instanceof"]);
const NUMERIC_GLOBAL_CALLS = new Set(["Number", "parseInt", "parseFloat", "BigInt"]);
const NUMERIC_STATIC_METHODS: ReadonlyMap<string, ReadonlySet<string> | "all"> = new Map<string, ReadonlySet<string> | "all">([
	["Date", new Set(["now", "parse", "UTC"])],
	["Math", "all"],
	["Number", "all"],
	["performance", new Set(["now"])],
]);
const NUMERIC_METHODS = new Set([
	"charCodeAt",
	"codePointAt",
	"findIndex",
	"findLastIndex",
	"getDate",
	"getFullYear",
	"getHours",
	"getMilliseconds",
	"getMinutes",
	"getMonth",
	"getSeconds",
	"getTime",
	"getTimezoneOffset",
	"getUTCDate",
	"getUTCFullYear",
	"getUTCHours",
	"getUTCMilliseconds",
	"getUTCMinutes",
	"getUTCMonth",
	"getUTCSeconds",
	"indexOf",
	"lastIndexOf",
	"localeCompare",
	"valueOf",
]);
const NUMERIC_PROPERTIES = new Set(["byteLength", "epochMilliseconds", "epochNanoseconds", "length", "size"]);
const STRING_METHODS = new Set([
	"join",
	"normalize",
	"padEnd",
	"padStart",
	"repeat",
	"replace",
	"replaceAll",
	"toISOString",
	"toLowerCase",
	"toString",
	"toUpperCase",
	"trim",
	"trimEnd",
	"trimStart",
]);
const RECORD_CONSTRUCTORS = new Set(["Array", "Map", "Set", "Object", "URL", "Error", "WeakMap", "WeakSet"]);
const COLLECTION_TYPES = new Set(["Array", "ReadonlyArray", "Set", "ReadonlySet", "Iterable", "IterableIterator"]);
const RECORD_TYPES = new Set(["Array", "ReadonlyArray", "Map", "ReadonlyMap", "Set", "ReadonlySet", "Record", "Promise"]);
const ELEMENT_CALLBACK_METHODS = new Set([
	"every",
	"filter",
	"find",
	"findIndex",
	"findLast",
	"findLastIndex",
	"flatMap",
	"forEach",
	"map",
	"some",
	"sort",
	"toSorted",
]);
const ORDER_PRESERVING_METHODS = new Set(["filter", "slice", "toReversed", "reverse", "sort", "toSorted", "concat"]);
const NUMERIC_UNIT_WORDS = new Set([
	"count",
	"days",
	"epoch",
	"height",
	"hours",
	"idx",
	"index",
	"millis",
	"milliseconds",
	"minutes",
	"ms",
	"nanos",
	"nanoseconds",
	"ns",
	"num",
	"number",
	"sec",
	"seconds",
	"secs",
]);

export function unwrapExpression(expression: ESTree.Expression): ESTree.Expression {
	let current = expression;
	while (
		current.type === "ParenthesizedExpression" ||
		current.type === "TSAsExpression" ||
		current.type === "TSSatisfiesExpression" ||
		current.type === "TSTypeAssertion" ||
		current.type === "TSNonNullExpression" ||
		current.type === "ChainExpression"
	) {
		current = current.expression;
	}
	return current;
}

export function staticPropertyName(member: ESTree.MemberExpression): string | null {
	if (!member.computed && member.property.type === "Identifier") return member.property.name;
	if (member.computed && member.property.type === "Literal" && typeof member.property.value === "string") {
		return member.property.value;
	}
	return null;
}

export function nameWords(name: string): readonly string[] {
	return name
		.replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
		.split(/[\s_$-]+/u)
		.filter((word) => word !== "")
		.map((word) => word.toLowerCase());
}

export function expressionName(expression: ESTree.Expression): string | null {
	const node = unwrapExpression(expression);
	if (node.type === "Identifier") return node.name;
	if (node.type === "MemberExpression") return staticPropertyName(node);
	return null;
}

export function namesNumericUnit(name: string): boolean {
	const words = nameWords(name);
	const last = words.at(-1);
	return last !== undefined && NUMERIC_UNIT_WORDS.has(last);
}

export function calleeMember(
	call: ESTree.CallExpression,
): { readonly object: ESTree.Expression; readonly name: string } | null {
	const callee = unwrapExpression(call.callee as ESTree.Expression);
	if (callee.type !== "MemberExpression" || callee.object.type === "Super") return null;
	const name = staticPropertyName(callee);
	return name === null ? null : { object: callee.object, name };
}

function isGlobalStaticCall(call: ESTree.CallExpression, table: ReadonlyMap<string, ReadonlySet<string> | "all">): boolean {
	const member = calleeMember(call);
	if (member === null) return false;
	const object = unwrapExpression(member.object);
	if (object.type !== "Identifier") return false;
	const methods = table.get(object.name);
	if (methods === undefined) return false;
	return methods === "all" || methods.has(member.name);
}

function isGlobalCall(call: ESTree.CallExpression, object: string, method: string): boolean {
	const member = calleeMember(call);
	if (member === null || member.name !== method) return false;
	const target = unwrapExpression(member.object);
	return target.type === "Identifier" && target.name === object;
}

function resolveVariable(sourceCode: SourceCode, identifier: ESTree.IdentifierReference): Variable | null {
	let scope: Scope | null = sourceCode.getScope(identifier);
	while (scope !== null) {
		const variable = scope.set.get(identifier.name);
		if (variable !== undefined) return variable;
		scope = scope.upper;
	}
	return null;
}

function isEpochMilliseconds(sourceCode: SourceCode, type: ESTree.TSTypeReference): boolean {
	if (type.typeName.type !== "Identifier") return false;
	const variable = resolveVariable(sourceCode, type.typeName);
	if (variable?.defs.length !== 1) return false;
	const [binding] = variable.defs;
	return (
		binding?.type === "ImportBinding" &&
		binding.parent?.type === "ImportDeclaration" &&
		binding.parent.source.value === "@hobo/core/measure" &&
		binding.node.type === "ImportSpecifier" &&
		binding.node.imported.type === "Identifier" &&
		binding.node.imported.name === "EpochMs"
	);
}

function unwrapType(type: TypeNode): TypeNode {
	let current = type;
	while (
		current.type === "TSParenthesizedType" ||
		(current.type === "TSTypeOperator" && current.operator === "readonly")
	) {
		current = current.typeAnnotation;
	}
	return current;
}

function typeName(type: ESTree.TSTypeReference): string | null {
	return type.typeName.type === "Identifier" ? type.typeName.name : null;
}

function firstTypeArgument(type: ESTree.TSTypeReference): TypeNode | null {
	return type.typeArguments?.params[0] ?? null;
}

function combine(kinds: readonly ValueKind[]): ValueKind {
	const [first, ...rest] = kinds;
	if (first === undefined) return "unknown";
	return rest.every((kind) => kind === first) ? first : "unknown";
}

function annotationOfPattern(node: ESTree.Node): TypeNode | null {
	if ("typeAnnotation" in node && node.typeAnnotation && node.typeAnnotation.type === "TSTypeAnnotation") {
		return node.typeAnnotation.typeAnnotation;
	}
	return null;
}

export class ValueKinds {
	readonly #sourceCode: SourceCode;
	#environment: TypeEnvironment | null = null;
	readonly #visiting = new Map<string, Set<ESTree.Node>>();
	#depth = 0;

	constructor(sourceCode: SourceCode) {
		this.#sourceCode = sourceCode;
	}

	get #types(): TypeEnvironment {
		this.#environment ??= createTypeEnvironment(this.#sourceCode.ast);
		return this.#environment;
	}

	#guard<T>(purpose: string, node: ESTree.Node, fallback: T, run: () => T): T {
		let visiting = this.#visiting.get(purpose);
		if (visiting === undefined) {
			visiting = new Set();
			this.#visiting.set(purpose, visiting);
		}
		if (visiting.has(node) || this.#depth > 48) return fallback;
		visiting.add(node);
		this.#depth += 1;
		try {
			return run();
		} finally {
			this.#depth -= 1;
			visiting.delete(node);
		}
	}

	#resolveAlias(type: TypeNode): TypeNode {
		let current = unwrapType(type);
		for (let depth = 0; depth < 8 && current.type === "TSTypeReference"; depth += 1) {
			const name = typeName(current);
			const alias = name === null ? undefined : this.#types.aliases.get(name);
			if (alias === undefined || (alias.typeParameters?.params.length ?? 0) > 0) break;
			current = unwrapType(alias.typeAnnotation);
		}
		return current;
	}

	typeKind(type: TypeNode): ValueKind {
		return this.#guard("typeKind", type, "unknown", () => {
			const node = this.#resolveAlias(type);
			switch (node.type) {
				case "TSNumberKeyword":
				case "TSBigIntKeyword":
					return "number";
				case "TSStringKeyword":
				case "TSTemplateLiteralType":
					return "string";
				case "TSBooleanKeyword":
					return "boolean";
				case "TSTypeLiteral":
				case "TSTupleType":
				case "TSArrayType":
				case "TSFunctionType":
					return "record";
				case "TSLiteralType": {
					const literal = node.literal;
					if (literal.type === "TemplateLiteral") return "string";
					if (literal.type === "UnaryExpression") return "number";
					if (typeof literal.value === "string") return "string";
					if (typeof literal.value === "number" || typeof literal.value === "bigint") return "number";
					if (typeof literal.value === "boolean") return "boolean";
					return "unknown";
				}
				case "TSUnionType":
					return combine(
						node.types
							.filter((member) => member.type !== "TSUndefinedKeyword" && member.type !== "TSNullKeyword")
							.map((member) => this.typeKind(member)),
					);
				case "TSIntersectionType": {
					const kinds = node.types.map((member) => this.typeKind(member));
					return (
						kinds.find((kind) => kind === "number" || kind === "string" || kind === "boolean" || kind === "date") ??
						(kinds.includes("record") ? "record" : "unknown")
					);
				}
				case "TSTypeReference": {
					const name = typeName(node);
					if (name === null) return "unknown";
					if (name === "Date") return "date";
					if (isEpochMilliseconds(this.#sourceCode, node)) return "number";
					if (RECORD_TYPES.has(name)) return "record";
					if (this.#types.interfaces.has(name)) return "record";
					return "unknown";
				}
				default:
					return "unknown";
			}
		});
	}

	#elementType(type: TypeNode): TypeNode | null {
		const node = this.#resolveAlias(type);
		if (node.type === "TSArrayType") return node.elementType;
		if (node.type === "TSTypeReference") {
			const name = typeName(node);
			if (name !== null && COLLECTION_TYPES.has(name)) return firstTypeArgument(node);
		}
		return null;
	}

	#members(type: TypeNode): readonly ESTree.TSSignature[] {
		const node = this.#resolveAlias(type);
		if (node.type === "TSTypeLiteral") return node.members;
		if (node.type === "TSIntersectionType") return node.types.flatMap((member) => this.#members(member));
		if (node.type === "TSTypeReference") {
			const name = typeName(node);
			if (name === null) return [];
			if ((name === "Readonly" || name === "Required" || name === "Partial") && node.typeArguments?.params[0]) {
				return this.#members(node.typeArguments.params[0]);
			}
			return (this.#types.interfaces.get(name) ?? []).flatMap((declaration) => declaration.body.body);
		}
		return [];
	}

	#propertyType(type: TypeNode, property: string): TypeNode | null {
		for (const member of this.#members(type)) {
			if (
				member.type === "TSPropertySignature" &&
				!member.computed &&
				((member.key.type === "Identifier" && member.key.name === property) ||
					(member.key.type === "Literal" && member.key.value === property))
			) {
				return member.typeAnnotation?.typeAnnotation ?? null;
			}
		}
		return null;
	}

	#classPropertyType(node: ESTree.Node, property: string): TypeNode | null {
		let current: ESTree.Node | null = node.parent;
		while (current !== null && current.type !== "ClassBody") current = current.parent;
		if (current === null) return null;
		for (const element of current.body) {
			if (
				element.type === "PropertyDefinition" &&
				!element.computed &&
				element.key.type === "Identifier" &&
				element.key.name === property
			) {
				return element.typeAnnotation?.typeAnnotation ?? null;
			}
		}
		return null;
	}

	#variableType(variable: Variable): TypeNode | null {
		if (variable.defs.length !== 1) return null;
		const [definition] = variable.defs;
		if (definition === undefined) return null;
		const own = annotationOfPattern(definition.name);
		if (own !== null) return own;
		if (definition.type === "Parameter") return this.#callbackParameterType(definition.node, definition.name);
		if (definition.type === "Variable" && definition.node.type === "VariableDeclarator" && definition.node.id === definition.name) {
			const declaration = definition.node.parent;
			const loop = declaration?.parent;
			if (loop?.type === "ForOfStatement" && loop.left === declaration) {
				const iterated = this.expressionType(loop.right);
				return iterated === null ? null : this.#elementType(iterated);
			}
			if (definition.node.init) return this.expressionType(definition.node.init);
		}
		const parent = definition.name.parent;
		if (parent?.type === "AssignmentPattern") {
			const annotated = annotationOfPattern(parent);
			if (annotated !== null) return annotated;
		}
		if (parent?.type === "ArrayPattern") {
			const index = parent.elements.findIndex((element) => element === definition.name);
			const declarator = parent.parent;
			const loop = declarator?.parent?.parent;
			if (declarator?.type === "VariableDeclarator" && loop?.type === "ForOfStatement" && (index === 0 || index === 1)) {
				const iterated = this.expressionType(loop.right);
				const entry = iterated === null ? null : this.#mapEntryType(iterated, index);
				if (entry !== null) return entry;
			}
		}
		const property = parent?.type === "AssignmentPattern" ? parent.parent : parent;
		if (property?.type === "Property" && property.parent?.type === "ObjectPattern" && !property.computed) {
			const patternType = annotationOfPattern(property.parent);
			const key = property.key.type === "Identifier" ? property.key.name : null;
			if (patternType !== null && key !== null) return this.#propertyType(patternType, key);
			const declarator = property.parent.parent;
			if (declarator?.type === "VariableDeclarator" && declarator.init && key !== null) {
				const sourceType = this.expressionType(declarator.init);
				if (sourceType !== null) return this.#propertyType(sourceType, key);
			}
		}
		return null;
	}

	#callbackParameterType(fn: ESTree.Node, name: ESTree.Node): TypeNode | null {
		if (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression") return null;
		const index = fn.params.indexOf(name as ESTree.ParamPattern);
		const call = fn.parent;
		if (call?.type !== "CallExpression" || call.arguments[0] !== fn) return null;
		const member = calleeMember(call);
		if (member === null || !ELEMENT_CALLBACK_METHODS.has(member.name)) return null;
		const comparesPairs = member.name === "sort" || member.name === "toSorted";
		if (index !== 0 && !(comparesPairs && index === 1)) return null;
		const receiverType = this.expressionType(member.object);
		return receiverType === null ? null : this.#elementType(receiverType);
	}

	#mapEntryType(type: TypeNode, index: number): TypeNode | null {
		const node = this.#resolveAlias(type);
		if (node.type !== "TSTypeReference") return null;
		const name = typeName(node);
		if (name !== "Map" && name !== "ReadonlyMap") return null;
		return node.typeArguments?.params[index] ?? null;
	}

	#mapValueType(type: TypeNode): TypeNode | null {
		const node = this.#resolveAlias(type);
		if (node.type !== "TSTypeReference") return null;
		const name = typeName(node);
		if (name !== "Map" && name !== "ReadonlyMap") return null;
		return node.typeArguments?.params[1] ?? null;
	}

	#functionReturnType(type: TypeNode): TypeNode | null {
		const node = this.#resolveAlias(type);
		if (node.type === "TSFunctionType") return node.returnType?.typeAnnotation ?? null;
		return null;
	}

	#methodReturnType(objectType: TypeNode, method: string): TypeNode | null {
		for (const member of this.#members(objectType)) {
			if (member.type !== "TSMethodSignature" && member.type !== "TSPropertySignature") continue;
			if (member.computed || member.key.type !== "Identifier" || member.key.name !== method) continue;
			if (member.type === "TSMethodSignature") return member.returnType?.typeAnnotation ?? null;
			if (member.type === "TSPropertySignature" && member.typeAnnotation) {
				return this.#functionReturnType(member.typeAnnotation.typeAnnotation);
			}
		}
		return null;
	}

	#functionValueKind(value: ESTree.Expression): ValueKind {
		const node = unwrapExpression(value);
		if (node.type === "LogicalExpression") {
			const left = this.#functionValueKind(node.left);
			return left === "unknown" ? this.#functionValueKind(node.right) : left;
		}
		const type = this.expressionType(node);
		if (type !== null) {
			const returned = this.#functionReturnType(type);
			if (returned !== null) return this.typeKind(returned);
		}
		if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") return this.returnKind(node);
		if (node.type === "MemberExpression" && node.object.type !== "Super") {
			const object = unwrapExpression(node.object);
			const name = staticPropertyName(node);
			if (object.type === "Identifier" && name !== null) {
				const methods = NUMERIC_STATIC_METHODS.get(object.name);
				if (methods === "all" || methods?.has(name)) return "number";
			}
			return "unknown";
		}
		if (node.type === "CallExpression") {
			const member = calleeMember(node);
			if (member?.name === "bind") return this.#functionValueKind(member.object);
		}
		return "unknown";
	}

	#variableValue(variable: Variable): ESTree.Expression | null {
		if (variable.defs.length !== 1) return null;
		const [definition] = variable.defs;
		if (definition === undefined) return null;
		const parent = definition.name.parent;
		if (parent?.type === "AssignmentPattern" && parent.left === definition.name) return parent.right;
		if (definition.type === "Variable" && definition.node.type === "VariableDeclarator" && definition.node.id === definition.name) {
			return definition.node.init ?? null;
		}
		return null;
	}

	expressionType(expression: ESTree.Expression): TypeNode | null {
		return this.#guard("expressionType", expression, null, () => {
			const node = unwrapExpression(expression);
			if (node.type === "Identifier") {
				const variable = resolveVariable(this.#sourceCode, node);
				return variable === null ? null : this.#variableType(variable);
			}
			if (node.type === "CallExpression") {
				const member = calleeMember(node);
				if (member === null) return null;
				const receiver = unwrapExpression(member.object).type === "ThisExpression" ? null : this.expressionType(member.object);
				if (receiver === null) return null;
				if (member.name === "get") return this.#mapValueType(receiver);
				if (member.name === "at" || member.name === "find" || member.name === "findLast") return this.#elementType(receiver);
				if (member.name === "filter" || member.name === "slice" || member.name === "toSorted" || member.name === "toReversed") {
					return receiver;
				}
				return this.#methodReturnType(receiver, member.name);
			}
			if (node.type === "MemberExpression" && node.computed && node.object.type !== "Super") {
				const receiver = this.expressionType(node.object);
				if (receiver !== null && staticPropertyName(node) === null) return this.#elementType(receiver);
			}
			if (node.type === "MemberExpression" && node.object.type !== "Super") {
				const property = staticPropertyName(node);
				if (property === null) return null;
				if (unwrapExpression(node.object).type === "ThisExpression") return this.#classPropertyType(node, property);
				const objectType = this.expressionType(node.object);
				return objectType === null ? null : this.#propertyType(objectType, property);
			}
			return null;
		});
	}

	returnKind(fn: FunctionNode): ValueKind {
		const annotated = fn.returnType?.typeAnnotation;
		if (annotated !== undefined) return this.typeKind(annotated);
		return combine(returnedExpressions(fn).map((expression) => this.kind(expression)));
	}

	kind(expression: ESTree.Expression): ValueKind {
		return this.#guard("kind", expression, "unknown", () => this.#kind(unwrapExpression(expression)));
	}

	#kind(node: ESTree.Expression): ValueKind {
		switch (node.type) {
			case "Literal":
				if (typeof node.value === "string") return "string";
				if (typeof node.value === "number" || typeof node.value === "bigint") return "number";
				if (typeof node.value === "boolean") return "boolean";
				if (node.value instanceof RegExp) return "record";
				return "unknown";
			case "TemplateLiteral":
				return "string";
			case "ObjectExpression":
			case "ArrayExpression":
			case "ArrowFunctionExpression":
			case "FunctionExpression":
			case "ClassExpression":
				return "record";
			case "NewExpression":
				if (node.callee.type === "Identifier") {
					if (node.callee.name === "Date") return "date";
					if (node.callee.name === "String") return "string";
					if (node.callee.name === "Number") return "number";
					if (RECORD_CONSTRUCTORS.has(node.callee.name)) return "record";
				}
				return "unknown";
			case "UnaryExpression":
				if (node.operator === "!") return "boolean";
				if (node.operator === "-" || node.operator === "+" || node.operator === "~") return "number";
				if (node.operator === "typeof") return "string";
				return "unknown";
			case "UpdateExpression":
				return "number";
			case "BinaryExpression": {
				if (BOOLEAN_OPERATORS.has(node.operator)) return "boolean";
				if (ARITHMETIC_OPERATORS.has(node.operator)) return "number";
				if (node.operator !== "+") return "unknown";
				const left = this.kind(node.left);
				const right = this.kind(node.right);
				if (left === "string" || right === "string") return "string";
				if (left === "number" || right === "number") return "number";
				return "unknown";
			}
			case "LogicalExpression": {
				const left = this.kind(node.left);
				const right = this.kind(node.right);
				if (node.operator === "??") return left === "unknown" ? right : combine([left, right]);
				return combine([left, right]);
			}
			case "ConditionalExpression":
				return combine([this.kind(node.consequent), this.kind(node.alternate)]);
			case "SequenceExpression": {
				const last = node.expressions.at(-1);
				return last === undefined ? "unknown" : this.kind(last);
			}
			case "AssignmentExpression":
				return this.kind(node.right);
			case "CallExpression":
				return this.#callKind(node);
			case "MemberExpression": {
				const property = staticPropertyName(node);
				if (property !== null && NUMERIC_PROPERTIES.has(property)) return "number";
				const object = unwrapExpression(node.object as ESTree.Expression);
				if (object.type === "Identifier" && (object.name === "Number" || object.name === "Math")) return "number";
				const type = this.expressionType(node);
				return type === null ? "unknown" : this.typeKind(type);
			}
			case "Identifier": {
				if (node.name === "Infinity" || node.name === "NaN") return "number";
				if (node.name === "undefined") return "unknown";
				const variable = resolveVariable(this.#sourceCode, node);
				if (variable === null) return "unknown";
				const type = this.#variableType(variable);
				if (type !== null) return this.typeKind(type);
				const value = this.#variableValue(variable);
				return value === null ? "unknown" : this.kind(value);
			}
			default:
				return "unknown";
		}
	}

	#callKind(node: ESTree.CallExpression): ValueKind {
		if (node.callee.type === "Identifier") {
			if (NUMERIC_GLOBAL_CALLS.has(node.callee.name)) return "number";
			if (node.callee.name === "String") return "string";
			if (node.callee.name === "Boolean") return "boolean";
			const variable = resolveVariable(this.#sourceCode, node.callee);
			if (variable === null || variable.defs.length !== 1) return "unknown";
			const [definition] = variable.defs;
			if (definition?.type === "FunctionName" && definition.node.type === "FunctionDeclaration") {
				return this.returnKind(definition.node);
			}
			const type = this.#variableType(variable);
			if (type !== null) {
				const returned = this.#functionReturnType(type);
				return returned === null ? "unknown" : this.typeKind(returned);
			}
			const value = this.#variableValue(variable);
			return value === null ? "unknown" : this.#functionValueKind(value);
		}
		if (isGlobalStaticCall(node, NUMERIC_STATIC_METHODS)) return "number";
		if (isGlobalCall(node, "JSON", "stringify")) return "string";
		const member = calleeMember(node);
		if (member === null) return "unknown";
		if (NUMERIC_METHODS.has(member.name)) return "number";
		if (STRING_METHODS.has(member.name)) return "string";
		const objectType = unwrapExpression(member.object).type === "ThisExpression" ? null : this.expressionType(member.object);
		if (objectType === null) return "unknown";
		const returned = this.#methodReturnType(objectType, member.name);
		return returned === null ? "unknown" : this.typeKind(returned);
	}

	#mapperKind(mapper: ESTree.Expression | ESTree.SpreadElement | undefined): ValueKind {
		if (mapper === undefined || mapper.type === "SpreadElement") return "unknown";
		const node = unwrapExpression(mapper);
		if (node.type === "Identifier") {
			if (node.name === "String") return "string";
			if (node.name === "Number" || node.name === "BigInt") return "number";
			return "unknown";
		}
		if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") return this.returnKind(node);
		return "unknown";
	}

	elementKind(expression: ESTree.Expression): ValueKind {
		return this.#guard("elementKind", expression, "unknown", () => this.#elementKind(unwrapExpression(expression)));
	}

	#elementKind(node: ESTree.Expression): ValueKind {
		switch (node.type) {
			case "ArrayExpression":
				return combine(
					node.elements.map((element) => {
						if (element === null) return "unknown";
						if (element.type === "SpreadElement") return this.elementKind(element.argument);
						return this.kind(element);
					}),
				);
			case "NewExpression": {
				const [source] = node.arguments;
				if (node.callee.type !== "Identifier" || node.callee.name !== "Set") return "unknown";
				return source === undefined || source.type === "SpreadElement" ? "unknown" : this.elementKind(source);
			}
			case "CallExpression": {
				if (isGlobalCall(node, "Object", "keys") || isGlobalCall(node, "Object", "getOwnPropertyNames")) return "string";
				if (isGlobalCall(node, "Object", "entries")) return "record";
				const member = calleeMember(node);
				if (member === null) return "unknown";
				if (isGlobalCall(node, "Array", "from")) {
					const [source, mapper] = node.arguments;
					if (mapper !== undefined) return this.#mapperKind(mapper);
					return source === undefined || source.type === "SpreadElement" ? "unknown" : this.elementKind(source);
				}
				if (member.name === "split" || member.name === "match") return "string";
				if (member.name === "entries") return "record";
				if (member.name === "map") return this.#mapperKind(node.arguments[0]);
				if (ORDER_PRESERVING_METHODS.has(member.name)) return this.elementKind(member.object);
				return "unknown";
			}
			case "Identifier":
			case "MemberExpression": {
				const type = this.expressionType(node);
				if (type !== null) {
					const element = this.#elementType(type);
					return element === null ? "unknown" : this.typeKind(element);
				}
				if (node.type === "Identifier") {
					const variable = resolveVariable(this.#sourceCode, node);
					const value = variable === null ? null : this.#variableValue(variable);
					return value === null ? "unknown" : this.elementKind(value);
				}
				return "unknown";
			}
			default:
				return "unknown";
		}
	}
}

export function returnedExpressions(fn: FunctionNode): readonly ESTree.Expression[] {
	const body = fn.body;
	if (body === null || body === undefined) return [];
	if (body.type !== "BlockStatement") return [body];
	const found: ESTree.Expression[] = [];
	const visit = (node: ESTree.Node | null | undefined): void => {
		if (node === null || node === undefined) return;
		switch (node.type) {
			case "ReturnStatement":
				if (node.argument) found.push(node.argument);
				return;
			case "BlockStatement":
				for (const statement of node.body) visit(statement);
				return;
			case "IfStatement":
				visit(node.consequent);
				visit(node.alternate);
				return;
			case "ForStatement":
			case "ForInStatement":
			case "ForOfStatement":
			case "WhileStatement":
			case "DoWhileStatement":
			case "LabeledStatement":
				visit(node.body);
				return;
			case "SwitchStatement":
				for (const switchCase of node.cases) for (const statement of switchCase.consequent) visit(statement);
				return;
			case "TryStatement":
				visit(node.block);
				visit(node.handler?.body);
				visit(node.finalizer);
				return;
			default:
				return;
		}
	};
	visit(body);
	return found;
}
