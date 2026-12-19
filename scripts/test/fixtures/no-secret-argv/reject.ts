import { execFile, spawn } from "node:child_process";
import { parseArgs } from "node:util";

declare const value: (name: string) => readonly [string, "value"];
declare const ownerStore: { read(name: string): Promise<string> };
declare const resolveCredential: (locator: string) => Promise<string>;

export const table = [value("api-key"), value("token-file")];

export const parsed = parseArgs({
	options: {
		password: { type: "string" },
		"webhook-secret-file": { type: "string" },
		verbose: { type: "boolean" },
	},
});

export function login(registrationToken: string): void {
	spawn("./config.sh", [
		"--url",
		"https://example.test",
		"--token",
		registrationToken,
	]);
	spawn("./tool", ["--client-secret=inline"]);
}

export async function deploy(): Promise<void> {
	const token = await ownerStore.read("DEPLOY_TOKEN");
	execFile("deploy", ["--auth", token]);
	spawn("deploy", [`--key=${await resolveCredential("owner://DEPLOY_KEY")}`]);
}
