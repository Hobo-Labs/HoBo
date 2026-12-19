import { defineRule } from "@oxlint/plugins";

import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";

const SECRET_NOUN = "(?:token|secret|password|passphrase|api-?key|credential)s?";
const SECRET_VALUE_OPTION = new RegExp(`^(?:[a-z0-9]+-)*${SECRET_NOUN}$`, "u");
const SECRET_FILE_OPTION = new RegExp(`^(?:[a-z0-9]+-)*${SECRET_NOUN}-file$`, "u");
const CHILD_PROCESS_CALLEES = new Set([
  "exec",
  "execFile",
  "execFileSync",
  "execSync",
  "execa",
  "execaCommand",
  "execaCommandSync",
  "execaSync",
  "fork",
  "spawn",
  "spawnSync",
]);
const OWNER_STORE_READERS = new Set(["read", "resolve", "resolveSecret", "readSecret"]);
const OWNER_STORE_RECEIVER = /owner|store|entries|resolver|vault|credential/iu;
const OWNER_LOCATOR = "owner://";

type SecretOptionKind = "value" | "file";

function kebab(name: string): string {
  return name
    .replace(/^-+/u, "")
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .replace(/_/gu, "-")
    .toLowerCase();
}

function secretOptionKind(rawName: string): SecretOptionKind | null {
  const name = kebab(rawName);
  if (name.startsWith("no-")) return null;
  if (SECRET_FILE_OPTION.test(name)) return "file";
  if (SECRET_VALUE_OPTION.test(name)) return "value";
  return null;
}

function stringValue(node: ESTree.Node | null | undefined): string | null {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis.map((quasi) => quasi.value.cooked ?? "").join("");
  }
  return null;
}

function propertyName(node: ESTree.Node): string | null {
  if (node.type === "Identifier") return node.name;
  return stringValue(node);
}

function calleeName(callee: ESTree.Node): string | null {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") {
    return callee.property.name;
  }
  return null;
}

function receiverName(callee: ESTree.Node): string | null {
  if (callee.type !== "MemberExpression") return null;
  const object = callee.object;
  if (object.type === "Identifier") return object.name;
  if (object.type === "MemberExpression" && !object.computed && object.property.type === "Identifier") {
    return object.property.name;
  }
  if (object.type === "ThisExpression") return "this";
  return null;
}

function unwrap(node: ESTree.Node): ESTree.Node {
  let current = node;
  while (
    current.type === "AwaitExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "TSAsExpression" ||
    current.type === "ChainExpression"
  ) {
    current = current.type === "AwaitExpression" ? current.argument : current.expression;
  }
  return current;
}

function startsWithOwnerLocator(node: ESTree.Node): boolean {
  if (node.type === "Literal") return typeof node.value === "string" && node.value.startsWith(OWNER_LOCATOR);
  if (node.type === "TemplateLiteral") return (node.quasis[0]?.value.cooked ?? "").startsWith(OWNER_LOCATOR);
  return false;
}

function readsOwnerStore(node: ESTree.Node): boolean {
  const expression = unwrap(node);
  if (expression.type !== "CallExpression") return false;
  if (expression.arguments.some((argument) => startsWithOwnerLocator(argument))) return true;
  const name = calleeName(expression.callee);
  const receiver = receiverName(expression.callee);
  return (
    name !== null &&
    OWNER_STORE_READERS.has(name) &&
    receiver !== null &&
    OWNER_STORE_RECEIVER.test(receiver)
  );
}

function resolveVariable(sourceCode: SourceCode, identifier: ESTree.Node & { name: string }): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function declaredInit(variable: Variable): ESTree.Node | null {
  for (const definition of variable.defs) {
    if (definition.node.type === "VariableDeclarator" && definition.node.init) return definition.node.init;
  }
  return null;
}

function carriesOwnerSecret(sourceCode: SourceCode, node: ESTree.Node, seen: Set<Variable>): boolean {
  if (readsOwnerStore(node)) return true;
  const expression = unwrap(node);
  if (expression.type === "Identifier") {
    const variable = resolveVariable(sourceCode, expression);
    if (variable === null || seen.has(variable)) return false;
    seen.add(variable);
    const init = declaredInit(variable);
    return init !== null && carriesOwnerSecret(sourceCode, init, seen);
  }
  if (expression.type === "TemplateLiteral") {
    return expression.expressions.some((part) => carriesOwnerSecret(sourceCode, part, seen));
  }
  if (expression.type === "BinaryExpression" && expression.operator === "+") {
    return (
      carriesOwnerSecret(sourceCode, expression.left, seen) ||
      carriesOwnerSecret(sourceCode, expression.right, seen)
    );
  }
  if (expression.type === "ArrayExpression") {
    return expression.elements.some(
      (element) =>
        element !== null &&
        carriesOwnerSecret(sourceCode, element.type === "SpreadElement" ? element.argument : element, seen),
    );
  }
  return false;
}

function isOptionLiteralFollowedByValue(elements: readonly (ESTree.Node | null)[], index: number): string | null {
  const flag = stringValue(elements[index]);
  if (flag === null || !flag.startsWith("-")) return null;
  const equals = flag.indexOf("=");
  const name = equals === -1 ? flag : flag.slice(0, equals);
  if (secretOptionKind(name) !== "value") return null;
  if (equals !== -1) return name;
  const next = elements[index + 1];
  if (next === undefined || next === null) return null;
  const literal = stringValue(next);
  return literal !== null && literal.startsWith("-") ? null : name;
}

const OPTION_TABLE_KEYS = new Set(["type", "short", "multiple", "default"]);

function isOptionDeclaration(node: ESTree.Node): node is ESTree.ObjectExpression {
  return (
    node.type === "ObjectExpression" &&
    node.properties.length > 0 &&
    node.properties.every((property) => {
      if (property.type !== "Property" || property.computed) return false;
      const key = propertyName(property.key);
      if (key === null || !OPTION_TABLE_KEYS.has(key)) return false;
      if (key !== "type") return true;
      const type = stringValue(property.value);
      return type === "string" || type === "boolean";
    })
  );
}

function isSecretOptionCall(node: ESTree.Node): boolean {
  return node.type === "CallExpression" && calleeName(node.callee) === "secretOption";
}

function isOptionTable(table: ESTree.ObjectExpression): boolean {
  const owner = table.parent;
  if (owner?.type === "Property" && propertyName(owner.key) === "properties") return false;
  return (
    table.properties.some((property) => property.type === "Property" && isOptionDeclaration(property.value)) &&
    table.properties.every(
      (property) =>
        property.type === "SpreadElement" ||
        isOptionDeclaration(property.value) ||
        isSecretOptionCall(property.value),
    )
  );
}

function declaresStringOption(node: ESTree.Node): boolean {
  const expression = unwrap(node);
  return (
    expression.type === "ObjectExpression" &&
    expression.properties.some(
      (property) =>
        property.type === "Property" && propertyName(property.key) === "type" && stringValue(property.value) === "string",
    )
  );
}

export const noSecretArgvRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow secret-valued command-line options and child-process arguments that carry a secret.",
    },
    messages: {
      secretOptionDeclaration:
        "Option `{{name}}` carries a secret. Declare it with the secret kind (`secret(\"{{name}}-file\")` in a cli-shell table, `secretOption()` for parseArgs) so it accepts only a file path or `-` for standard input.",
      secretFileDeclaration:
        "Option `{{name}}` names a secret file. Declare it with the secret kind (`secret(\"{{name}}\")` in a cli-shell table, `secretOption()` for parseArgs) and read it with `readSecretSource`.",
      secretOnArgv:
        "`{{name}}` passes a secret on a child's command line, where process listings expose it. Pass it through a file, standard input or the child's environment instead.",
      ownerSecretOnArgv:
        "This child-process call puts a value read from the owner store on the command line. Pass it through standard input, a file readable only by the child, or the child's environment.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const name = calleeName(node.callee);
        if (name === "value" && node.callee.type === "Identifier" && node.parent.type === "ArrayExpression") {
          const option = stringValue(node.arguments[0]);
          const kind = option === null ? null : secretOptionKind(option);
          if (option !== null && kind !== null) {
            context.report({
              node,
              messageId: kind === "file" ? "secretFileDeclaration" : "secretOptionDeclaration",
              data: { name: option },
            });
          }
        }
        if (name === null || !CHILD_PROCESS_CALLEES.has(name)) return;
        if (node.arguments.some((argument) => argument.type !== "SpreadElement" && carriesOwnerSecret(context.sourceCode, argument, new Set()))) {
          context.report({ node, messageId: "ownerSecretOnArgv" });
        }
      },
      ObjectExpression(node) {
        if (!isOptionTable(node)) return;
        for (const declaration of node.properties) {
          if (declaration.type !== "Property") continue;
          const option = propertyName(declaration.key);
          const kind = option === null ? null : secretOptionKind(option);
          if (option === null || kind === null || !declaresStringOption(declaration.value)) continue;
          context.report({
            node: declaration,
            messageId: kind === "file" ? "secretFileDeclaration" : "secretOptionDeclaration",
            data: { name: option },
          });
        }
      },
      ArrayExpression(node) {
        for (let index = 0; index < node.elements.length; index += 1) {
          const name = isOptionLiteralFollowedByValue(node.elements, index);
          if (name !== null) context.report({ node: node.elements[index] ?? node, messageId: "secretOnArgv", data: { name } });
        }
      },
    };
  },
});

