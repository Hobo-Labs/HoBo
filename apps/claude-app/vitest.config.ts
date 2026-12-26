import { createRequire } from "node:module";
import { dirname } from "node:path";
import { mergeConfig } from "vitest/config";
import root from "../../vitest.config.ts";

const require = createRequire(import.meta.url);
const react = dirname(require.resolve("react/package.json"));
const reactDom = dirname(require.resolve("react-dom/package.json"));

export default mergeConfig(root, {
	esbuild: { jsx: "automatic" },
	resolve: {
		alias: [
			{ find: /^react$/, replacement: react },
			{ find: /^react\//, replacement: react + "/" },
			{ find: /^react-dom$/, replacement: reactDom },
			{ find: /^react-dom\//, replacement: reactDom + "/" },
		],
	},
	test: {
		include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
		server: {
			deps: {
				inline: [/@hobo\/ui-widgets/, /@testing-library\/react/, /react/],
			},
		},
	},
});
