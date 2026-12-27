import type { ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

const LAUNCHER = /(?:^|\.)(?:exec|spawn)\w*$/u;
const COMPILER = /\btsrs(?:Cli)?\b/u;
const OUTPUT_CHOICE = /["'`]--(?:noEmit|outDir)["'`]/u;

export const noCompileIntoDistInTestRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Require a test that starts the compiler to say where its output goes.",
		},
		messages: {
			shared:
				"This compile writes wherever its tsconfig points. In a package that is the shared `dist/`, and the compiler empties each file before writing it, so a test running beside this one can import an empty module. Pass `--noEmit`, or `--outDir` with a temporary folder; to use the package's own output, read the `dist/` its build already made.",
		},
	},
	createOnce(context) {
		return {
			CallExpression(node: ESTree.CallExpression) {
				if (!LAUNCHER.test(context.sourceCode.getText(node.callee))) return;
				const argv = node.arguments.find(
					(argument) => argument.type === "ArrayExpression",
				);
				if (argv === undefined) return;
				const words = context.sourceCode.getText(argv);
				const starts = node.arguments
					.slice(0, node.arguments.indexOf(argv))
					.some((argument) =>
						COMPILER.test(context.sourceCode.getText(argument)),
					);
				if (!starts && !COMPILER.test(words)) return;
				if (!OUTPUT_CHOICE.test(words))
					context.report({ node, messageId: "shared" });
			},
		};
	},
});
