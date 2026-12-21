import { readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	componentEmbed,
	componentNew,
	componentWit,
} from "@bytecodealliance/jco-transpile/wasm-tools";
import {
	extractWitContract,
	loadToolchainLock,
	verifyVendoredWit,
} from "../src/index.js";
import { stageHoboSdkWitRoot } from "../src/wit-gen.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

export async function verifyComponentWorld(): Promise<{
	imports: string[];
	exports: string[];
}> {
	const lock = await loadToolchainLock(join(root, "wit-lock.json"));
	await verifyVendoredWit(lock, root);
	const source = await readFile(join(root, "wit", "hobo-sdk.wit"), "utf8");
	const declared = extractWitContract(source);
	const staged = await stageHoboSdkWitRoot();
	try {
		const core = await componentEmbed({
			dummy: true,
			witPath: process.platform === "win32" ? `//?/${staged}` : staged,
			world: "sdk",
		});
		const component = await componentNew(core);
		const extracted = extractWitContract(await componentWit(component));
		const expectedImports = [...declared.imports].sort();
		const actualImports = [...extracted.imports].sort();
		const expectedExports = [...declared.exports].sort();
		const actualExports = [...extracted.exports].sort();
		if (
			JSON.stringify(expectedImports) !== JSON.stringify(actualImports) ||
			JSON.stringify(expectedExports) !== JSON.stringify(actualExports)
		)
			throw new Error(
				`wit.component_world_mismatch: ${JSON.stringify({ expectedImports, actualImports, expectedExports, actualExports })}`,
			);
		return { imports: actualImports, exports: actualExports };
	} finally {
		await rm(staged, { recursive: true, force: true });
	}
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	verifyComponentWorld()
		.then((result) =>
			console.log(
				`component world matches (${result.imports.length} imports, ${result.exports.length} exports)`,
			),
		)
		.catch((error: Error) => {
			console.error(error);
			process.exitCode = 1;
		});
}
