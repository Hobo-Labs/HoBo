import type { BigIntStats } from "node:fs";

type Identity = Pick<BigIntStats, "dev" | "ino">;

export function sameFile(
	left: Identity,
	right: Identity,
	platform: NodeJS.Platform = process.platform,
) {
	const volume = (dev: bigint) =>
		platform === "win32" ? BigInt.asUintN(32, dev) : dev;
	return left.ino === right.ino && volume(left.dev) === volume(right.dev);
}
