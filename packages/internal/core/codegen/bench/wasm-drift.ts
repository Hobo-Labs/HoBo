import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { compareGeneratedTree, writeGeneratedTree } from "../src/tree.js";
import { CodegenArtifactSchema } from "../src/types.js";

const binaryContent = new Uint8Array(16 * 1024 * 1024);
binaryContent.set([0, 97, 115, 109, 13, 0, 1, 0]);
const artifacts = [
	create(CodegenArtifactSchema, {
		path: "generated/service.wasm",
		binaryContent,
	}),
];
const roots = ["generated"];
const projectRoot = await mkdtemp(join(tmpdir(), "hobo-wasm-drift-"));
try {
	await writeGeneratedTree(projectRoot, artifacts, roots);
	for (const scenario of ["clean", "extra"]) {
		const expected = scenario === "clean" ? artifacts : [];
		const times: number[] = [];
		for (let iteration = 0; iteration < 12; iteration++) {
			const start = performance.now();
			const drift = await compareGeneratedTree(projectRoot, expected, roots);
			const elapsed = performance.now() - start;
			if (
				scenario === "clean" ? drift.length !== 0 : drift[0]?.status !== "extra"
			) {
				throw new Error(`Unexpected ${scenario} drift result`);
			}
			if (iteration > 0) times.push(elapsed);
		}
		times.sort((a, b) => a - b);
		console.log({
			scenario,
			bytes: binaryContent.byteLength,
			medianMs: times[5],
			samples: times.length,
		});
	}
} finally {
	await rm(projectRoot, { recursive: true, force: true });
}
