import {
	defineRule,
	type ESTree,
	type Scope,
	type Variable,
} from "@oxlint/plugins";

const LONGEST_SHORT_WAIT_MS = 100;
const TEST_FUNCTIONS = new Set(["it", "test"]);
const SETTLING_METHODS = new Set(["resolve", "reject"]);
const ASSERTION_FUNCTIONS = new Set(["expect", "assert"]);
const TIMER_MODULES = new Set(["node:timers/promises", "timers/promises"]);
const BUDGET_NAME =
	/^(?!visibility)(?:timeout|deadline|[A-Za-z]*(?:Timeout|Deadline))Ms$/u;

type TestFunction = ESTree.Function | ESTree.ArrowFunctionExpression;

function parentOf(node: ESTree.Node): ESTree.Node | undefined {
	return "parent" in node ? (node.parent ?? undefined) : undefined;
}

function isFunction(node: ESTree.Node | undefined): node is TestFunction {
	return (
		node?.type === "ArrowFunctionExpression" ||
		node?.type === "FunctionExpression" ||
		node?.type === "FunctionDeclaration"
	);
}

function isLoop(node: ESTree.Node): boolean {
	return (
		node.type === "ForStatement" ||
		node.type === "ForOfStatement" ||
		node.type === "ForInStatement" ||
		node.type === "WhileStatement" ||
		node.type === "DoWhileStatement"
	);
}

function rootName(node: ESTree.Node): string | undefined {
	let current = node;
	for (;;) {
		if (current.type === "MemberExpression") current = current.object;
		else if (current.type === "CallExpression") current = current.callee;
		else return current.type === "Identifier" ? current.name : undefined;
	}
}

function callbackOf(
	node: ESTree.Node | undefined,
	names: ReadonlySet<string>,
): boolean {
	const call = node && parentOf(node);
	return (
		isFunction(node) &&
		call?.type === "CallExpression" &&
		call.arguments.includes(node) &&
		names.has(rootName(call.callee) ?? "")
	);
}

function enclosingFunction(node: ESTree.Node): TestFunction | undefined {
	let current = parentOf(node);
	while (current && !isFunction(current)) current = parentOf(current);
	return current;
}

function enclosingTest(node: ESTree.Node): TestFunction | undefined {
	let current = enclosingFunction(node);
	while (current && !callbackOf(current, TEST_FUNCTIONS))
		current = enclosingFunction(current);
	return current;
}

function isRepeated(node: ESTree.Node): boolean {
	let current = parentOf(node);
	while (current && !isFunction(current)) {
		if (isLoop(current)) return true;
		current = parentOf(current);
	}
	return false;
}

function shortWait(node: ESTree.Node | undefined): number | undefined {
	return node?.type === "Literal" &&
		Number.isFinite(node.value) &&
		Number(node.value) > 0 &&
		Number(node.value) <= LONGEST_SHORT_WAIT_MS
		? Number(node.value)
		: undefined;
}

function resolve(
	{ name }: { readonly name: string },
	scope: Scope,
): Variable | undefined {
	for (let current: Scope | null = scope; current; current = current.upper) {
		const variable = current.set.get(name);
		if (variable !== undefined) return variable;
	}
	return undefined;
}

function timerDelay(node: ESTree.Node | undefined): ESTree.Node | undefined {
	if (
		node?.type !== "NewExpression" ||
		node.callee.type !== "Identifier" ||
		node.callee.name !== "Promise"
	)
		return undefined;
	const [executor] = node.arguments;
	if (!isFunction(executor)) return undefined;
	const [resolver] = executor.params;
	const body = executor.body;
	const statement =
		body?.type === "BlockStatement" && body.body.length === 1
			? body.body[0]
			: body;
	const call =
		statement?.type === "ExpressionStatement"
			? statement.expression
			: statement;
	if (
		call?.type !== "CallExpression" ||
		call.callee.type !== "Identifier" ||
		call.callee.name !== "setTimeout" ||
		resolver?.type !== "Identifier" ||
		call.arguments[0]?.type !== "Identifier" ||
		call.arguments[0].name !== resolver.name
	)
		return undefined;
	return call.arguments[1];
}

function returnedValue(fn: TestFunction): ESTree.Node | undefined {
	const body = fn.body;
	if (body?.type !== "BlockStatement") return body ?? undefined;
	const [only, ...rest] = body.body;
	if (only === undefined || rest.length > 0) return undefined;
	if (only.type === "ReturnStatement") return only.argument ?? undefined;
	return only.type === "ExpressionStatement" ? only.expression : undefined;
}

function functionOf(variable: Variable | undefined): TestFunction | undefined {
	const definition = variable?.defs[0]?.node;
	if (isFunction(definition)) return definition;
	return definition?.type === "VariableDeclarator" &&
		definition.init &&
		isFunction(definition.init)
		? definition.init
		: undefined;
}

function isTimerImport(variable: Variable | undefined): boolean {
	const definition = variable?.defs[0]?.node;
	const declaration = definition && parentOf(definition);
	return (
		definition?.type === "ImportSpecifier" &&
		declaration?.type === "ImportDeclaration" &&
		TIMER_MODULES.has(declaration.source.value)
	);
}

export const noRealTimeRaceInTestRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow a test that sleeps a few real milliseconds and then asserts, or that completes work late under a real deadline of a few milliseconds; a loaded runner can reach the assertion or the deadline first.",
		},
		messages: {
			settledBySleep:
				"A {{wait}} ms sleep does not mean the other step has happened. Await a signal from that step, poll with `vi.waitFor`, or advance a fake clock.",
			lateUnderRealBudget:
				"The real {{wait}} ms `{{name}}` can run out before the work this test completes late has started. Await a signal that it started, then advance a fake clock past the deadline.",
		},
	},
	createOnce(context) {
		let sleeps: Array<{
			readonly node: ESTree.Node;
			readonly wait: number;
			readonly test: TestFunction;
		}> = [];
		let budgets: Array<{
			readonly node: ESTree.Node;
			readonly name: string;
			readonly wait: number;
			readonly test: TestFunction;
		}> = [];
		let assertions: Array<{
			readonly start: number;
			readonly test: TestFunction;
		}> = [];
		let releases: TestFunction[] = [];
		let faked = new Set<TestFunction | "file">();
		const scopeOf = (node: ESTree.Node): Scope =>
			context.sourceCode.getScope(node);

		const sleepDelay = (
			value: ESTree.Node | undefined,
		): ESTree.Node | undefined => {
			const direct = timerDelay(value);
			if (direct) return direct;
			if (value?.type !== "CallExpression") return undefined;
			const { callee } = value;
			if (callee.type !== "Identifier") return undefined;
			const variable = resolve(callee, scopeOf(callee));
			if (isTimerImport(variable)) return value.arguments[0];
			const helper = functionOf(variable);
			if (!helper) return undefined;
			let body = returnedValue(helper);
			if (body?.type === "AwaitExpression") body = body.argument;
			const delay = timerDelay(body);
			if (delay?.type !== "Identifier") return delay;
			const index = helper.params.findIndex(
				(param) => param.type === "Identifier" && param.name === delay.name,
			);
			return index === -1 ? undefined : value.arguments[index];
		};

		const constantValue = (
			node: ESTree.Node | undefined,
		): ESTree.Node | undefined => {
			if (node?.type !== "Identifier") return node;
			const definition = resolve(node, scopeOf(node))?.defs[0]?.node;
			return definition?.type === "VariableDeclarator" &&
				definition.parent?.type === "VariableDeclaration" &&
				definition.parent.kind === "const"
				? (definition.init ?? undefined)
				: node;
		};

		const recordBudget = (
			node: ESTree.Node,
			name: string,
			value: ESTree.Node | undefined,
		): void => {
			const wait = shortWait(constantValue(value));
			const test = enclosingTest(node);
			if (wait !== undefined && test && BUDGET_NAME.test(name))
				budgets.push({ node, name, wait, test });
		};

		const settlesDeferred = (callee: ESTree.Node): boolean => {
			if (callee.type === "MemberExpression") {
				const { object, property } = callee;
				if (
					object.type !== "Identifier" ||
					property.type !== "Identifier" ||
					!SETTLING_METHODS.has(property.name)
				)
					return false;
				const declared = resolve(object, scopeOf(object))?.defs[0]?.node;
				return (
					declared?.type === "VariableDeclarator" &&
					declared.init?.type === "CallExpression" &&
					declared.init.callee.type === "MemberExpression" &&
					declared.init.callee.property.type === "Identifier" &&
					declared.init.callee.property.name === "withResolvers"
				);
			}
			if (callee.type !== "Identifier") return false;
			const variable = resolve(callee, scopeOf(callee));
			return (
				variable?.references.some((reference) => {
					const written = reference.writeExpr;
					if (written?.type !== "Identifier") return false;
					const source = resolve(written, scopeOf(written));
					const executor = source?.defs[0]?.node;
					const created = isFunction(executor) ? parentOf(executor) : undefined;
					return (
						created?.type === "NewExpression" &&
						created.callee.type === "Identifier" &&
						created.callee.name === "Promise"
					);
				}) ?? false
			);
		};

		return {
			before() {
				sleeps = [];
				budgets = [];
				assertions = [];
				releases = [];
				faked = new Set();
			},
			AwaitExpression(node) {
				const fn = enclosingFunction(node);
				if (!fn || !callbackOf(fn, TEST_FUNCTIONS) || isRepeated(node)) return;
				const wait = shortWait(constantValue(sleepDelay(node.argument)));
				if (wait !== undefined) sleeps.push({ node, wait, test: fn });
			},
			Property(node) {
				if (node.key.type === "Identifier" && !node.computed)
					recordBudget(node, node.key.name, node.value);
			},
			CallExpression(node) {
				const { callee } = node;
				const test = enclosingTest(node);
				if (
					callee.type === "MemberExpression" &&
					callee.property.type === "Identifier" &&
					(callee.property.name === "useFakeTimers" ||
						(callee.property.name === "enable" &&
							context.sourceCode.getText(callee).includes("mock.timers")))
				) {
					if (test) faked.add(test);
					else faked.add("file");
				}
				if (!test) return;
				if (ASSERTION_FUNCTIONS.has(rootName(callee) ?? ""))
					assertions.push({ start: node.range[0], test });
				if (enclosingFunction(node) === test && settlesDeferred(callee))
					releases.push(test);
				if (callee.type !== "Identifier") return;
				const helper = functionOf(resolve(callee, scopeOf(callee)));
				helper?.params.forEach((param, index) => {
					const target =
						param.type === "AssignmentPattern" ? param.left : param;
					const argument = node.arguments[index];
					if (target.type === "Identifier" && argument)
						recordBudget(argument, target.name, argument);
				});
			},
			"Program:exit"() {
				if (faked.has("file")) return;
				for (const { node, wait, test } of sleeps)
					if (
						!faked.has(test) &&
						assertions.some(
							(assertion) =>
								assertion.test === test && assertion.start > node.range[1],
						)
					)
						context.report({
							node,
							messageId: "settledBySleep",
							data: { wait: String(wait) },
						});
				for (const { node, name, wait, test } of budgets)
					if (!faked.has(test) && releases.includes(test))
						context.report({
							node,
							messageId: "lateUnderRealBudget",
							data: { wait: String(wait), name },
						});
			},
		};
	},
});
