import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

import { z } from "zod";

import {
	bundleHoboMcp,
	isInstalledDependency,
	typescriptPackages,
} from "./build-plugin.mts";

const DesktopManifest = z.looseObject({ name: z.string() });

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const extensionRoot = path.join(repoRoot, "apps", "desktop-extension");
const fixturesSource = path.join(repoRoot, "apps/cli/fixtures/deploy");
const pluginManifest = path.join(repoRoot, "apps/agent-plugin/plugin.json");

export type ZipEntry = Readonly<{
	name: string;
	data: Uint8Array;
	executable?: boolean;
}>;

const DOS_DATE_1980_01_01 = 0x21;

export function zip(entries: readonly ZipEntry[]): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const { name, data, executable } of entries) {
		const fileName = Buffer.from(name, "utf8");
		const packed = deflateRawSync(data);
		const sum = crc32(data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(8, 8);
		local.writeUInt16LE(DOS_DATE_1980_01_01, 12);
		local.writeUInt32LE(sum, 14);
		local.writeUInt32LE(packed.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(fileName.length, 26);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(0x0314, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(8, 10);
		central.writeUInt16LE(DOS_DATE_1980_01_01, 14);
		central.writeUInt32LE(sum, 16);
		central.writeUInt32LE(packed.length, 20);
		central.writeUInt32LE(data.length, 24);
		central.writeUInt16LE(fileName.length, 28);
		central.writeUInt32LE(((executable ? 0o100755 : 0o100644) << 16) >>> 0, 38);
		central.writeUInt32LE(offset, 42);
		locals.push(local, fileName, packed);
		centrals.push(central, fileName);
		offset += local.length + fileName.length + packed.length;
	}
	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
}

export function stampedManifest(text: string, version: string): string {
	const manifest = DesktopManifest.parse(JSON.parse(text));
	return `${JSON.stringify({ ...manifest, version }, null, "\t")}\n`;
}

function filesUnder(root: string, prefix: string): ZipEntry[] {
	return readdirSync(root, { withFileTypes: true, recursive: true })
		.filter((entry) => entry.isFile())
		.map((entry) => path.join(entry.parentPath, entry.name))
		.filter((file) => !isInstalledDependency(root, file))
		.sort()
		.map((file) => ({
			name: path.posix.join(
				prefix,
				...path.relative(root, file).split(path.sep),
			),
			data: readFileSync(file),
			executable: (statSync(file).mode & 0o100) !== 0,
		}));
}

export function typescriptEntries(
	packages: typeof typescriptPackages = typescriptPackages,
): ZipEntry[] {
	return packages.flatMap(({ name, root }) =>
		filesUnder(root, path.posix.join("node_modules", name)),
	);
}

export async function buildDesktopExtensions(
	outdir = path.join(extensionRoot, "dist"),
): Promise<readonly string[]> {
	const { version } = JSON.parse(readFileSync(pluginManifest, "utf8"));
	const work = mkdtempSync(path.join(tmpdir(), "hobo-desktop-extension-"));
	try {
		const bundle = path.join(work, "hobo-mcp.mjs");
		if (!(await bundleHoboMcp(bundle)))
			throw new Error("the hobo-mcp bundle did not build");
		const shared = [
			{ name: "bin/hobo-mcp.mjs", data: readFileSync(bundle) },
			...filesUnder(fixturesSource, "fixtures/deploy"),
			...typescriptEntries(),
		];
		mkdirSync(outdir, { recursive: true });
		const manifests = path.join(extensionRoot, "manifests");
		return readdirSync(manifests)
			.filter((name) => name.endsWith(".json"))
			.sort()
			.map((name) => {
				const manifest = stampedManifest(
					readFileSync(path.join(manifests, name), "utf8"),
					version,
				);
				const out = path.join(outdir, name.replace(/\.json$/u, ".mcpb"));
				writeFileSync(
					out,
					zip([
						{ name: "manifest.json", data: Buffer.from(manifest) },
						...shared,
					]),
				);
				return out;
			});
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

if (
	process.argv[1] &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	for (const file of await buildDesktopExtensions())
		console.log(path.relative(repoRoot, file));
}
