import {
	defineRule,
	type ESTree,
	type Reference,
	type Scope,
} from "@oxlint/plugins";

const COLLECTIONS = new Set(["Map", "Set"]);
const GROWING_METHODS = new Set(["set", "add"]);
const LOOKUP_METHODS = new Set(["get", "has"]);
const BOUNDING_MEMBERS = new Set(["delete", "clear", "size"]);

interface CacheUse {
	readonly member: string | undefined;
	readonly called: boolean;
	readonly reassigned: boolean;
	readonly functionScope: Scope | undefined;
}

function memberName(member: ESTree.MemberExpression): string | undefined {
	return !member.computed && member.property.type === "Identifier"
		? member.property.name
		: undefined;
}

function describeUse(reference: Reference): CacheUse {
	const variableScope = reference.from.variableScope;
	const functionScope =
		variableScope.type === "function" ? variableScope : undefined;
	const reassigned = !reference.init && reference.isWrite();
	const identifier = reference.identifier;
	const parent = "parent" in identifier ? identifier.parent : undefined;
	if (parent?.type !== "MemberExpression" || parent.object !== identifier)
		return { member: undefined, called: false, reassigned, functionScope };
	const call = parent.parent;
	return {
		member: memberName(parent),
		called: call?.type === "CallExpression" && call.callee === parent,
		reassigned,
		functionScope,
	};
}

function isBounded(uses: readonly CacheUse[]): boolean {
	return uses.some(
		(use) =>
			use.reassigned ||
			(use.member !== undefined && BOUNDING_MEMBERS.has(use.member)),
	);
}

function growsAsCache(uses: readonly CacheUse[]): boolean {
	const lookupScopes = new Set(
		uses
			.filter(
				(use) =>
					use.called &&
					use.member !== undefined &&
					LOOKUP_METHODS.has(use.member),
			)
			.map((use) => use.functionScope),
	);
	return uses.some(
		(use) =>
			use.called &&
			use.member !== undefined &&
			GROWING_METHODS.has(use.member) &&
			use.functionScope !== undefined &&
			lookupScopes.has(use.functionScope),
	);
}

function isCollectionConstruction(
	init: ESTree.Expression | null | undefined,
): boolean {
	return (
		init?.type === "NewExpression" &&
		init.callee.type === "Identifier" &&
		COLLECTIONS.has(init.callee.name)
	);
}

function isModuleLevel(declarator: ESTree.VariableDeclarator): boolean {
	const container = declarator.parent?.parent;
	return (
		container?.type === "Program" ||
		(container?.type === "ExportNamedDeclaration" &&
			container.parent?.type === "Program")
	);
}

export const noUnboundedModuleCacheRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow module-level Map or Set caches that a function looks up and then grows without ever deleting, clearing, or bounding by size.",
		},
		messages: {
			unboundedModuleCache:
				"Module-level cache `{{name}}` is looked up and grown at run time but never evicted. Delete expired entries, cap it by `.size`, or keep it in an owner with a bounded lifetime.",
		},
	},
	createOnce(context) {
		return {
			VariableDeclarator(node) {
				if (!isCollectionConstruction(node.init) || !isModuleLevel(node))
					return;
				for (const variable of context.sourceCode.getDeclaredVariables(node)) {
					const uses = variable.references.map(describeUse);
					if (growsAsCache(uses) && !isBounded(uses))
						context.report({
							node,
							messageId: "unboundedModuleCache",
							data: { name: variable.name },
						});
				}
			},
		};
	},
});
