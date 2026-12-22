import { runnerDiskHeadroomBytes } from "../lib/runner-job-disk-prune.mts";

const depsBuild = process.argv.includes("--deps-build");
let inodes = 0;
let bytes = runnerDiskHeadroomBytes(
	process.env.HOBO_CI_RUNNER_DISK_HEADROOM_GB,
);
if (depsBuild) {
	const { depsBuildDockerReserve } = await import(
		"#hobo/ci-gh-actions/isolated-worker/deps-build-docker-reserve"
	);
	const reserve = depsBuildDockerReserve();
	inodes = reserve.dockerDataRoot;
	bytes += reserve.dockerDataRootBytes;
}
process.stdout.write(`${inodes} ${bytes}\n`);
