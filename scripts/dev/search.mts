import { spawnSync } from "node:child_process";

const forwarded = process.argv.slice(2);
for (const tool of ["tgrep", "rg"]) {
	const result = spawnSync(tool, forwarded, { stdio: "inherit" });
	if (result.error && "code" in result.error && result.error.code === "ENOENT")
		continue;
	if (result.error) {
		console.error(`search: failed to run ${tool}: ${result.error.message}`);
		process.exit(127);
	}
	process.exit(result.status ?? 1);
}
console.error("search: neither tgrep nor rg is installed.");
process.exit(127);
