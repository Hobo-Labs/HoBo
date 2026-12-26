import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

const root = join(import.meta.dirname, "../..");

function sjqPinLines(path: string): string {
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line.trim().startsWith("sjq-"))
		.map((line) => line.trim())
		.join("\n");
}

describe("sjq release pins", () => {
	it("keeps install-sjq/pins.env aligned with .github/action-pins.env", () => {
		const actionPins = join(root, ".github/action-pins.env");
		const compositePins = join(root, ".github/actions/install-sjq/pins.env");
		assert.equal(sjqPinLines(compositePins), sjqPinLines(actionPins));
	});
});

describe("sjq download", () => {
	it("tries again after the connection is reset", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-sjq-download-"));
		let requests = 0;
		const server = createServer((request, response) => {
			requests += 1;
			if (requests === 1) request.socket.resetAndDestroy();
			else response.end(archive);
		});
		const name = `sjq-linux-${process.arch === "arm64" ? "aarch64" : "x86_64"}`;
		mkdirSync(join(dir, name));
		writeFileSync(join(dir, name, "sjq"), "#!/bin/sh\necho installed\n");
		spawnSync("tar", ["-czf", "archive.tar.gz", name], { cwd: dir });
		const archive = readFileSync(join(dir, "archive.tar.gz"));
		const digest = createHash("sha256").update(archive).digest("hex");
		const pins = join(dir, "pins.env");
		writeFileSync(
			pins,
			`sjq-version=0.0.0\nsjq-linux-x64-sha256=${digest}\nsjq-linux-arm64-sha256=${digest}\n`,
		);
		try {
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const { port } = server.address() as AddressInfo;
			const curl = spawnSync("sh", ["-c", "command -v curl"], {
				encoding: "utf8",
			}).stdout.trim();
			const bin = join(dir, "bin");
			mkdirSync(bin);
			writeFileSync(
				join(bin, "curl"),
				`#!/bin/bash\nexec "${curl}" --noproxy '*' "\${@/#https:\\/\\/github.com/http://127.0.0.1:${port}}"\n`,
				{ mode: 0o755 },
			);
			await promisify(execFile)(
				"bash",
				[join(root, ".github/actions/install-sjq/install-pinned-sjq.sh")],
				{
					env: {
						...process.env,
						PATH: `${bin}:${process.env.PATH}`,
						PINS_FILE: pins,
						INSTALL_DEST: join(dir, "installed"),
					},
				},
			);
			assert.equal(requests, 2);
			assert.equal(
				spawnSync(join(dir, "installed/sjq"), { encoding: "utf8" }).stdout,
				"installed\n",
			);
		} finally {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("Git safety hook", () => {
	const hook = join(
		root,
		".agents/skills/git-guardrails-claude-code/scripts/block-dangerous-git.sh",
	);
	const input = (command: string) =>
		JSON.stringify({ tool_input: { command } });

	it("blocks dangerous commands and accepts inspected safe commands", () => {
		for (const [command, status] of [
			["git push --force", 2],
			["git status", 0],
		] as const) {
			const result = spawnSync("bash", [hook], {
				input: input(command),
				encoding: "utf8",
			});
			assert.equal(result.status, status, result.stderr);
		}
	});

	it("fails closed when the parser fails or the input has no command", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-sjq-hook-"));
		try {
			const fake = join(dir, "sjq");
			writeFileSync(fake, "#!/bin/sh\nexit 127\n");
			chmodSync(fake, 0o755);
			const unavailable = spawnSync("bash", [hook], {
				input: input("git push --force"),
				encoding: "utf8",
				env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
			});
			assert.equal(unavailable.status, 2);
			const invalid = spawnSync("bash", [hook], {
				input: "{}",
				encoding: "utf8",
			});
			assert.equal(invalid.status, 2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
