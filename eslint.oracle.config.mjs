import parser from "@babel/eslint-parser";
import oracles from "@tanstack/eslint-plugin-oracles";

export default [
	{ ignores: ["**/src/_generated/**"] },
	{
		files: ["**/*.ts"],
		languageOptions: {
			parser,
			parserOptions: {
				requireConfigFile: false,
				babelOptions: {
					babelrc: false,
					configFile: false,
					parserOpts: { plugins: ["typescript", "decorators-legacy"] },
				},
			},
		},
	},
	oracles.configs.recommended,
	oracles.configs.production,
];
