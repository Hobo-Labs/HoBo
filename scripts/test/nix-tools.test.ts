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
	const lock = join(root, "mise.lock");
	const pins = "[[tools.alpha]]\n[[tools.beta]]\n[[tools.beta]]\n";
	writeFileSync(lock, pins);
	const sidecar = join(root, ".mise/locks/alpha/pin");
	writeFileSync(sidecar, "a");
	const shim = (name: string, body: string) =>
		writeFileSync(join(root, "bin", name), `#!/bin/bash\nset -eu\n${body}\n`, {
			mode: 0o755,
		});
	shim(
		"mise",
		`echo "$@" >> calls
 case $1 in
 install) test "$2" = --locked && test ! -e reject-lock ;;
 where) echo "$PWD/bin" ;;
 which) if [[ $2 == alpha && -e new-bin ]]; then echo "$PWD/bin/alternate"; else echo "$PWD/bin/$2"; fi ;;
 *) exit 1 ;;
 esac`,
	);
	shim("nix", 'echo "$6" >> imports; echo "$PWD/bin"');
	shim("nix-store", 'ln -s "$4" "$3"');
	shim("alpha", "pwd");
	shim("alternate", "echo updated");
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
	const calls = join(root, "calls");
	writeFileSync(calls, "");
	assert.equal(run("alpha"), join(root, "app"));
	assert.equal(readFileSync(calls, "utf8"), "");
	writeFileSync(sidecar, "b");
	assert.notEqual(run(), first);
	writeFileSync(sidecar, "a");
	assert.equal(run(), first);
	assert.equal(
		readFileSync(calls, "utf8"),
		"install --locked\nwhere alpha\nwhich alpha\n",
	);
	assert.equal(
		readFileSync(join(root, "imports"), "utf8"),
		"alpha\nbeta\nalpha\n",
	);
	writeFileSync(calls, "");
	writeFileSync(lock, `${pins}version = "2"\n`);
	run();
	assert.equal(
		readFileSync(calls, "utf8"),
		"install --locked\nwhere beta\nwhich beta\n",
	);
	writeFileSync(
		join(root, "mise.toml"),
		'[tools]\nalpha = { version = "1", bin_path = "alternate" }\n',
	);
	writeFileSync(join(root, "reject-lock"), "");
	assert.throws(() => run());
	rmSync(join(root, "reject-lock"));
	writeFileSync(join(root, "new-bin"), "");
	assert.equal(run("alpha"), "updated");
});
