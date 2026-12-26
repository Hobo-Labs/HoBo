import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPOSITORY = "https://github.com/Hobo-Labs/HoBo.git";
const REVISION = /^[0-9a-f]{40}$/u;
const PUBLIC_REMOTE =
	/^(?:https:\/\/(?:[^\s/@]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)hobo-labs\/hobo(?:\.git)?\/?$/iu;

function git(...args: readonly string[]): string {
	return execFileSync("git", args, {
		cwd: fileURLToPath(new URL("..", import.meta.url)),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	}).trim();
}

export function publishedRevision(run: typeof git = git): string | undefined {
	try {
		const published = run("remote")
			.split("\n")
			.some(
				(remote) =>
					remote !== "" &&
					PUBLIC_REMOTE.test(run("remote", "get-url", remote)) &&
					run(
						"for-each-ref",
						"--contains",
						"HEAD",
						`refs/remotes/${remote}`,
					) !== "",
			);
		return published ? run("rev-parse", "HEAD") : undefined;
	} catch {
		return undefined;
	}
}

export function serverSetup(revision: string, run: typeof git = git): string {
	if (!REVISION.test(revision))
		throw new Error("The server setup needs a full Git commit ID.");
	const hostSetup = run("show", `${revision}:./host-setup.sh`);
	return `#!/bin/bash
set -euo pipefail
export HOME=/root
umask 022
state=/var/lib/hobo-nod
install -d -m 0755 "$state"
exec > >(tee -a "$state/setup.log") 2>&1
trap 'echo "Nod server setup failed. See $state/setup.log." | tee "$state/failed"' ERR
rm -f "$state/failed"
cat > "$state/host-setup.sh" <<'NOD_HOST_SETUP'
${hostSetup}
NOD_HOST_SETUP
bash "$state/host-setup.sh"
checkout=/opt/hobo
if [ ! -d "$checkout/.git" ]; then git init -q "$checkout"; fi
cd "$checkout"
git fetch -q --depth 1 ${REPOSITORY} ${revision}
git checkout -q --detach ${revision}
git submodule update -q --init --depth 1
export CI=true
pnpm --filter hobo-design --filter '@hobo/example-nod...' --filter '@hobo/cli...' install --frozen-lockfile --ignore-scripts
pnpm exec turbo run build --filter=@hobo/example-nod --filter=@hobo/cli
chmod +x apps/cli/dist/bin/hobo-launcher.js
ln -sfn "$checkout/apps/cli/dist/bin/hobo-launcher.js" /usr/local/bin/hobo
hobo --help >/dev/null
echo ${revision} > "$state/ready"
echo "Nod server setup finished. Continue in $checkout/examples/nod."
`;
}
