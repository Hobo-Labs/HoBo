import { defineRule } from "@oxlint/plugins";
import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";

type Expression = ESTree.Expression;
type Node = ESTree.Node;

const WRITE_SINKS = new Set([
	"appendFile",
	"appendFileSync",
	"writeFile",
	"writeFileSync",
]);
const EVAL_SINKS = new Set([
	"compileFunction",
	"eval",
	"runInContext",
	"runInNewContext",
	"runInThisContext",
]);
const EVAL_CONSTRUCTORS = new Set(["Function", "Script"]);
const SAFE_TYPE = /\bSafe(?:Ident|Literal|Fragment)\b/u;
const SAFE_CALLEE = /^(?:quote[A-Z]\w*|escape(?:Html|Xml)|cedarEntityUid)$/u;
const SAFE_GLOBAL_CALLS = new Set([
	"Date.now",
	"JSON.stringify",
	"Number",
	"crypto.randomUUID",
	"randomUUID",
	"toJsonString",
]);
const FIXED_ALPHABET_ENCODINGS = new Set(["hex", "base64url"]);
const LAYOUT_ONLY = /^\s*$/u;

function calleeName(callee: Node): string | null {
	if (callee.type === "Identifier") return callee.name;
	if (
		callee.type === "MemberExpression" &&
		!callee.computed &&
		callee.property.type === "Identifier"
	)
		return callee.property.name;
	return null;
}

function qualifiedCalleeName(callee: Node): string | null {
	if (
		callee.type === "MemberExpression" &&
		!callee.computed &&
		callee.object.type === "Identifier" &&
		callee.property.type === "Identifier"
	)
		return `${callee.object.name}.${callee.property.name}`;
	return calleeName(callee);
}

function resolveVariable(
	sourceCode: SourceCode,
	identifier: Node & { readonly name: string },
): Variable | null {
	let scope: Scope | null = sourceCode.getScope(identifier);
	while (scope !== null) {
		const variable = scope.set.get(identifier.name);
		if (variable !== undefined) return variable;
		scope = scope.upper;
	}
	return null;
}

function annotationText(sourceCode: SourceCode, node: Node): string {
	if ("typeAnnotation" in node && node.typeAnnotation)
		return sourceCode.getText(node.typeAnnotation as Node);
	if ("returnType" in node && node.returnType)
		return sourceCode.getText(node.returnType as Node);
	return "";
}

function variableIsSafeTyped(sourceCode: SourceCode, variable: Variable): boolean {
	return variable.defs.some((definition) => {
		const name = definition.name as Node;
		if (SAFE_TYPE.test(annotationText(sourceCode, name))) return true;
		const declared = definition.node as Node;
		return SAFE_TYPE.test(annotationText(sourceCode, declared));
	});
}

function writtenValues(variable: Variable): Expression[] {
	const values: Expression[] = [];
	for (const definition of variable.defs) {
		const declarator = definition.node as Node;
		if (declarator.type === "VariableDeclarator" && declarator.init)
			values.push(declarator.init);
	}
	for (const reference of variable.references) {
		if (reference.writeExpr) values.push(reference.writeExpr as Expression);
		const parent = (reference.identifier as Node & { parent?: Node }).parent;
		const call = (parent as Node & { parent?: Node } | undefined)?.parent;
		if (
			parent?.type === "MemberExpression" &&
			call?.type === "CallExpression" &&
			call.callee === parent &&
			calleeName(parent) === "push"
		)
			for (const argument of call.arguments)
				if (argument.type !== "SpreadElement") values.push(argument);
	}
	return values;
}

function localFunctionReturns(sourceCode: SourceCode, callee: Node): Expression[] | null {
	if (callee.type !== "Identifier") return null;
	const variable = resolveVariable(sourceCode, callee);
	const declaration = variable?.defs[0]?.node as Node | undefined;
	if (declaration?.type !== "FunctionDeclaration" || !declaration.body) return null;
	if (SAFE_TYPE.test(annotationText(sourceCode, declaration))) return [];
	const returns: Expression[] = [];
	const visit = (node: Node): void => {
		if (node.type === "ReturnStatement") {
			if (node.argument) returns.push(node.argument);
			return;
		}
		if (
			node.type === "FunctionDeclaration" ||
			node.type === "FunctionExpression" ||
			node.type === "ArrowFunctionExpression"
		)
			return;
		for (const [key, child] of Object.entries(node)) {
			if (key === "parent") continue;
			if (Array.isArray(child)) {
				for (const item of child)
					if (item && typeof item.type === "string") visit(item);
			} else if (child && typeof child === "object" && typeof child.type === "string")
				visit(child);
		}
	};
	visit(declaration.body);
	return returns;
}

export function createSourceInterpolationChecker(sourceCode: SourceCode) {
	const visiting = new Set<Node>();

	function guarded(node: Node, whenRevisited: boolean, check: () => boolean): boolean {
		if (visiting.has(node)) return whenRevisited;
		visiting.add(node);
		try {
			return check();
		} finally {
			visiting.delete(node);
		}
	}

	function isSafeHole(expression: Node): boolean {
		return guarded(expression, true, () => {
			switch (expression.type) {
				case "Literal":
				case "UnaryExpression":
				case "UpdateExpression":
					return true;
				case "TemplateLiteral":
					return expression.expressions.every(isSafeHole);
				case "ConditionalExpression":
					return isSafeHole(expression.consequent) && isSafeHole(expression.alternate);
				case "LogicalExpression":
					return isSafeHole(expression.left) && isSafeHole(expression.right);
				case "BinaryExpression":
					return expression.operator !== "+" ||
						(isSafeHole(expression.left as Node) && isSafeHole(expression.right));
				case "MemberExpression":
					return !expression.computed &&
						expression.property.type === "Identifier" &&
						NUMERIC_MEMBERS.has(expression.property.name);
				case "TSAsExpression":
				case "TSSatisfiesExpression":
					return SAFE_TYPE.test(sourceCode.getText(expression.typeAnnotation as Node)) ||
						isSafeHole(expression.expression);
				case "TSNonNullExpression":
				case "ParenthesizedExpression":
					return isSafeHole(expression.expression);
				case "ArrayExpression":
					return expression.elements.every(
						(element) => element === null || (element.type !== "SpreadElement" && isSafeHole(element)),
					);
				case "CallExpression":
					return isSafeCall(expression);
				case "Identifier": {
					const variable = resolveVariable(sourceCode, expression);
					if (variable === null) return false;
					if (variableIsSafeTyped(sourceCode, variable)) return true;
					if (variable.defs.some((definition) => definition.type !== "Variable"))
						return false;
					const values = writtenValues(variable);
					return values.length > 0 && values.every(isSafeHole);
				}
				default:
					return false;
			}
		});
	}

	function isLocalFunction(expression: Node): boolean {
		if (expression.type !== "Identifier") return false;
		const declaration = resolveVariable(sourceCode, expression)?.defs[0]?.node as Node | undefined;
		return declaration?.type === "FunctionDeclaration";
	}

	function isSafeCall(expression: ESTree.CallExpression): boolean {
		const name = calleeName(expression.callee);
		const qualified = qualifiedCalleeName(expression.callee);
		if (name !== null && SAFE_CALLEE.test(name)) return true;
		if (qualified !== null && SAFE_GLOBAL_CALLS.has(qualified)) return true;
		if (expression.callee.type !== "MemberExpression")
			return (localFunctionReturns(sourceCode, expression.callee) ?? [false as never]).every(
				(value) => value !== (false as never) && isSafeHole(value),
			);
		if (
			name === "toString" &&
			expression.arguments.length === 1 &&
			expression.arguments[0]?.type === "Literal" &&
			FIXED_ALPHABET_ENCODINGS.has(String(expression.arguments[0].value))
		)
			return true;
		if (name === "toString" && expression.arguments.length === 0)
			return isLocalFunction(expression.callee.object);
		if (name === "join")
			return isSafeHole(expression.callee.object) &&
				expression.arguments.every((argument) => argument.type === "Literal");
		if (name === "map") {
			const mapper = expression.arguments[0];
			if (mapper?.type === "Identifier") return SAFE_CALLEE.test(mapper.name);
			return mapper?.type === "ArrowFunctionExpression" &&
				mapper.body.type !== "BlockStatement" &&
				isSafeHole(mapper.body);
		}
		return false;
	}

	function carriesUnsafeTemplate(expression: Node): boolean {
		return guarded(expression, false, () => {
			switch (expression.type) {
				case "TemplateLiteral":
					return expression.quasis.every((quasi) => LAYOUT_ONLY.test(quasi.value.cooked ?? quasi.value.raw))
						? expression.expressions.some(carriesUnsafeTemplate)
						: !expression.expressions.every(isSafeHole);
				case "BinaryExpression":
					return expression.operator === "+" &&
						(isStringPiece(expression.left as Node) || isStringPiece(expression.right)) &&
						!(isSafeHole(expression.left as Node) && isSafeHole(expression.right));
				case "ConditionalExpression":
					return carriesUnsafeTemplate(expression.consequent) ||
						carriesUnsafeTemplate(expression.alternate);
				case "LogicalExpression":
					return carriesUnsafeTemplate(expression.left) || carriesUnsafeTemplate(expression.right);
				case "AssignmentExpression":
					return carriesUnsafeTemplate(expression.right);
				case "TSAsExpression":
				case "TSSatisfiesExpression":
					return !SAFE_TYPE.test(sourceCode.getText(expression.typeAnnotation as Node)) &&
						carriesUnsafeTemplate(expression.expression);
				case "TSNonNullExpression":
				case "ParenthesizedExpression":
					return carriesUnsafeTemplate(expression.expression);
				case "AwaitExpression":
					return carriesUnsafeTemplate(expression.argument);
				case "ArrayExpression":
					return expression.elements.some(
						(element) => element !== null && carriesUnsafeTemplate(element.type === "SpreadElement" ? element.argument : element),
					);
				case "CallExpression": {
					if (isSafeCall(expression)) return false;
					const name = calleeName(expression.callee);
					if (expression.callee.type === "MemberExpression" && (name === "join" || name === "concat" || name === "trim" || name === "trimEnd" || name === "replaceAll" || name === "replace"))
						return carriesUnsafeTemplate(expression.callee.object) ||
							expression.arguments.some((argument) => argument.type !== "SpreadElement" && carriesUnsafeTemplate(argument));
					if (expression.callee.type === "MemberExpression" && name === "map") {
						const mapper = expression.arguments[0];
						return mapper?.type === "ArrowFunctionExpression" && mapper.body.type !== "BlockStatement" && carriesUnsafeTemplate(mapper.body);
					}
					const returns = localFunctionReturns(sourceCode, expression.callee);
					return returns !== null && returns.some(carriesUnsafeTemplate);
				}
				case "Identifier": {
					const variable = resolveVariable(sourceCode, expression);
					if (variable === null || variableIsSafeTyped(sourceCode, variable)) return false;
					return writtenValues(variable).some(carriesUnsafeTemplate);
				}
				default:
					return false;
			}
		});
	}

	return carriesUnsafeTemplate;
}

function isStringPiece(expression: Node): boolean {
	return expression.type === "TemplateLiteral" ||
		(expression.type === "Literal" && typeof expression.value === "string") ||
		(expression.type === "BinaryExpression" && expression.operator === "+" &&
			(isStringPiece(expression.left as Node) || isStringPiece(expression.right)));
}

const NUMERIC_MEMBERS = new Set(["length", "size"]);

function sinkArguments(node: ESTree.CallExpression | ESTree.NewExpression): readonly Node[] {
	const name = calleeName(node.callee);
	if (name === null) return [];
	if (node.type === "NewExpression")
		return EVAL_CONSTRUCTORS.has(name) ? node.arguments : [];
	if (WRITE_SINKS.has(name)) return node.arguments.slice(1, 2);
	if (EVAL_SINKS.has(name)) return node.arguments.slice(0, 1);
	return [];
}


export const noUnsafeSourceInterpolationRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow template literals that reach writeFile or eval sinks unless each interpolated value is a SafeIdent or SafeLiteral.",
		},
		messages: {
			unsafeInterpolation:
				"Interpolated text reaches `{{sink}}`. Wrap each value with a quote function from `@hobo/core/source-literals` (quoteTypeScriptIdent, quoteTypeScriptString, quoteCedarString, quoteShellString, quoteYamlString) or type it SafeIdent/SafeLiteral.",
		},
	},
	createOnce(context) {
		let carriesUnsafeTemplate: (expression: Node) => boolean = () => false;
		return {
			Program() {
				carriesUnsafeTemplate = createSourceInterpolationChecker(context.sourceCode);
			},
			CallExpression(node) {
				for (const argument of sinkArguments(node))
					if (argument.type !== "SpreadElement" && carriesUnsafeTemplate(argument))
						context.report({
							node: argument,
							messageId: "unsafeInterpolation",
							data: { sink: calleeName(node.callee) ?? "sink" },
						});
			},
			NewExpression(node) {
				for (const argument of sinkArguments(node))
					if (argument.type !== "SpreadElement" && carriesUnsafeTemplate(argument))
						context.report({
							node: argument,
							messageId: "unsafeInterpolation",
							data: { sink: `new ${calleeName(node.callee) ?? "Function"}` },
						});
			},
		};
	},
});
