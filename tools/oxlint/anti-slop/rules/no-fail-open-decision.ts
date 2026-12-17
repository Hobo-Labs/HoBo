import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

type DecisionFunction =
  | ESTree.ArrowFunctionExpression
  | ESTree.Function;

const DECISION_MODULE = "@hobo/core/decision";
const DECISION_TYPE = "Decision";
const ASYNC_WRAPPERS = new Set(["Promise", "PromiseLike"]);

function namesDecisionType(type: ESTree.TSType, decisionNames: ReadonlySet<string>): boolean {
  if (type.type === "TSParenthesizedType") return namesDecisionType(type.typeAnnotation, decisionNames);
  if (type.type === "TSUnionType") {
    return type.types.some((member) => namesDecisionType(member, decisionNames));
  }
  if (type.type !== "TSTypeReference") return false;
  const name = type.typeName;
  if (name.type === "TSQualifiedName") {
    return (
      name.left.type === "Identifier" &&
      decisionNames.has(`${name.left.name}.`) &&
      name.right.name === DECISION_TYPE
    );
  }
  if (name.type !== "Identifier") return false;
  if (ASYNC_WRAPPERS.has(name.name)) {
    const value = type.typeArguments?.params[0];
    return value !== undefined && namesDecisionType(value, decisionNames);
  }
  return decisionNames.has(name.name);
}

function decisionImportNames(program: ESTree.Program): Set<string> {
  const names = new Set<string>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.source.value !== DECISION_MODULE) continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportNamespaceSpecifier") {
        names.add(`${specifier.local.name}.`);
      } else if (
        specifier.type === "ImportSpecifier" &&
        specifier.imported.type === "Identifier" &&
        specifier.imported.name === DECISION_TYPE
      ) {
        names.add(specifier.local.name);
      }
    }
  }
  return names;
}

function isFinalStatement(node: ESTree.ReturnStatement, owner: DecisionFunction): boolean {
  const body = owner.body;
  if (body === null || body === undefined || body.type !== "BlockStatement") return false;
  return body.body.at(-1) === node;
}

export const noFailOpenDecisionRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow `.some(` and early `return true` inside functions that return a `Decision` from @hobo/core/decision.",
    },
    messages: {
      some:
        "`.some(` lets one entry decide for all of them. Combine every obligation with `conjunction` from `@hobo/core/decision`, or use `.every(` when every entry must hold.",
      earlyReturnTrue:
        "An early `return true` passes before every obligation is checked. Evaluate each one and combine them with `conjunction` from `@hobo/core/decision`.",
    },
  },
  createOnce(context) {
    const owners: DecisionFunction[] = [];
    let decisionNames: ReadonlySet<string> = new Set();
    const returnsDecision = (node: DecisionFunction) => {
      const annotation = node.returnType;
      return (
        annotation !== null &&
        annotation !== undefined &&
        namesDecisionType(annotation.typeAnnotation, decisionNames)
      );
    };
    const insideDecision: boolean[] = [];
    const inDecision = () => insideDecision.at(-1) === true;

    const enter = (node: DecisionFunction) => {
      owners.push(node);
      insideDecision.push(inDecision() || returnsDecision(node));
    };
    const exit = () => {
      owners.pop();
      insideDecision.pop();
    };

    return {
      Program(node) {
        decisionNames = decisionImportNames(node);
        owners.length = 0;
        insideDecision.length = 0;
      },
      ArrowFunctionExpression: enter,
      "ArrowFunctionExpression:exit": exit,
      FunctionDeclaration: enter,
      "FunctionDeclaration:exit": exit,
      FunctionExpression: enter,
      "FunctionExpression:exit": exit,
      CallExpression(node) {
        if (!inDecision()) return;
        const callee = node.callee;
        if (
          callee.type === "MemberExpression" &&
          !callee.computed &&
          callee.property.type === "Identifier" &&
          callee.property.name === "some"
        ) {
          context.report({ node: callee.property, messageId: "some" });
        }
      },
      ReturnStatement(node) {
        if (!inDecision()) return;
        const argument = node.argument;
        if (argument === null || argument === undefined) return;
        if (argument.type !== "Literal" || argument.value !== true) return;
        const owner = owners.at(-1);
        if (owner === undefined || isFinalStatement(node, owner)) return;
        context.report({ node, messageId: "earlyReturnTrue" });
      },
    };
  },
});
