import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { buildPortable } from "./portable-examples.mts";

const out = process.argv[2] || "build/edge";
const attributes =
	process.env.HOBO_CLOUDFLARE_HANDOFF === "1"
		? "data-guide data-edge data-cloudflare-handoff "
		: "data-guide data-edge ";
mkdirSync(out + "/server", { recursive: true });
cpSync("dist", out + "/client/HoBo", { recursive: true });
const html = out + "/client/HoBo/examples/index.html";
writeFileSync(
	html,
	readFileSync(html, "utf8").replace("data-guide ", attributes),
);
for (const [entry, output] of [
	["index", "server/index.js"],
	["challenge", "client/HoBo/examples/challenge.mjs"],
] as const) {
	await buildPortable(`edge/${entry}.ts`, out + "/" + output);
}
