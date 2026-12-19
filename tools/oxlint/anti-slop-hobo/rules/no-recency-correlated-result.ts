import { defineRule, type ESTree } from "@oxlint/plugins";

const LISTING_SEGMENT =
	/\/(?:runs|jobs|deployments|builds|versions|executions|operations|pipelines|workflow_runs)(?:$|\?)/u;
const SINGLE_ITEM_PAGE = /[?&](?:per_page|limit|first|page_size)=1(?![0-9])/u;
const PAGE_SIZE_KEYS = new Set(["per_page", "limit", "first", "page_size"]);
const LISTING_NAME =
	/(?:^|_)(?:runs|jobs|deployments|builds|versions|executions|operations|pipelines|workflowRuns|workflow_runs)$|(?:Runs|Jobs|Deployments|Builds|Versions|Executions|Operations|Pipelines)$/u;
const NEWEST_LOOKUP =
	/^(?:latest|newest|mostRecent|last)(?:Dispatched)?(?:Run|Job|Deployment|Build|Version|Execution|Operation|Pipeline)/u;
const DISPATCH_CALL =
	/^(?:dispatch|trigger|rerun|redeploy|deploy|launch|submit|enqueue)(?:$|[A-Z])/u;
const DISPATCH_PATH = /\/(?:dispatches|rerun|rerun-failed-jobs)(?:$|[/?])/u;
const STRING_QUOTES = new Set(["'", '"']);

function stringLiteralText(node: ESTree.Node): string | undefined {
	if (node.type === "TemplateLiteral")
		return node.quasis.map((quasi) => quasi.value.cooked ?? "").join("${}");
	if (node.type !== "Literal" || !STRING_QUOTES.has(node.raw?.[0] ?? ""))
		return undefined;
	return String(node.value);
}

function propertyName(node: ESTree.Node): string | undefined {
	if (node.type === "Identifier") return node.name;
	if (
		node.type === "MemberExpression" &&
		!node.computed &&
		node.property.type === "Identifier"
	)
		return node.property.name;
	return undefined;
}

function calleeName(call: ESTree.CallExpression): string | undefined {
	return propertyName(call.callee);
}

function isOne(node: ESTree.Node): boolean {
	return node.type === "Literal" && (node.value === 1 || node.value === "1");
}

function isSingleItemPageSize(property: ESTree.Node): boolean {
	if (property.type !== "Property" || property.computed) return false;
	const key =
		property.key.type === "Literal"
			? String(property.key.value)
			: propertyName(property.key);
	return key !== undefined && PAGE_SIZE_KEYS.has(key) && isOne(property.value);
}

function isEndIndex(node: ESTree.Node): boolean {
	if (node.type === "Literal") return node.value === 0;
	return (
		node.type === "UnaryExpression" &&
		node.operator === "-" &&
		isOne(node.argument)
	);
}

function checksExactlyOne(test: ESTree.Node, listing: string): boolean {
	if (test.type === "LogicalExpression" && test.operator === "&&")
		return (
			checksExactlyOne(test.left, listing) ||
			checksExactlyOne(test.right, listing)
		);
	return (
		test.type === "BinaryExpression" &&
		test.operator === "===" &&
		test.left.type === "MemberExpression" &&
		propertyName(test.left) === "length" &&
		propertyName(test.left.object) === listing &&
		isOne(test.right)
	);
}

function guardedAsOnlyItem(node: ESTree.Node, listing: string): boolean {
	const parent = "parent" in node ? node.parent : undefined;
	return (
		parent?.type === "ConditionalExpression" &&
		parent.consequent === node &&
		checksExactlyOne(parent.test, listing)
	);
}

function isListing(name: string | undefined): name is string {
	return name !== undefined && LISTING_NAME.test(name);
}

function isNewestItemOfListing(node: ESTree.MemberExpression): boolean {
	if (!node.computed || node.property.type !== "Literal") return false;
	if (node.property.value !== 0) return false;
	const name = propertyName(node.object);
	return isListing(name) && !guardedAsOnlyItem(node, name);
}

function isNewestLookupCall(node: ESTree.CallExpression): boolean {
	const callee = node.callee;
	if (
		callee.type === "MemberExpression" &&
		propertyName(callee) === "at" &&
		node.arguments.length === 1
	) {
		const [index] = node.arguments;
		return (
			index !== undefined &&
			isEndIndex(index) &&
			isListing(propertyName(callee.object))
		);
	}
	const name = calleeName(node);
	return name !== undefined && NEWEST_LOOKUP.test(name);
}

function isSingleItemListingUrl(text: string): boolean {
	const [path = ""] = text.split("?", 1);
	return SINGLE_ITEM_PAGE.test(text) && LISTING_SEGMENT.test(`${path}?`);
}

export const noRecencyCorrelatedResultRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow finding a dispatched operation's result by recency or list position; look it up by the id the dispatch returned or the caller minted.",
		},
		messages: {
			recencyCorrelatedResult:
				"This newest-item lookup follows a dispatch, so an earlier operation can be reported as this one's result. Look the result up by the id the dispatch returned (GitHub's workflow_run_id, a deployment id) or by a correlation id the caller minted and the operation carries.",
		},
	},
	createOnce(context) {
		const dispatchedIn = new WeakSet<ESTree.Node>();

		function topLevelStatement(node: ESTree.Node): ESTree.Node | undefined {
			const [, statement] = context.sourceCode.getAncestors(node);
			return statement ?? node;
		}

		function markDispatch(node: ESTree.Node): void {
			const statement = topLevelStatement(node);
			if (statement !== undefined) dispatchedIn.add(statement);
		}

		function reportAfterDispatch(node: ESTree.Node): void {
			const statement = topLevelStatement(node);
			if (statement !== undefined && dispatchedIn.has(statement))
				context.report({ node, messageId: "recencyCorrelatedResult" });
		}

		function visitText(node: ESTree.Node): void {
			const text = stringLiteralText(node);
			if (text === undefined) return;
			if (isSingleItemListingUrl(text)) reportAfterDispatch(node);
			if (DISPATCH_PATH.test(text)) markDispatch(node);
		}

		return {
			Literal: visitText,
			TemplateLiteral: visitText,
			ObjectExpression(node) {
				if (node.properties.some(isSingleItemPageSize))
					reportAfterDispatch(node);
			},
			MemberExpression(node) {
				if (isNewestItemOfListing(node)) reportAfterDispatch(node);
			},
			CallExpression(node) {
				if (isNewestLookupCall(node)) reportAfterDispatch(node);
				const name = calleeName(node);
				if (name !== undefined && DISPATCH_CALL.test(name)) markDispatch(node);
			},
		};
	},
});
