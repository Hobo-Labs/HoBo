import { execFileSync } from "node:child_process";
import { resolveHoboHome } from "@hobo/core/hobo-home";
import { createSecretlessStackSecrets } from "@hobo/iac-alchemy/environments";
import * as Alchemy from "alchemy";
import {
	RELAY_STACK,
	relayAlchemyProgram,
	relayAlchemyProviders,
} from "./platform/alchemy-stack.js";
import { ownerStoreOpener } from "./platform/owner-credentials.js";

const git = (args: readonly string[], cwd?: string) =>
	execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const cwd = git(["rev-parse", "--show-toplevel"]);

export default Alchemy.Stack(
	RELAY_STACK,
	{
		providers: relayAlchemyProviders({
			cwd,
			home: resolveHoboHome(),
			open: ownerStoreOpener({ cwd, env: process.env }),
		}),
		state: Alchemy.localState(),
		secrets: createSecretlessStackSecrets([]),
	},
	relayAlchemyProgram(git(["rev-parse", "HEAD"], cwd)),
);
