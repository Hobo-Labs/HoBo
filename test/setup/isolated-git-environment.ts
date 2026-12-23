import { gitEnvironment } from "../../scripts/lib/pins-git-core.ts";

const isolated = gitEnvironment();
for (const name of Object.keys(process.env)) {
	if (!(name in isolated)) delete process.env[name];
}
