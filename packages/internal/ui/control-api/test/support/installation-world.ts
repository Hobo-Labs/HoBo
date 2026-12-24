import type {
	ApplicationInstallation,
	ApplicationInstaller,
} from "../../src/index.js";
import { openApplicationWorld } from "./application-world.js";

const labels = ["Download and build Assistant", "Start Assistant"];

export async function openInstallationWorld(
	options: Pick<
		NonNullable<Parameters<typeof openApplicationWorld>[0]>,
		"code" | "viewer"
	> = {},
) {
	const install = {
		deployments: 0,
		requests: 0,
		state: "ready" as ApplicationInstallation["state"],
		next: "Check what the install does, then start it.",
		step: 0,
	};
	const progress = async (): Promise<ApplicationInstallation> => ({
		name: "Assistant",
		state: install.state,
		terms: ["It downloads 1.3 GB.", "Only this computer can open it."],
		charges: "None. HoBo reserves and bills nothing.",
		next: install.next,
		steps: labels.map((label, step) => ({
			label,
			state:
				install.state === "installed" || step < install.step
					? "done"
					: step === install.step && install.state === "running"
						? "current"
						: step === install.step && install.state === "failed"
							? "failed"
							: "waiting",
		})),
	});
	const installer: ApplicationInstaller = {
		progress,
		async install() {
			install.requests++;
			if (install.state !== "running" && install.state !== "installed") {
				install.deployments ||= 1;
				install.state = "running";
				install.next = "Keep the HoBo command running.";
			}
			return progress();
		},
	};
	return {
		...(await openApplicationWorld({ ...options, installer })),
		install,
	};
}
