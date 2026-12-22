export function runnerFixtureLabel(provider: string) {
	switch (provider) {
		case "local":
			return "hobo-local-host";
		case "blacksmith":
			return "blacksmith-2vcpu-ubuntu-2404";
		case "depot":
			return "depot-ubuntu-24.04";
		case "warpbuild":
			return "warp-ubuntu-latest-x64-2x";
		default:
			return "ubuntu-24.04";
	}
}
