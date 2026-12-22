import { depsBuildDockerReserve } from "#hobo/ci-gh-actions/isolated-worker/deps-build-docker-reserve";

const reserve = depsBuildDockerReserve();
process.stdout.write(
	`${reserve.dockerDataRoot} ${reserve.dockerDataRootBytes}\n`,
);
