import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { Bin, _overrideCLIChecksumsURL, _overrideCLIURL } = await import(
	new URL("provisioning/bin.js", import.meta.resolve("@dagger.io/dagger")).href
);

const name = "dagger.tar.gz";
let dir: string;
let server: Server;

async function serve(archive: Buffer, checksum: string) {
	server = createServer((request, response) =>
		response.end(
			request.url === `/${name}` ? archive : `${checksum}  ${name}\n`,
		),
	);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	_overrideCLIURL(`http://127.0.0.1:${port}/${name}`);
	_overrideCLIChecksumsURL(`http://127.0.0.1:${port}/checksums.txt`);
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "hobo-dagger-cli-"));
	vi.stubEnv("XDG_CACHE_HOME", join(dir, "cache"));
});

afterEach(() => {
	server.close();
	_overrideCLIURL("");
	_overrideCLIChecksumsURL("");
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

it.runIf(process.platform === "linux")(
	"the SDK unpacks the engine CLI it downloads",
	async () => {
		writeFileSync(join(dir, "dagger"), "engine cli");
		execFileSync("tar", ["-czf", name, "dagger"], { cwd: dir });
		const archive = readFileSync(join(dir, name));
		await serve(archive, createHash("sha256").update(archive).digest("hex"));
		const path = await new Bin(undefined, "0.0.0").downloadCLI();
		expect(readFileSync(path, "utf8")).toBe("engine cli");
	},
);

it.runIf(process.platform === "linux")(
	"the SDK checks the archive before it unpacks it",
	async () => {
		await serve(Buffer.from("not an archive"), "0".repeat(64));
		await expect(new Bin(undefined, "0.0.0").downloadCLI()).rejects.toThrow(
			/checksum mismatch/u,
		);
	},
);
