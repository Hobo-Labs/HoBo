import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";

const fromContracts = createRequire(
	new URL("../policy/package.json", import.meta.url),
);
const fromCli = createRequire(import.meta.url);

export default defineConfig({
	resolve: {
		alias: [
			{
				find: /^@hobo\/policy$/,
				replacement: fromContracts.resolve("@hobo/policy"),
			},
			// Keep the financial authority and clients on their installed workspace exports.
			{
				find: /^@hobo\/bindles$/,
				replacement: fromCli.resolve("@hobo/bindles"),
			},
			{
				find: /^@hobo\/control-plane$/,
				replacement: fromCli.resolve("@hobo/control-plane"),
			},
			{
				find: /^@hobo\/economics-broker$/,
				replacement: fromCli.resolve("@hobo/economics-broker"),
			},
			{ find: /^@hobo\/core$/, replacement: fromCli.resolve("@hobo/core") },
		],
	},
	test: { include: ["test/**/*.oracle.test.ts"] },
});
