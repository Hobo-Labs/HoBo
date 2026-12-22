import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const bundle = fileURLToPath(
	new URL("../dist/client/connect.js", import.meta.url),
);
const script = readFileSync(bundle, "utf8");

it("builds the client as one script", () => {
	const scripts = readdirSync(path.dirname(bundle)).filter((file) =>
		file.endsWith(".js"),
	);
	expect(scripts).toEqual([path.basename(bundle)]);
	expect(script).not.toMatch(/\bimport\s*\(\s*["'`]\.{1,2}\//u);
});

it.each(["react", "react-dom-client", "react-jsx-runtime", "scheduler"])(
	"keeps the %s license notice and ships its production build",
	(library) => {
		expect(script).toMatch(
			new RegExp(`@license React\\s+\\* ${library}\\.production\\.js`, "u"),
		);
		expect(script).not.toContain(`${library}.development.js`);
	},
);
