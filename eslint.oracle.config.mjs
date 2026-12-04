import oracles from "@tanstack/eslint-plugin-oracles";
import parser from "@typescript-eslint/parser";

export default [
	// Protobuf-ES emits its own file-wide directives in generated bindings.
	{ ignores: ["**/src/_generated/**"] },
	{ files: ["**/*.ts"], languageOptions: { parser } },
	oracles.configs.recommended,
	oracles.configs.production,
];
