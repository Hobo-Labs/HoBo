import { defineRule } from "@oxlint/plugins";

import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";

const CHILD_PROCESS_CALLEES = new Set([
  "execFile",
  "execFileSync",
  "execa",
  "execaNode",
  "execaSync",
  "fork",
  "spawn",
  "spawnSync",
]);
const END_OF_OPTIONS_MARKERS = new Set(["--", "--end-of-options"]);
const ABSOLUTE_PATH_CALLEES = new Set(["fileURLToPath", "homedir", "mkdtempSync", "realpathSync", "tmpdir", "cwd"]);
const PATH_JOINERS = new Set(["join", "resolve"]);
const ABSOLUTE_MEMBERS = new Set(["execPath", "dirname", "filename"]);
const ABSOLUTE_GLOBALS = new Set(["__dirname", "__filename"]);
const ARGV_OPERAND_CONSTRUCTOR = "argvOperand";
const ARGV_OPERAND_MODULE = /(?:^|\/)argv-operand(?:\.m?[jt]s)?$/u;
const REPO_ROOT_MODULE = "@hobo/repo-root";
const REPO_ROOT_CALLEES = new Set(["repoPath", "repoRoot"]);

type Element = ESTree.Node | null;

function calleeName(callee: ESTree.Node): string | null {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") {
    return callee.property.name;
  }
  return null;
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

function constInit(sourceCode: SourceCode, node: ESTree.Node): ESTree.Node | null {
  if (node.type !== "Identifier") return null;
  const variable = resolveVariable(sourceCode, node);
  if (variable === null || variable.defs.length !== 1) return null;
  const definition = variable.defs[0];
  if (definition?.node.type !== "VariableDeclarator" || definition.node.init == null) return null;
  if (definition.node.id.type !== "Identifier") return null;
  const declaration = definition.node.parent;
  if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") return null;
  return definition.node.init;
}

function unwrap(node: ESTree.Node): ESTree.Node {
  let current = node;
  while (
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "ParenthesizedExpression"
  ) {
    current = current.expression;
  }
  return current;
}

function isChildProcessCallee(sourceCode: SourceCode, callee: ESTree.Node): boolean {
  const name = calleeName(callee);
  if (name === null) return false;
  if (CHILD_PROCESS_CALLEES.has(name)) return true;
  const init = constInit(sourceCode, callee);
  if (init?.type !== "CallExpression" || calleeName(init.callee) !== "promisify") return false;
  const target = init.arguments[0];
  return target !== undefined && target.type !== "SpreadElement" && CHILD_PROCESS_CALLEES.has(calleeName(target) ?? "");
}

function importSource(sourceCode: SourceCode, identifier: ESTree.Node & { name: string }): string | null {
  const variable = resolveVariable(sourceCode, identifier);
  const definition = variable?.defs.length === 1 ? variable.defs[0] : undefined;
  if (definition?.type !== "ImportBinding") return null;
  const declaration = definition.parent;
  return declaration?.type === "ImportDeclaration" ? String(declaration.source.value) : null;
}

function isArgvOperandCall(sourceCode: SourceCode, expression: ESTree.Node): boolean {
  if (expression.type !== "CallExpression" || expression.callee.type !== "Identifier") return false;
  if (expression.callee.name !== ARGV_OPERAND_CONSTRUCTOR) return false;
  return ARGV_OPERAND_MODULE.test(importSource(sourceCode, expression.callee) ?? "");
}

function isRepoRootCall(sourceCode: SourceCode, expression: ESTree.CallExpression): boolean {
  const callee = expression.callee;
  if (callee.type !== "Identifier" || !REPO_ROOT_CALLEES.has(callee.name)) return false;
  return importSource(sourceCode, callee) === REPO_ROOT_MODULE;
}

function isAbsolutePath(sourceCode: SourceCode, node: ESTree.Node, seen: Set<ESTree.Node>): boolean {
  const expression = unwrap(node);
  if (seen.has(expression)) return false;
  seen.add(expression);
  if (expression.type === "Literal") return typeof expression.value === "string" && expression.value.startsWith("/");
  if (expression.type === "TemplateLiteral") {
    const head = expression.quasis[0]?.value.cooked ?? "";
    if (head !== "") return head.startsWith("/");
    const first = expression.expressions[0];
    return first !== undefined && isAbsolutePath(sourceCode, first, seen);
  }
  if (expression.type === "Identifier" && ABSOLUTE_GLOBALS.has(expression.name)) return true;
  if (
    expression.type === "MemberExpression" &&
    !expression.computed &&
    expression.property.type === "Identifier" &&
    ABSOLUTE_MEMBERS.has(expression.property.name)
  ) {
    const owner = expression.object;
    return (
      (owner.type === "Identifier" && owner.name === "process") ||
      (owner.type === "MetaProperty" && owner.meta.name === "import")
    );
  }
  if (expression.type === "CallExpression") {
    const name = calleeName(expression.callee);
    if (name === null) return false;
    if (ABSOLUTE_PATH_CALLEES.has(name) || isRepoRootCall(sourceCode, expression)) return true;
    if (name === "resolve" && isPathModuleCall(expression.callee)) return true;
    if (PATH_JOINERS.has(name) && isPathModuleCall(expression.callee)) {
      const first = expression.arguments[0];
      return first !== undefined && first.type !== "SpreadElement" && isAbsolutePath(sourceCode, first, seen);
    }
    return false;
  }
  if (expression.type === "ConditionalExpression") {
    return isAbsolutePath(sourceCode, expression.consequent, seen) && isAbsolutePath(sourceCode, expression.alternate, seen);
  }
  const init = constInit(sourceCode, expression);
  return init !== null && isAbsolutePath(sourceCode, init, seen);
}

function isPathModuleCall(callee: ESTree.Node): boolean {
  if (callee.type === "Identifier") return true;
  if (callee.type !== "MemberExpression") return false;
  const owner = callee.object;
  if (owner.type === "Identifier") return /^(?:path|posix|win32|require)$/u.test(owner.name);
  if (owner.type === "CallExpression") return calleeName(owner.callee) === "createRequire";
  return owner.type === "MemberExpression" && !owner.computed && owner.property.type === "Identifier" && owner.property.name === "posix";
}

function staticPrefix(sourceCode: SourceCode, node: ESTree.Node, seen: Set<ESTree.Node>): string | null {
  const expression = unwrap(node);
  if (seen.has(expression)) return null;
  seen.add(expression);
  if (expression.type === "Literal") {
    if (typeof expression.value === "string") return expression.value;
    if (typeof expression.value === "number" && expression.value >= 0) return String(expression.value);
    if (typeof expression.value === "boolean") return String(expression.value);
    return null;
  }
  if (expression.type === "TemplateLiteral") {
    const head = expression.quasis[0]?.value.cooked ?? "";
    if (head !== "") return head;
    const first = expression.expressions[0];
    return first === undefined ? "" : staticPrefix(sourceCode, first, seen);
  }
  if (expression.type === "BinaryExpression" && expression.operator === "+") {
    return staticPrefix(sourceCode, expression.left, seen);
  }
  if (expression.type === "ConditionalExpression") {
    const consequent = staticPrefix(sourceCode, expression.consequent, seen);
    const alternate = staticPrefix(sourceCode, expression.alternate, new Set(seen));
    if (consequent === null || alternate === null || consequent === "" || alternate === "") return null;
    if (consequent.startsWith("-") !== alternate.startsWith("-")) return null;
    return consequent;
  }
  if (isAbsolutePath(sourceCode, expression, new Set())) return "/";
  if (isArgvOperandCall(sourceCode, expression)) return ARGV_OPERAND_CONSTRUCTOR;
  const init = constInit(sourceCode, expression);
  return init === null ? null : staticPrefix(sourceCode, init, seen);
}

function flagExpectingValue(prefix: string, node: ESTree.Node): string | null {
  if (unwrap(node).type === "TemplateLiteral") return null;
  if (/^--[^-=][^=]*$/u.test(prefix)) return prefix;
  if (/^-[^-]$/u.test(prefix)) return prefix;
  return null;
}

function arrayLiteral(sourceCode: SourceCode, node: ESTree.Node): ESTree.ArrayExpression | null {
  const expression = unwrap(node);
  if (expression.type === "ArrayExpression") return expression;
  if (expression.type === "ConditionalExpression") {
    const alternate = arrayLiteral(sourceCode, expression.alternate);
    if (alternate !== null && alternate.elements.length === 0) return arrayLiteral(sourceCode, expression.consequent);
    const consequent = arrayLiteral(sourceCode, expression.consequent);
    if (consequent !== null && consequent.elements.length === 0) return alternate;
    return null;
  }
  const init = constInit(sourceCode, expression);
  return init === null ? null : arrayLiteral(sourceCode, init);
}

function flattenedElements(sourceCode: SourceCode, array: ESTree.ArrayExpression, depth: number): readonly Element[] {
  return array.elements.flatMap((element) => {
    if (element?.type !== "SpreadElement" || depth > 4) return [element];
    const spread = arrayLiteral(sourceCode, element.argument);
    return spread === null ? [element] : flattenedElements(sourceCode, spread, depth + 1);
  });
}

function argumentArrays(sourceCode: SourceCode, node: ESTree.Node, depth: number): readonly ESTree.ArrayExpression[] {
  const array = arrayLiteral(sourceCode, node);
  if (array !== null) return [array];
  const expression = unwrap(node);
  const branches = expression.type === "ConditionalExpression" ? expression : constInit(sourceCode, expression);
  if (branches?.type !== "ConditionalExpression" || depth > 4) return [];
  return [
    ...argumentArrays(sourceCode, branches.consequent, depth + 1),
    ...argumentArrays(sourceCode, branches.alternate, depth + 1),
  ];
}

function argumentElementLists(sourceCode: SourceCode, node: ESTree.Node | undefined): readonly (readonly Element[])[] {
  if (node === undefined || node.type === "SpreadElement") return [];
  return argumentArrays(sourceCode, node, 0).map((array) => flattenedElements(sourceCode, array, 0));
}

export const noArgvOptionInjectionRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow child-process arguments taken from data in positions where the child's option parser can read them as flags.",
    },
    messages: {
      valueAfterLongFlag:
        "This value from data follows `{{flag}}` as a separate argument, so a value starting with `-` is read as another flag. Bind it as `{{flag}}=<value>`, or, if `{{flag}}` takes no value, put the operand after a `\"--\"` argument.",
      valueAfterShortFlag:
        "This value from data follows `{{flag}}` as a separate argument, so a value starting with `-` is read as another flag. Bind it as `{{flag}}<value>` (or the long option with `=`), or, if `{{flag}}` takes no value, put the operand after a `\"--\"` argument.",
      unguardedOperand:
        "This operand comes from data, so a value starting with `-` is read as a flag. Put it after a `\"--\"` (or `\"--end-of-options\"`) argument, give it a fixed prefix such as an absolute path, or, when the child's parser has no `--` or `=` form, build it with `argvOperand` from `argv-operand`.",
      revParseWithoutVerify:
        "`git rev-parse` prints `--end-of-options` as output unless `--verify` comes before it, so the caller reads the marker as a revision. Add `\"--verify\"` before `\"--end-of-options\"`.",
    },
  },
  createOnce(context) {
    function reportElements(elements: readonly Element[]): void {
      let previousFlag: string | null = null;
      let revParse = false;
      let verify = false;
      for (const element of elements) {
        if (element === null) continue;
        if (element.type === "SpreadElement") {
          previousFlag = null;
          continue;
        }
        const prefix = staticPrefix(context.sourceCode, element, new Set());
        const literal = prefix !== null && unwrap(element).type !== "TemplateLiteral" ? prefix : null;
        if (literal === "rev-parse") revParse = true;
        if (literal === "--verify") verify = true;
        if (literal !== null && END_OF_OPTIONS_MARKERS.has(literal)) {
          if (literal === "--end-of-options" && revParse && !verify) {
            context.report({ node: element, messageId: "revParseWithoutVerify" });
          }
          return;
        }
        if (prefix === null || prefix === "") {
          context.report(
            previousFlag === null
              ? { node: element, messageId: "unguardedOperand" }
              : {
                  node: element,
                  messageId: previousFlag.startsWith("--") ? "valueAfterLongFlag" : "valueAfterShortFlag",
                  data: { flag: previousFlag },
                },
          );
          previousFlag = null;
          continue;
        }
        previousFlag = flagExpectingValue(prefix, element);
      }
    }

    return {
      CallExpression(node) {
        if (!isChildProcessCallee(context.sourceCode, node.callee)) return;
        for (const elements of argumentElementLists(context.sourceCode, node.arguments[1])) {
          reportElements(elements);
        }
      },
    };
  },
});
