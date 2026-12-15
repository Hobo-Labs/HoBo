import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { nodBuildPlan, nodServerRequirements } from "@hobo/manifest-recipes";
import { NodError, type NodRunner } from "./nod-local.js";

const rules = "src/providers/docker/workspace-network.sh";
const digest =
	"8d11dc3239845bb6fb7605d3b0e53fb19b96b5e769712f7ae57fe44fb6f7ca1e";

export async function nodFirewall(
	run: NodRunner,
	root: string,
	saved: string | null,
) {
	if (
		!saved &&
		(await run("docker", ["info", "--format", "{{.Driver}}"])) !== "vfs"
	)
		return null;
	if (
		createHash("sha256")
			.update(await readFile(join(root, rules)))
			.digest("hex") !== digest
	)
		throw new NodError(
			"The Nod workspace firewall rules changed. Check the pinned checkout.",
		);
	const { revision } = nodBuildPlan();
	const tag = `nod-firewall:${revision}`;
	const receipt = join(root, "..", "firewall.id");
	if (!saved) {
		const file = `FROM ${nodServerRequirements().services.runtime.image}
RUN apt-get update && apt-get install -y --no-install-recommends iptables && rm -rf /var/lib/apt/lists/*
COPY --chmod=555 ${rules} /usr/local/bin/nod-workspace-network
`;
		await run(
			"docker",
			[
				"build",
				"--quiet",
				"--platform",
				"linux/amd64",
				"--label",
				`org.opencontainers.image.revision=${revision}`,
				"--tag",
				tag,
				"--iidfile",
				receipt,
				"--file",
				"-",
				root,
			],
			file,
		);
	}
	const id = saved ?? (await readFile(receipt, "utf8")).trim();
	const info = await run("docker", [
		"image",
		"inspect",
		"--format",
		'{{.Id}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}',
		tag,
	]);
	if (
		!/^sha256:[0-9a-f]{64}$/u.test(id) ||
		info !== `${id} linux/amd64 ${revision}`
	)
		throw new NodError(
			"Restore the recorded Nod firewall image before starting.",
		);
	return id;
}
