import { fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { text } from "node:stream/consumers";

export const localInstallation = {
	name: "Nod",
	terms: [
		"The first install downloads about 1.3 GB for the model, plus the base images, and builds three images. It needs 50 GB of free disk.",
		"Nod runs in containers on this computer. One small service can use Docker on this computer, so use a computer you control.",
		"Only this computer can open Nod, unless you gave it a public address. Its browser and workspace have no internet access.",
		"The model runs on your processor. No model account is needed, and a first reply can take several minutes.",
	],
	async prepare(
		{
			hoboHome,
			signal,
		}: { readonly hoboHome: string; readonly signal: AbortSignal },
		script = join(import.meta.dirname, "../prepare.mts"),
	) {
		const child = fork(script, ["--approve-local", `--home=${hoboHome}`], {
			execArgv: [],
			signal,
			stdio: ["ignore", "inherit", "pipe", "ipc"],
		});
		const { stderr } = child;
		if (!stderr) throw new Error("Preparation has no error output.");
		stderr.pipe(process.stderr, { end: false });
		const [[status], errors] = await Promise.all([
			once(child, "close"),
			text(stderr),
		]);
		if (status !== 0)
			throw new Error(
				errors.split("\n").find((line) => line.trim()) ??
					"Preparation stopped before it finished.",
			);
	},
};
