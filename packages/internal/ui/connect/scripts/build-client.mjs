import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build as bundleStyles } from "esbuild";
import { build as bundleScript } from "rolldown";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "dist", "client");
mkdirSync(out, { recursive: true });

await bundleScript({
	input: path.join(root, "src", "client", "main.tsx"),
	platform: "browser",
	transform: {
		target: "es2022",
		jsx: { runtime: "automatic" },
		define: { "process.env.NODE_ENV": '"production"' },
	},
	output: {
		file: path.join(out, "connect.js"),
		format: "esm",
		minify: true,
		codeSplitting: false,
		comments: { legal: true },
	},
	logLevel: "warn",
	onLog(level, log, report) {
		if (log.code !== "MODULE_LEVEL_DIRECTIVE") report(level, log);
	},
});

await bundleStyles({
	entryPoints: [path.join(root, "src", "client", "styles.css")],
	outfile: path.join(out, "connect.css"),
	bundle: true,
	minify: true,
	logLevel: "warning",
});
