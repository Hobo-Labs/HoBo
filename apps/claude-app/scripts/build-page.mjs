import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build as bundleStyles } from "esbuild";
import { build as bundleScript } from "rolldown";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "dist", "page");
mkdirSync(out, { recursive: true });

await bundleScript({
	input: path.join(root, "src", "main.tsx"),
	platform: "browser",
	transform: {
		target: "es2022",
		jsx: { runtime: "automatic" },
		define: { "process.env.NODE_ENV": '"production"' },
	},
	output: {
		file: path.join(out, "app.js"),
		format: "esm",
		minify: true,
		codeSplitting: false,
		comments: { legal: true },
	},
	logLevel: "warn",
});

await bundleStyles({
	entryPoints: [path.join(root, "src", "styles.css")],
	outfile: path.join(out, "app.css"),
	bundle: true,
	loader: { ".woff2": "file" },
	assetNames: "[name]",
	minify: true,
	logLevel: "warning",
});

copyFileSync(
	path.join(root, "public", "index.html"),
	path.join(out, "index.html"),
);
