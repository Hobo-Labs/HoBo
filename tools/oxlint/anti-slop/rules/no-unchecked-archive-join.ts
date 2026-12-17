import { defineRule } from "@oxlint/plugins";

import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";

const PATH_MODULES = new Set(["node:path", "path", "node:path/posix", "path/posix"]);
const PATH_FUNCTIONS = new Set(["join", "resolve"]);
const PATH_NAMESPACES = new Set(["posix", "win32"]);
const ENTRY_FIELDS = new Set([
  "entryName",
  "fileName",
  "filename",
  "linkName",
  "linkPath",
  "linkname",
  "linkpath",
  "name",
  "path",
]);
const ARCHIVE_ENTRY_OBJECT = /^(?:archiveEntry|header|layerEntry|tarEntry|tarHeader|zipEntry)$/u;
const GENERIC_ENTRY_OBJECT = /^(?:entry|member)$/u;
const ARCHIVE_NAME = /^(?:archiveMember|layerMember|linkName|linkTarget|linkname)$/u;
const GENERIC_NAME = /^(?:entryName|entryPath|member|memberName|memberPath)$/u;
const HEADER_BYTES = /^(?:block|header|tarHeader)$/u;
const ARCHIVE_MARKER =
  /(?<![A-Za-z])(?:tar|ustar|untar|unzip|whiteout|yauzl|zip)(?![a-z])|(?<![A-Z])(?:Tar|Zip)(?![a-z])|\.wh\./u;
const REQUEST_OBJECT = /^(?:req|request)$/u;
const REQUEST_FIELDS = new Set(["body", "originalUrl", "params", "path", "query", "url"]);
const TRUSTED_LISTING = /\b(?:Dirent|glob|opendir|readdir|readdirSync|walk)\b/u;
const MAX_DEPTH = 10;

type Context = Readonly<{ sourceCode: SourceCode; depth: number; archive: boolean }>;

function unwrap(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  while (
    current.type === "ParenthesizedExpression" ||
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSTypeAssertion" ||
    current.type === "TSNonNullExpression"
  ) {
    current = current.expression;
  }
  return current;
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

function importSource(variable: Variable | null): { source: string; imported: string } | null {
  const definition = variable?.defs[0];
  if (definition?.type !== "ImportBinding" || definition.parent?.type !== "ImportDeclaration")
    return null;
  const node = definition.node;
  const imported =
    node.type === "ImportSpecifier"
      ? node.imported.type === "Identifier"
        ? node.imported.name
        : node.imported.value
      : "*";
  return { source: definition.parent.source.value, imported };
}

function isPathModuleObject(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const object = unwrap(expression);
  if (object.type === "Identifier") {
    const origin = importSource(resolveVariable(sourceCode, object));
    if (origin === null || !PATH_MODULES.has(origin.source)) return false;
    return origin.imported === "*" || origin.imported === "default" || PATH_NAMESPACES.has(origin.imported);
  }
  if (object.type === "MemberExpression" && !object.computed && object.property.type === "Identifier")
    return PATH_NAMESPACES.has(object.property.name) && isPathModuleObject(sourceCode, object.object);
  return false;
}

function isPathJoin(sourceCode: SourceCode, callee: ESTree.Expression): boolean {
  if (callee.type === "Identifier") {
    const origin = importSource(resolveVariable(sourceCode, callee));
    return origin !== null && PATH_MODULES.has(origin.source) && PATH_FUNCTIONS.has(origin.imported);
  }
  if (callee.type !== "MemberExpression" || callee.computed || callee.property.type !== "Identifier")
    return false;
  return PATH_FUNCTIONS.has(callee.property.name) && isPathModuleObject(sourceCode, callee.object);
}

function calleeName(callee: ESTree.Expression): string | null {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier")
    return callee.property.name;
  return null;
}

function rootIdentifier(expression: ESTree.Expression): ESTree.IdentifierReference | null {
  let current = unwrap(expression);
  while (current.type === "MemberExpression" || current.type === "ChainExpression") {
    current = current.type === "ChainExpression" ? unwrap(current.expression) : unwrap(current.object);
  }
  return current.type === "Identifier" ? current : null;
}

function readsDiskListing(sourceCode: SourceCode, source: ESTree.Expression, depth: number): boolean {
  if (TRUSTED_LISTING.test(sourceCode.getText(source))) return true;
  if (depth > 2) return false;
  const root = rootIdentifier(source.type === "CallExpression" ? source.callee : source);
  if (root === null) return false;
  const variable = resolveVariable(sourceCode, root);
  const init = variable === null ? null : initializer(variable);
  return init !== null && readsDiskListing(sourceCode, init, depth + 1);
}

function listedFromDisk(sourceCode: SourceCode, variable: Variable): boolean {
  const definition = variable.defs[0];
  if (definition === undefined) return false;
  let node: ESTree.Node | null = definition.node;
  for (let hops = 0; node !== null && hops < 6; hops += 1) {
    const source =
      node.type === "ForOfStatement"
        ? node.right
        : node.type === "CallExpression"
          ? node.callee
          : node.type === "VariableDeclarator"
            ? node.init
            : null;
    if (source !== null && source !== undefined && readsDiskListing(sourceCode, source, 0)) return true;
    node = node.parent ?? null;
  }
  return false;
}

function isEntryObject(context: Context, expression: ESTree.Expression): boolean {
  const object = unwrap(expression);
  if (object.type !== "Identifier") return false;
  if (!ARCHIVE_ENTRY_OBJECT.test(object.name) && !(context.archive && GENERIC_ENTRY_OBJECT.test(object.name)))
    return false;
  const variable = resolveVariable(context.sourceCode, object);
  return variable === null || !listedFromDisk(context.sourceCode, variable);
}

function isRequestInput(expression: ESTree.MemberExpression): boolean {
  let current: ESTree.Expression = expression;
  while (current.type === "MemberExpression") {
    const object = unwrap(current.object);
    if (
      !current.computed &&
      current.property.type === "Identifier" &&
      REQUEST_FIELDS.has(current.property.name) &&
      object.type === "Identifier" &&
      REQUEST_OBJECT.test(object.name)
    )
      return true;
    current = object;
  }
  return false;
}

function destructuredEntryField(context: Context, variable: Variable, name: string): boolean {
  const definition = variable.defs[0];
  if (definition?.type !== "Variable" || definition.node.type !== "VariableDeclarator") return false;
  const declarator = definition.node;
  if (declarator.id.type !== "ObjectPattern" || declarator.init === null) return false;
  const property = declarator.id.properties.find(
    (candidate) =>
      candidate.type === "Property" &&
      candidate.value.type === "Identifier" &&
      candidate.value.name === name,
  );
  if (property === undefined || property.type !== "Property" || property.key.type !== "Identifier")
    return false;
  const init = unwrap(declarator.init);
  return (
    (ENTRY_FIELDS.has(property.key.name) && isEntryObject(context, init)) ||
    (init.type === "MemberExpression" && isRequestInput(init)) ||
    (init.type === "Identifier" && REQUEST_OBJECT.test(init.name) && REQUEST_FIELDS.has(property.key.name))
  );
}

function initializer(variable: Variable): ESTree.Expression | null {
  if (variable.defs.length !== 1) return null;
  const [definition] = variable.defs;
  if (definition?.type !== "Variable" || definition.node.type !== "VariableDeclarator") return null;
  return definition.node.id.type === "Identifier" ? (definition.node.init ?? null) : null;
}

function isUntrusted(context: Context, input: ESTree.Expression | ESTree.SpreadElement): boolean {
  if (context.depth > MAX_DEPTH) return false;
  if (input.type === "SpreadElement") return isUntrusted(context, input.argument);
  const expression = unwrap(input);
  const deeper = { ...context, depth: context.depth + 1 };
  switch (expression.type) {
    case "Identifier": {
      const variable = resolveVariable(context.sourceCode, expression);
      const init = variable === null ? null : initializer(variable);
      if (init !== null && calleeNameOf(init) === "resolveInside") return false;
      if (ARCHIVE_NAME.test(expression.name) || (context.archive && GENERIC_NAME.test(expression.name)))
        return true;
      if (variable === null) return false;
      if (destructuredEntryField(context, variable, expression.name)) return true;
      return init !== null && isUntrusted(deeper, init);
    }
    case "MemberExpression": {
      if (isRequestInput(expression)) return true;
      if (
        !expression.computed &&
        expression.property.type === "Identifier" &&
        ENTRY_FIELDS.has(expression.property.name) &&
        isEntryObject(context, expression.object)
      )
        return true;
      if (
        !expression.computed &&
        expression.property.type === "Identifier" &&
        expression.property.name === "pathname"
      ) {
        const root = rootIdentifier(expression.object);
        if (root !== null && /^(?:req|request|requestUrl|url)$/u.test(root.name)) return true;
      }
      return isUntrusted(deeper, expression.object);
    }
    case "ChainExpression":
      return isUntrusted(context, expression.expression);
    case "TemplateLiteral":
      return expression.expressions.some((part) => isUntrusted(deeper, part));
    case "BinaryExpression":
      return (
        expression.left.type !== "PrivateIdentifier" &&
        (isUntrusted(deeper, expression.left) || isUntrusted(deeper, expression.right))
      );
    case "LogicalExpression":
      return isUntrusted(deeper, expression.left) || isUntrusted(deeper, expression.right);
    case "ConditionalExpression":
      return isUntrusted(deeper, expression.consequent) || isUntrusted(deeper, expression.alternate);
    case "CallExpression": {
      const name = calleeName(expression.callee);
      if (name === "resolveInside" || wrapsResolveInside(context.sourceCode, expression.callee)) return false;
      if (name === "get" && expression.callee.type === "MemberExpression") {
        const owner = unwrap(expression.callee.object);
        if (
          owner.type === "MemberExpression" &&
          !owner.computed &&
          owner.property.type === "Identifier" &&
          owner.property.name === "searchParams"
        )
          return true;
      }
      if (
        context.archive &&
        expression.arguments.some(
          (argument) => argument.type === "Identifier" && HEADER_BYTES.test(argument.name),
        )
      )
        return true;
      if (expression.callee.type === "MemberExpression")
        return isUntrusted(deeper, expression.callee.object);
      return expression.arguments.some((argument) => isUntrusted(deeper, argument));
    }
    default:
      return false;
  }
}

function wrapsResolveInside(sourceCode: SourceCode, callee: ESTree.Expression): boolean {
  if (callee.type !== "Identifier") return false;
  const definition = resolveVariable(sourceCode, callee)?.defs[0];
  if (definition === undefined) return false;
  const node =
    definition.type === "Variable" && definition.node.type === "VariableDeclarator"
      ? definition.node.init
      : definition.type === "FunctionName"
        ? definition.node
        : null;
  return node !== null && node !== undefined && sourceCode.getText(node).includes("resolveInside(");
}

function calleeNameOf(expression: ESTree.Expression): string | null {
  const unwrapped = unwrap(expression);
  return unwrapped.type === "CallExpression" ? calleeName(unwrapped.callee) : null;
}

export const noUncheckedArchiveJoinRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow path.join or path.resolve on tar, zip or OCI entry names or request input; use resolveInside from @hobo/core/contained-path.",
    },
    messages: {
      uncheckedJoin:
        "`{{call}}` joins an untrusted archive member or request value onto a root. Use `resolveInside(root, member)` from `@hobo/core/contained-path`, which refuses `..`, absolute paths, backslashes, NUL and escaping symlinks.",
    },
  },
  createOnce(context) {
    let archive = false;
    return {
      before() {
        archive = ARCHIVE_MARKER.test(context.sourceCode.text);
        return !context.filename.endsWith("/core/kernel/src/contained-path.ts");
      },
      CallExpression(node) {
        if (node.callee.type === "Super" || node.callee.type === "V8IntrinsicExpression") return;
        const sourceCode = context.sourceCode;
        if (!isPathJoin(sourceCode, node.callee)) return;
        const checked = { sourceCode, depth: 0, archive };
        const untrusted = node.arguments.some(
          (argument, index) =>
            (index > 0 || calleeName(node.callee) === "resolve") && isUntrusted(checked, argument),
        );
        if (untrusted)
          context.report({
            node,
            messageId: "uncheckedJoin",
            data: { call: sourceCode.getText(node.callee) },
          });
      },
    };
  },
});
