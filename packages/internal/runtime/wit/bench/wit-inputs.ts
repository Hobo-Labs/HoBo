import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadToolchainLock, verifyVendoredWit } from "../src/index.js";
import {
	NAMED_BINDING_KINDS,
	type NamedBindingKind,
	renderNamedBindleImports,
} from "../src/named-bindings.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const lock = await loadToolchainLock(join(root, "wit-lock.json"));
const kinds = Object.keys(NAMED_BINDING_KINDS) as NamedBindingKind[];

async function measure(
	name: string,
	run: () => void | Promise<void>,
	iterations: number,
) {
	const times: number[] = [];
	for (let i = 0; i < 23; i++) {
		const start = performance.now();
		for (let j = 0; j < iterations; j++) await run();
		if (i >= 2) times.push((performance.now() - start) / iterations);
	}
	times.sort((a, b) => a - b);
	console.log({ name, medianMs: times[10], samples: times.length });
}
for (const count of [1, 8, 64]) {
	for (const width of count === 64
		? [1, kinds.length]
		: [Math.min(count, kinds.length)]) {
		const bindings = Array.from({ length: count }, (_, i) => ({
			name: `binding${i}`,
			kind: kinds[i % width] ?? "job",
		}));
		const expected = bindings
			.map((binding) => renderNamedBindleImports([binding]))
			.join("\n");
		await measure(
			`${count} bindings across ${width} kinds`,
			() => {
				if (renderNamedBindleImports(bindings) !== expected)
					throw new Error("Unexpected import output");
			},
			Math.max(2, Math.floor(60 / count)),
		);
	}
}
await measure(
	"verify vendored WIT",
	async () => {
		const result = await verifyVendoredWit(lock, root);
		if (result.verified !== lock.witDeps.length)
			throw new Error("Incorrect pin count");
	},
	4,
);
