import type { ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import type { Literal, Property } from "../shared/nodes.ts";

const HANDSHAKE_NAME = "HOBO_MCP_HANDSHAKE";
const STRING_QUOTES = new Set(["'", '"']);
const REMEDY =
	'Import HOBO_MCP_HANDSHAKE from "@hobo/mcp/handshake" and read process.env[HOBO_MCP_HANDSHAKE].';

function propertyKeyName(node: ESTree.Node): string | undefined {
	if (node.type === "Identifier") return node.name;
	return undefined;
}

export const noRawMcpHandshakeNameRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Refuse the OpenSesame handshake variable name spelled out in source; @hobo/mcp/handshake exports it so the server and its launcher read the same name.",
		},
		messages: {
			raw: "Spells out {{name}}. {{remedy}}",
		},
		schema: [],
	},
	create(context) {
		const report = (node: ESTree.Node) =>
			context.report({
				node,
				messageId: "raw",
				data: { name: HANDSHAKE_NAME, remedy: REMEDY },
			});
		return {
			Literal(node: Literal) {
				if (
					STRING_QUOTES.has(node.raw?.[0] ?? "") &&
					String(node.value).includes(HANDSHAKE_NAME)
				)
					report(node);
			},
			TemplateElement(node: ESTree.TemplateElement) {
				if ((node.value.cooked ?? node.value.raw).includes(HANDSHAKE_NAME))
					report(node);
			},
			MemberExpression(node: ESTree.MemberExpression) {
				if (!node.computed && propertyKeyName(node.property) === HANDSHAKE_NAME)
					report(node.property);
			},
			Property(node: Property) {
				if (!node.computed && propertyKeyName(node.key) === HANDSHAKE_NAME)
					report(node.key);
			},
		};
	},
});
