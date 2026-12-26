export const RIVETKIT_PIN = {
	packageName: "rivetkit",
	version: "3.1.4",
	license: "Apache-2.0",
	enginesNode: "^22.20.0 || >=24.5.0",
	integrity:
		"sha512-ri7WHfX+Hs+umH2RbLvGGi+TRx2OEC+H8o2xmCxj4hAM8DR39fBdVQyo4KwTCa6L6cogPAtVDyEHWUlbSsAXYQ==",
	checkedAt: "2026-12-25",
	source: "https://registry.npmjs.org/rivetkit/3.1.4",
} as const;

export const RIVET_ENGINE_PIN = {
	image: "rivetdev/engine",
	tag: "3.1.4",
	indexDigest:
		"sha256:7bb3bc28f1c7e3f3236940bb425ce3c5f8ac71cd6bb97def41db7d3de8230879",
	checkedAt: "2026-12-25",
	source: "https://hub.docker.com/v2/repositories/rivetdev/engine/tags/3.1.4",
} as const;

export function rivetEngineImageRef(): string {
	return `${RIVET_ENGINE_PIN.image}:${RIVET_ENGINE_PIN.tag}@${RIVET_ENGINE_PIN.indexDigest}`;
}
