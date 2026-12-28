import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { typeCheckTypeScriptModule } from "../src/typescript-module-import.js";

it("gives concurrent checks of one module separate project files", async () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-module-types-"));
	try {
		const cache = join(root, "cache", "module-types");
		const module = join(root, "yard.ts");
		mkdirSync(cache, { recursive: true });
		writeFileSync(module, "export const yard: string = 'release';\n");
		const checks = Promise.all(
			Array.from({ length: 3 }, () =>
				typeCheckTypeScriptModule(module, { HOBO_HOME: root }),
			),
		);
		await vi.waitFor(
			() =>
				expect(
					readdirSync(cache).filter((name) => name.endsWith(".tsconfig.json")),
				).toHaveLength(3),
			{ interval: 1 },
		);
		await checks;
		expect(readdirSync(cache)).toEqual([expect.stringMatching(/\.pass$/u)]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
