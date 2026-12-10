import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

test("Cursor bootstrap distinguishes image setup from a mounted bot store", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-cursor-bootstrap-"));
	try {
		const store = join(root, "bot");
		const bootstrap = join(store, "t3-babysit", "bootstrap.sh");
		const bin = join(root, "bin");
		await mkdir(bin, { recursive: true });
		await mkdir(join(root, "scripts/dev"), { recursive: true });
		await mkdir(join(root, ".github/actions/install-sjq"), { recursive: true });
		await writeFile(
			join(root, "scripts/dev/bootstrap.sh"),
			"#!/bin/bash\nexit 0\n",
		);
		await writeFile(
			join(root, ".github/actions/install-sjq/install-pinned-sjq.sh"),
			"#!/bin/bash\nexit 0\n",
		);
		for (const command of ["pnpm", "grok"]) {
			const file = join(bin, command);
			await writeFile(file, "#!/bin/bash\nexit 0\n");
			await chmod(file, 0o755);
		}
		const source = await readFile(
			new URL("../../.cursor/install.sh", import.meta.url),
			"utf8",
		);
		const original = "T3_STORE=/cursor/stores/bot";
		assert.equal(source.split(original).length, 2);
		const installer = join(root, "install.sh");
		await writeFile(
			installer,
			source.replace(original, `T3_STORE=${JSON.stringify(store)}`),
		);
		const run = () =>
			spawnSync("bash", [installer], {
				cwd: root,
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
				},
			});
		let result = run();
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stderr, /bot store is not mounted/);
		await mkdir(join(store, "t3-babysit"), { recursive: true });
		result = run();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /missing or not executable/);
		await writeFile(bootstrap, "#!/bin/bash\nexit 1\n");
		await chmod(bootstrap, 0o644);
		result = run();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /missing or not executable/);
		await chmod(bootstrap, 0o755);
		result = run();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /bootstrap failed/);
		await writeFile(bootstrap, "#!/bin/bash\nprintf 'bootstrap-ok\\n'\n");
		result = run();
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /bootstrap-ok/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
