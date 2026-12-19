import { defineRule } from "@oxlint/plugins";
import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";

const SECRET_WORDS = new Set([
  "token",
  "secret",
  "signature",
  "mac",
  "hmac",
  "bearer",
  "apikey",
  "password",
  "nonce",
  "credential",
]);

const DESCRIPTIVE_HEAD_WORDS = new Set([
  "alg",
  "algorithm",
  "arn",
  "count",
  "dir",
  "directory",
  "digest",
  "env",
  "expiry",
  "field",
  "file",
  "format",
  "hash",
  "header",
  "id",
  "ids",
  "kind",
  "label",
  "length",
  "mode",
  "name",
  "names",
  "namespace",
  "path",
  "prototype",
  "provider",
  "ref",
  "refs",
  "scope",
  "scopes",
  "sha",
  "size",
  "source",
  "status",
  "store",
  "sub",
  "subject",
  "ttl",
  "type",
  "uri",
  "url",
  "version",
]);

const OPERATION_LEAD_WORDS = new Set([
  "create",
  "decode",
  "encode",
  "fetch",
  "get",
  "has",
  "is",
  "issue",
  "load",
  "mint",
  "parse",
  "read",
  "refresh",
  "resolve",
  "revoke",
  "rotate",
  "sign",
  "to",
  "verify",
  "with",
  "without",
]);

const POSITION_QUALIFIERS = new Set(["continuation", "cursor", "fence", "fencing", "next", "page", "resume"]);

const EQUALITY_OPERATORS = new Set(["===", "!==", "==", "!="]);

const CONSTANT_TIME_HELPER = "constantTimeEqual from @hobo/core/constant-time";

const SCREAMING_CASE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/u;

function nameWords(name: string): readonly string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .split(/[^A-Za-z]+/u)
    .filter((word) => word !== "")
    .map((word) => word.toLowerCase());
}

function secretWord(name: string): string | null {
  if (SCREAMING_CASE.test(name)) return null;
  const words = nameWords(name);
  const head = words.at(-1);
  const lead = words[0];
  if (head === undefined || lead === undefined) return null;
  if (DESCRIPTIVE_HEAD_WORDS.has(head)) return null;
  if (words.length > 1 && OPERATION_LEAD_WORDS.has(lead)) return null;
  for (const [index, word] of words.entries()) {
    const previous = index > 0 ? words[index - 1] : undefined;
    if (word === "token" && previous !== undefined && POSITION_QUALIFIERS.has(previous)) continue;
    if (SECRET_WORDS.has(word)) return word;
    const pair = previous === undefined ? "" : `${previous}${word}`;
    if (SECRET_WORDS.has(pair)) return pair;
  }
  return null;
}

function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference,
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

type Declaration = { readonly init: ESTree.Expression; readonly constant: boolean };

function declarationOf(sourceCode: SourceCode, identifier: ESTree.IdentifierReference): Declaration | null {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null || variable.defs.length !== 1) return null;
  const [definition] = variable.defs;
  if (definition === undefined || definition.type !== "Variable") return null;
  const declarator = definition.node;
  if (declarator.type !== "VariableDeclarator" || declarator.id.type !== "Identifier") return null;
  if (declarator.init === null || declarator.init === undefined) return null;
  const parent = definition.parent;
  const constant = parent !== null && parent.type === "VariableDeclaration" && parent.kind === "const";
  return { init: declarator.init, constant };
}

function unwrap(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  while (
    current.type === "TSAsExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSTypeAssertion" ||
    current.type === "ParenthesizedExpression" ||
    current.type === "ChainExpression" ||
    current.type === "AwaitExpression"
  ) {
    current = current.type === "AwaitExpression" ? current.argument : current.expression;
  }
  return current;
}

function memberName(member: ESTree.MemberExpression): string | null {
  const property = member.property;
  if (!member.computed && property.type === "Identifier") return property.name;
  if (member.computed && property.type === "Literal" && typeof property.value === "string")
    return property.value;
  return null;
}

const MAX_DEPTH = 8;

function isHmacChain(sourceCode: SourceCode, expression: ESTree.Expression, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  const value = unwrap(expression);
  if (value.type === "Identifier") {
    const declaration = declarationOf(sourceCode, value);
    return declaration !== null && isHmacChain(sourceCode, declaration.init, depth + 1);
  }
  if (value.type !== "CallExpression") return false;
  const callee = unwrap(value.callee);
  if (callee.type === "Identifier") return callee.name === "createHmac";
  if (callee.type !== "MemberExpression") return false;
  if (memberName(callee) === "createHmac") return true;
  return isHmacChain(sourceCode, callee.object, depth + 1);
}

const CRYPTO_MODULES = new Set(["crypto", "node:crypto"]);

function isCryptoSignImport(sourceCode: SourceCode, identifier: ESTree.IdentifierReference): boolean {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null || variable.defs.length !== 1) return false;
  const [definition] = variable.defs;
  if (definition === undefined || definition.type !== "ImportBinding") return false;
  const specifier = definition.node;
  const declaration = definition.parent;
  return (
    specifier.type === "ImportSpecifier" &&
    specifier.imported.type === "Identifier" &&
    specifier.imported.name === "sign" &&
    declaration !== null &&
    declaration.type === "ImportDeclaration" &&
    CRYPTO_MODULES.has(String(declaration.source.value))
  );
}

function isSignCall(sourceCode: SourceCode, callee: ESTree.Expression): boolean {
  if (callee.type === "Identifier") return isCryptoSignImport(sourceCode, callee);
  if (callee.type !== "MemberExpression" || memberName(callee) !== "sign") return false;
  const owner = unwrap(callee.object);
  return owner.type !== "Identifier" || owner.name !== "Math";
}

const PRESERVING_METHODS = new Set(["slice", "subarray", "toLowerCase", "toString", "toUpperCase", "trim"]);

function isSecretCall(sourceCode: SourceCode, call: ESTree.CallExpression, depth: number): boolean {
  const callee = unwrap(call.callee);
  if (isSignCall(sourceCode, callee)) return true;
  if (callee.type === "MemberExpression") {
    const method = memberName(callee);
    const owner = unwrap(callee.object);
    const [first] = call.arguments;
    if (method === "from" && owner.type === "Identifier" && owner.name === "Buffer")
      return first !== undefined && first.type !== "SpreadElement" && isSecretValue(sourceCode, first, depth + 1);
    if (method !== null && PRESERVING_METHODS.has(method)) return isSecretValue(sourceCode, owner, depth + 1);
  }
  return (
    callee.type === "MemberExpression" &&
    memberName(callee) === "digest" &&
    isHmacChain(sourceCode, callee.object, 0)
  );
}

function isSecretValue(sourceCode: SourceCode, expression: ESTree.Expression, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  const value = unwrap(expression);
  if (value.type === "Identifier") {
    if (secretWord(value.name) !== null) return true;
    const declaration = declarationOf(sourceCode, value);
    return declaration !== null && isSecretValue(sourceCode, declaration.init, depth + 1);
  }
  if (value.type === "MemberExpression") {
    const name = memberName(value);
    return name !== null && secretWord(name) !== null;
  }
  if (value.type === "CallExpression") return isSecretCall(sourceCode, value, depth);
  return false;
}

function isConstantOwner(owner: ESTree.Expression): boolean {
  if (owner.type === "Identifier") return owner.name === "SyntaxKind" || SCREAMING_CASE.test(owner.name);
  if (owner.type !== "MemberExpression") return false;
  const name = memberName(owner);
  return name !== null && (name === "SyntaxKind" || SCREAMING_CASE.test(name));
}

function isLiteralMethodCall(sourceCode: SourceCode, call: ESTree.CallExpression, depth: number): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== "MemberExpression") return false;
  return (
    unwrap(callee.object).type === "Literal" &&
    call.arguments.every(
      (argument) => argument.type !== "SpreadElement" && isPublicConstant(sourceCode, argument, depth + 1),
    )
  );
}

function isPublicConstant(sourceCode: SourceCode, expression: ESTree.Expression, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  const value = unwrap(expression);
  if (value.type === "Literal") return true;
  if (value.type === "TemplateLiteral")
    return value.expressions.every((part) => isPublicConstant(sourceCode, part, depth + 1));
  if (value.type === "UnaryExpression") return value.operator === "typeof" || value.operator === "void";
  if (value.type === "CallExpression") return isLiteralMethodCall(sourceCode, value, depth);
  if (value.type === "MemberExpression") return isConstantOwner(unwrap(value.object));
  if (value.type !== "Identifier") return false;
  if (value.name === "undefined") return true;
  const declaration = declarationOf(sourceCode, value);
  return declaration !== null && declaration.constant && isPublicConstant(sourceCode, declaration.init, depth + 1);
}

function reencodes(sourceCode: SourceCode, expression: ESTree.Expression, text: string, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  const value = unwrap(expression);
  if (sourceCode.getText(value) === text) return true;
  if (value.type === "Identifier") {
    const declaration = declarationOf(sourceCode, value);
    return declaration !== null && reencodes(sourceCode, declaration.init, text, depth + 1);
  }
  if (value.type !== "CallExpression") return false;
  const callee = unwrap(value.callee);
  if (callee.type !== "MemberExpression") return false;
  const method = memberName(callee);
  const owner = unwrap(callee.object);
  const [first] = value.arguments;
  if (method === "from" && owner.type === "Identifier" && owner.name === "Buffer")
    return first !== undefined && first.type !== "SpreadElement" && reencodes(sourceCode, first, text, depth + 1);
  return method !== null && PRESERVING_METHODS.has(method) && reencodes(sourceCode, owner, text, depth + 1);
}

function comparesWithItself(sourceCode: SourceCode, left: ESTree.Expression, right: ESTree.Expression): boolean {
  return (
    reencodes(sourceCode, right, sourceCode.getText(unwrap(left)), 0) ||
    reencodes(sourceCode, left, sourceCode.getText(unwrap(right)), 0)
  );
}

export const noVariableTimeSecretComparisonRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow ==, ===, !=, !==, Buffer.equals and Buffer.compare on tokens, secrets, signatures, MACs, HMAC digests, nonces, passwords and credentials.",
    },
    messages: {
      variableTimeComparison:
        "`{{operator}}` compares a secret in variable time. Use {{helper}}, which compares with crypto.timingSafeEqual whatever the lengths.",
    },
  },
  createOnce(context) {
    const isSecret = (expression: ESTree.Expression): boolean =>
      isSecretValue(context.sourceCode, expression, 0);
    const isPublic = (expression: ESTree.Expression): boolean =>
      isPublicConstant(context.sourceCode, expression, 0);
    const report = (node: ESTree.Node, operator: string) =>
      context.report({
        node,
        messageId: "variableTimeComparison",
        data: { operator, helper: CONSTANT_TIME_HELPER },
      });

    return {
      BinaryExpression(node) {
        if (!EQUALITY_OPERATORS.has(node.operator)) return;
        if (isPublic(node.left) || isPublic(node.right)) return;
        if (comparesWithItself(context.sourceCode, node.left, node.right)) return;
        if (isSecret(node.left) || isSecret(node.right)) report(node, node.operator);
      },
      CallExpression(node) {
        const callee = unwrap(node.callee);
        if (callee.type !== "MemberExpression" || callee.object.type === "Super") return;
        const method = memberName(callee);
        const operands = node.arguments.filter(
          (argument): argument is ESTree.Expression => argument.type !== "SpreadElement",
        );
        if (method === "equals" && operands.length === 1) {
          if (isSecret(callee.object) || operands.some(isSecret)) report(node, "Buffer.equals");
          return;
        }
        if (method !== "compare") return;
        const owner = unwrap(callee.object);
        if (owner.type !== "Identifier" || owner.name !== "Buffer") return;
        if (operands.some(isSecret)) report(node, "Buffer.compare");
      },
    };
  },
});
