import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, inflateRawSync } from "node:zlib";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
	stampedManifest,
	typescriptEntries,
	zip,
} from "../agent/build-desktop-extensions.mts";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

const Manifest = z.object({
	name: z.string(),
	version: z.string(),
	server: z.object({
		entry_point: z.literal("bin/hobo-mcp.mjs"),
		mcp_config: z.object({
			command: z.literal("node"),
			args: z.array(z.string()),
			env: z.record(z.string(), z.string()).optional(),
		}),
	}),
	user_config: z.record(
		z.string(),
		z.object({
			type: z.string(),
			sensitive: z.boolean().optional(),
			default: z.string().optional(),
		}),
	),
});

function manifest(name: string) {
	return Manifest.parse(
		JSON.parse(
			readFileSync(
				path.join(repoRoot, "apps/desktop-extension/manifests", `${name}.json`),
				"utf8",
			),
		),
	);
}

function unzip(archive: Buffer): ReadonlyMap<string, Buffer> {
	const end = archive.length - 22;
	expect(archive.readUInt32LE(end)).toBe(0x06054b50);
	const files = new Map<string, Buffer>();
	let at = archive.readUInt32LE(end + 16);
	for (let index = 0; index < archive.readUInt16LE(end + 10); index += 1) {
		expect(archive.readUInt32LE(at)).toBe(0x02014b50);
		const nameLength = archive.readUInt16LE(at + 28);
		const name = archive.toString("utf8", at + 46, at + 46 + nameLength);
		const local = archive.readUInt32LE(at + 42);
		const start = local + 30 + archive.readUInt16LE(local + 26);
		const data = inflateRawSync(
			archive.subarray(start, start + archive.readUInt32LE(at + 20)),
		);
		expect(crc32(data)).toBe(archive.readUInt32LE(at + 16));
		files.set(name, data);
		at += 46 + nameLength;
	}
	return files;
}

describe("Claude Desktop extensions", () => {
	it("packs entries into a zip that reads back byte for byte", () => {
		const entries = [
			{ name: "manifest.json", data: Buffer.from('{"name":"hobo"}\n') },
			{ name: "bin/hobo-mcp.mjs", data: Buffer.from("x".repeat(4096)) },
		];
		const files = unzip(zip(entries));
		expect([...files.keys()]).toEqual(["manifest.json", "bin/hobo-mcp.mjs"]);
		for (const { name, data } of entries)
			expect(files.get(name)?.equals(data)).toBe(true);
	});

	it("keeps the executable bit of a packed binary", () => {
		const archive = zip([
			{ name: "tsc", data: Buffer.from("x"), executable: true },
			{ name: "package.json", data: Buffer.from("{}") },
		]);
		const modes = new Map<string, number>();
		let at = archive.readUInt32LE(archive.length - 6);
		while (archive.readUInt32LE(at) === 0x02014b50) {
			const end = at + 46 + archive.readUInt16LE(at + 28);
			modes.set(
				archive.toString("utf8", at + 46, end),
				archive.readUInt32LE(at + 38) >>> 16,
			);
			at = end;
		}
		expect([...modes]).toEqual([
			["tsc", 0o100755],
			["package.json", 0o100644],
		]);
	});

	it("packs the typescript package without the commands its install adds", () => {
		const root = mkdtempSync(path.join(tmpdir(), "hobo-typescript-"));
		try {
			mkdirSync(path.join(root, "lib"));
			mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
			writeFileSync(path.join(root, "lib/version.cjs"), "");
			writeFileSync(path.join(root, "node_modules/.bin/tsc"), "#!/bin/sh\n");
			expect(
				typescriptEntries([{ name: "typescript", root }]).map(
					({ name }) => name,
				),
			).toEqual(["node_modules/typescript/lib/version.cjs"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("stamps the release version and keeps the rest of the manifest", () => {
		const stamped = Manifest.parse(
			JSON.parse(
				stampedManifest(
					readFileSync(
						path.join(repoRoot, "apps/desktop-extension/manifests/hobo.json"),
						"utf8",
					),
					"0.0.0-alpha.7",
				),
			),
		);
		expect(stamped).toEqual({ ...manifest("hobo"), version: "0.0.0-alpha.7" });
	});

	it("refuses a manifest that is not a JSON object", () => {
		expect(() => stampedManifest("[]", "0.0.0-alpha.7")).toThrow();
	});

	it("starts the monitor on the folder the person picks", () => {
		const monitor = manifest("hobo-monitor");
		expect(monitor.name).toBe("hobo-monitor");
		expect(monitor.server.mcp_config.args).toEqual([
			"${__dirname}/bin/hobo-mcp.mjs",
			"--monitor",
			"${user_config.project}",
		]);
		expect(monitor.user_config.project?.type).toBe("directory");
		expect(monitor.server.mcp_config.env).toBeUndefined();
	});

	it("keeps the OpenSesame passphrase in Claude's keychain, off by default", () => {
		const hobo = manifest("hobo");
		expect(hobo.user_config.store_password?.sensitive).toBe(true);
		expect(hobo.user_config.credentials?.default).toBe("");
		expect(hobo.server.mcp_config.env).toEqual({
			HOBO_MCP_HANDSHAKE: "${user_config.credentials}",
			OPENSESAME_STORE_PASSWORD: "${user_config.store_password}",
		});
	});
});
