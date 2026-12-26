import path from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { loadListings } from "./app-listings.js";
import { examplesWorkspaceRoot } from "./yard-deploy-source.js";

const root = examplesWorkspaceRoot();
const site = path.join(root, "apps/site");
const { runnable } = await loadListings(root);
const listings = new Map(runnable.map(({ app }) => [app.id, app]));

async function bundledFiles(entry: string): Promise<string[]> {
	const { metafile } = await build({
		absWorkingDir: root,
		entryPoints: [path.join(site, entry)],
		bundle: true,
		format: "esm",
		platform: "browser",
		packages: "external",
		metafile: true,
		write: false,
		outdir: "unused",
	});
	return Object.keys(metafile.inputs);
}

it.each([
	["hello-world", "src/lib/examples/runtime/browser-station.ts"],
	["hello-world", "src/lib/examples/runtime/guest-source.ts"],
	["seat-booking", "src/lib/examples/browser/workerd.worker.ts"],
	["camp-checklist", "src/lib/examples/browser/native.worker.ts"],
	["camp-checklist", "src/lib/examples/browser/native.ts"],
])("lists every file that %s bundles from %s", async (id, entry) => {
	const listed = listings
		.get(id)
		?.targets.find((target) => target.id === "browser")?.source;
	expect(listed).toEqual(expect.arrayContaining(await bundledFiles(entry)));
});
