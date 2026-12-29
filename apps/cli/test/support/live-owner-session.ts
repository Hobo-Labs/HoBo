import type { OwnerChannel } from "@hobo/ci-cli";
import { machineRunner, whichOnPath } from "@hobo/ci-cli";
import { afterAll } from "vitest";

import {
	createOwnerStoreSessions,
	OWNER_CREDENTIAL_SCHEME,
	ownerChannelSignIn,
} from "../../src/owner-store-session.js";

export const OWNER_SESSION_PRECONDITION =
	"run HoBo MCP's choose_secret_store first";

export function ownerEntry(name: string): string {
	return `${OWNER_CREDENTIAL_SCHEME}${name}`;
}

const owner: OwnerChannel = {
	async openUrl(url, message) {
		process.stderr.write(`${message}\n${url}\n`);
	},
	async captureSecret() {
		return undefined;
	},
	holds() {
		return false;
	},
};

export async function establishLiveOwnerSession(family: "ci" | "cd" = "cd") {
	const sessions = createOwnerStoreSessions({
		signIn: ownerChannelSignIn({
			owner,
			deps: {
				runCommand: machineRunner(),
				which: (bin) => whichOnPath(bin),
			},
		}),
		useCiStore: () => family === "ci",
	});
	const cwd = process.cwd();
	const established = await sessions.establish(cwd, family);
	afterAll(() => sessions.close());
	const credentials = sessions.credentials(cwd, family);
	return {
		established: established.status === "established",
		async resolve(ref: string, scope: string): Promise<string> {
			return (await credentials.resolve(ref, scope)).token ?? "";
		},
	};
}
