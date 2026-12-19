import { spawn } from "node:child_process";
import { parseArgs } from "node:util";

declare const value: (name: string) => readonly [string, "value"];
declare const secret: (name: string) => readonly [string, "secret"];
declare const secretOption: () => Readonly<{ type: "string" }>;
declare const ownerStore: { read(name: string): Promise<string> };

export const table = [
	value("tenant"),
	secret("token-file"),
	value("allow-secret-name"),
];

export const parsed = parseArgs({
	options: {
		"token-file": secretOption(),
		"no-token": { type: "boolean" },
		tenant: { type: "string" },
	},
});

export const schema = {
	properties: {
		token: { type: "string" },
	},
};

export async function deploy(registrationToken: string): Promise<void> {
	spawn("./config.sh", ["--url", "https://example.test", "--unattended"], {
		env: { ACTIONS_RUNNER_INPUT_TOKEN: registrationToken },
	});
	spawn("./tool", ["--token-file", "-"]);
	const token = await ownerStore.read("DEPLOY_TOKEN");
	const child = spawn("deploy", ["--token-file", "-"]);
	child.stdin.end(token);
}
