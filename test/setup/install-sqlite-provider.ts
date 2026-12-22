import { nodeSqliteProvider } from "#hobo/data-node-sqlite/provider";

globalThis.hoboSqliteProvider ??= {
	...nodeSqliteProvider,
	installModule: new URL(
		"../../packages/internal/providers/data/node-sqlite/dist/install.js",
		import.meta.url,
	).href,
};
