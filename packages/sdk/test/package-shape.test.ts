import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

type ExportEntry = string | { types: string; default: string };
type SdkPackageManifest = {
	dependencies?: Partial<Record<string, string>>;
	peerDependencies?: Partial<Record<string, string>>;
	peerDependenciesMeta?: Partial<Record<string, { optional?: boolean }>>;
	exports?: Partial<Record<string, ExportEntry>>;
};

const manifest: SdkPackageManifest = JSON.parse(
	readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

const adapterPackages = [
	"@hobo/bindles-hono",
	"@hobo/bindles-react",
	"@hobo/bindles-wasp",
	"@hobo/bindles-convex",
] as const;

it("keeps framework adapters out of runtime dependencies", () => {
	const deps = manifest.dependencies ?? {};
	for (const name of adapterPackages)
		expect(deps, `${name} must not be a direct dependency`).not.toHaveProperty(
			name,
		);
});

it("declares each framework adapter as an optional peer", () => {
	for (const name of adapterPackages) {
		expect(manifest.peerDependencies?.[name]).toBe("workspace:*");
		expect(manifest.peerDependenciesMeta?.[name]?.optional).toBe(true);
	}
});

it("does not export adapter subpaths from the core SDK package", () => {
	const exports = Object.keys(manifest.exports ?? {});
	expect(exports.some((key) => key.startsWith("./adapters/"))).toBe(false);
});
