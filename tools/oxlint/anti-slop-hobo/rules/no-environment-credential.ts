import type { ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { isCredentialName } from "../../../../scripts/checks/secret-storage.mts";
import type { Property } from "../shared/nodes.ts";

const ENVIRONMENT_LOCATOR = /^env:\/\/([A-Za-z_][A-Za-z0-9_]*)/u;
const STRING_QUOTES = new Set(["'", '"']);
const OWNER_STORE =
	"Read the credential as owner://<NAME> through the owner store session (apps/cli/src/owner-store-session.ts); live lanes live in @hobo/cli and skip until the owner's store session is established.";

type Node = ESTree.Node;

function parentOf(node: Node): Node | undefined {
	return "parent" in node ? (node.parent as Node | undefined) : undefined;
}

function stringText(node: Node): string | undefined {
	if (node.type === "TemplateLiteral")
		return node.quasis[0]?.value.cooked ?? undefined;
	if (node.type !== "Literal" || !STRING_QUOTES.has(node.raw?.[0] ?? ""))
		return undefined;
	return String(node.value);
}

function isEnvironmentObject(node: Node): boolean {
	if (node.type !== "MemberExpression" || node.computed) return false;
	if (node.property.type !== "Identifier" || node.property.name !== "env")
		return false;
	const owner = node.object;
	if (owner.type === "Identifier") return owner.name === "process";
	return owner.type === "MetaProperty";
}

function memberName(node: ESTree.MemberExpression): string | undefined {
	if (!node.computed && node.property.type === "Identifier")
		return node.property.name;
	return node.computed ? stringText(node.property) : undefined;
}

function isWriteTarget(node: Node): boolean {
	let current = node;
	let parent = parentOf(current);
	while (
		parent?.type === "ChainExpression" ||
		parent?.type === "TSNonNullExpression"
	) {
		current = parent;
		parent = parentOf(current);
	}
	if (parent?.type === "AssignmentExpression" && parent.left === current)
		return parent.operator === "=";
	return parent?.type === "UnaryExpression" && parent.operator === "delete";
}

function stubbedName(node: ESTree.CallExpression): string | undefined {
	const callee = node.callee;
	if (callee.type !== "MemberExpression" || callee.computed) return undefined;
	if (
		callee.property.type !== "Identifier" ||
		callee.property.name !== "stubEnv"
	)
		return undefined;
	const [first] = node.arguments;
	return first === undefined ? undefined : stringText(first);
}

function propertyKey(node: Property): string | undefined {
	if (node.key.type === "Identifier") return node.key.name;
	return stringText(node.key);
}

export const noEnvironmentCredentialRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Refuse credential-shaped environment reads and env:// credential locators in tests and live lanes; a value the same file plants with vi.stubEnv may be read back.",
		},
		messages: {
			read: "Reads the credential {{name}} from the environment. {{remedy}}",
			locator:
				"Names the credential locator env://{{name}}, which reads a credential from the environment. {{remedy}}",
		},
		schema: [],
	},
	create(context) {
		const stubbed = new Set<string>();
		const reads: { node: Node; name: string }[] = [];
		function visitText(node: Node) {
			const name = ENVIRONMENT_LOCATOR.exec(stringText(node) ?? "")?.[1];
			if (name === undefined || !isCredentialName(name)) return;
			context.report({
				node,
				messageId: "locator",
				data: { name, remedy: OWNER_STORE },
			});
		}
		return {
			CallExpression(node: ESTree.CallExpression) {
				const name = stubbedName(node);
				if (name !== undefined) stubbed.add(name);
			},
			MemberExpression(node: ESTree.MemberExpression) {
				if (!isEnvironmentObject(node.object)) return;
				const name = memberName(node);
				if (name === undefined || !isCredentialName(name)) return;
				if (isWriteTarget(node)) return;
				reads.push({ node, name });
			},
			VariableDeclarator(node: ESTree.VariableDeclarator) {
				if (node.id.type !== "ObjectPattern" || node.init === null) return;
				if (!isEnvironmentObject(node.init)) return;
				for (const property of node.id.properties) {
					if (property.type !== "Property") continue;
					const name = propertyKey(property);
					if (name !== undefined && isCredentialName(name))
						reads.push({ node: property, name });
				}
			},
			Literal: visitText,
			TemplateLiteral: visitText,
			"Program:exit"() {
				for (const { node, name } of reads)
					if (!stubbed.has(name))
						context.report({
							node,
							messageId: "read",
							data: { name, remedy: OWNER_STORE },
						});
			},
		};
	},
});
