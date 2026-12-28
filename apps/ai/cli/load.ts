import { type Credentials, settings } from "../config/index.js";

interface Sessions {
	establish(cwd: string, family: "cd"): Promise<{ status: string }>;
	credentials(cwd: string, family: "cd"): Credentials;
	close(): Promise<void>;
}

export async function load(
	cwd: string,
	env: NodeJS.ProcessEnv,
	sessions: Sessions,
) {
	try {
		const state = await sessions.establish(cwd, "cd");
		if (state.status !== "established")
			throw new Error(
				"Connect the HoBo owner store before starting the AI gateway.",
			);
		return await settings(env, sessions.credentials(cwd, "cd"));
	} finally {
		await sessions.close();
	}
}
