import { nodeSqliteProvider } from "../../packages/providers/data/node-sqlite/src/provider.ts";

globalThis.hoboSqliteProvider ??= {
	...nodeSqliteProvider,
	installModule: new URL(
		"../../packages/providers/data/node-sqlite/dist/install.js",
		import.meta.url,
	).href,
};
