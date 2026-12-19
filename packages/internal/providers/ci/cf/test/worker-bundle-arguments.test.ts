import { parseArgs } from "node:util";
import fc from "fast-check";
import { expect, it } from "vitest";
import { workerBundleArguments } from "../src/local-preparation.js";

const pathLike = fc.oneof(
	fc.string({ minLength: 1 }),
	fc.string().map((value) => `-${value}`),
	fc.string().map((value) => `--${value}`),
);

it("hands wrangler the bundle directory and config as the same single option values", () => {
	fc.assert(
		fc.property(pathLike, pathLike, (outdir, config) => {
			const { values, positionals } = parseArgs({
				args: workerBundleArguments(outdir, config),
				strict: true,
				allowPositionals: true,
				options: {
					"dry-run": { type: "boolean" },
					outdir: { type: "string" },
					config: { type: "string" },
				},
			});
			expect(positionals).toEqual(["deploy"]);
			expect(values).toEqual({ "dry-run": true, outdir, config });
		}),
	);
});
