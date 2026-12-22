import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { REPO_ROOT } from "./support/pins-support.ts";

it("reuses locked tools across workspaces, sidecar changes and reversions", {
	skip: process.platform !== "linux",
}, (t) => {
	const root = mkdtempSync(join(tmpdir(), "hobo profile-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const dir of ["scripts/dev", "bin", "app", ".mise/locks/alpha"])
		mkdirSync(join(root, dir), { recursive: true });
	const script = join(root, "scripts/dev/nix-tools.sh");
	copyFileSync(join(REPO_ROOT, "scripts/dev/nix-tools.sh"), script);
	writeFileSync(join(root, "mise.toml"), "[tools]\n");
	writeFileSync(join(root, "mise.lock"), "[[tools.alpha]]\n[[tools.beta]]\n");
	const sidecar = join(root, ".mise/locks/alpha/pin");
	writeFileSync(sidecar, "a");
	const shim = (name: string, body: string) =>
		writeFileSync(join(root, "bin", name), `#!/bin/bash\nset -eu\n${body}\n`, {
			mode: 0o755,
		});
	shim(
		"mise",
		`case $1 in
 install) test "$2" = --locked ;;
 where) echo "$PWD/bin" ;;
 which) echo "$PWD/bin/$2" ;;
 *) exit 1 ;;
 esac`,
	);
	shim("nix", 'echo "$6" >> imports; echo "$PWD/bin"');
	shim("nix-store", 'ln -s "$4" "$3"');
	shim("alpha", "pwd");
	shim("beta", "pwd");
	const run = (...args: string[]) =>
		execFileSync("bash", [script, ...args], {
			cwd: join(root, "app"),
			encoding: "utf8",
			env: {
				PATH: `${join(root, "bin")}:/usr/bin:/bin`,
				XDG_CACHE_HOME: join(root, "cache"),
			},
		}).trim();
	const first = run();
	assert.equal(run("alpha"), join(root, "app"));
	writeFileSync(sidecar, "b");
	assert.notEqual(run(), first);
	writeFileSync(sidecar, "a");
	assert.equal(run(), first);
	assert.equal(
		readFileSync(join(root, "imports"), "utf8"),
		"alpha\nbeta\nalpha\n",
	);
});
