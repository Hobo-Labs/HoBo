import { defineRule, type ESTree } from "@oxlint/plugins";

const RECEIPT_FILE = "local-deployment.json";
const DIRECT_READERS = new Set([
	"readLocalDeployment",
	"deploymentViewProjection",
	"topologyViewProjection",
]);

function nameOf(node: ESTree.Node): string | undefined {
	if (node.type === "Identifier") return node.name;
	if (node.type === "Literal") return String(node.value);
	return undefined;
}

function isTypeOnly(
	specifier: ESTree.ImportSpecifier,
	declaration: ESTree.Node | undefined,
): boolean {
	return (
		specifier.importKind === "type" ||
		(declaration?.type === "ImportDeclaration" &&
			declaration.importKind === "type")
	);
}

export const noDirectDeploymentRecordReadRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow reading the local deployment receipt or folding the Yard deployment log outside the DeploymentRecords adapter.",
		},
		messages: {
			directRead:
				"`{{name}}` reads one deployment writer directly, so this view misses deployments the other writers record. Take `DeploymentRecords` from `apps/cli/src/deployment-records.ts` and switch on `record.mode`; only `deployment-records-adapter.ts` and the writers read the stores.",
		},
	},
	createOnce(context) {
		function report(node: ESTree.Node, name: string) {
			context.report({ node, messageId: "directRead", data: { name } });
		}
		return {
			ImportSpecifier(node) {
				const name = nameOf(node.imported);
				if (name === undefined || !DIRECT_READERS.has(name)) return;
				const ancestors = context.sourceCode.getAncestors(node);
				if (isTypeOnly(node, ancestors.at(-1))) return;
				report(node, name);
			},
			Property(node) {
				const parent = context.sourceCode.getAncestors(node).at(-1);
				if (parent?.type !== "ObjectPattern") return;
				const name = nameOf(node.key);
				if (name !== undefined && DIRECT_READERS.has(name)) report(node, name);
			},
			MemberExpression(node) {
				if (node.computed || node.property.type !== "Identifier") return;
				if (DIRECT_READERS.has(node.property.name))
					report(node, node.property.name);
			},
			Literal(node) {
				if (node.raw?.includes(RECEIPT_FILE)) report(node, RECEIPT_FILE);
			},
			TemplateElement(node) {
				if (node.value.cooked?.includes(RECEIPT_FILE))
					report(node, RECEIPT_FILE);
			},
		};
	},
});
