import { installSqliteProvider } from "../../packages/core/kernel/src/ports/sqlite.ts";
import { nodeSqliteProvider } from "../../packages/providers/data/node-sqlite/src/provider.ts";

installSqliteProvider(nodeSqliteProvider, { ifAbsent: true });
