import { UsageError } from "./errors.js";
import type { CliFlags } from "./parse.js";
import type { SecretSource } from "./secret-source.js";
import type { VerbName } from "./verbs.js";

type FlagKeyHolding<T> = {
	[Key in keyof CliFlags]-?: [NonNullable<CliFlags[Key]>] extends [T]
		? [T] extends [NonNullable<CliFlags[Key]>]
			? Key
			: never
		: never;
}[keyof CliFlags];

export type ShellOption =
	| Readonly<{
			verbs: readonly VerbName[];
			key: FlagKeyHolding<string>;
			kind: "value";
			validate?: (value: string) => void;
	  }>
	| Readonly<{
			verbs: readonly VerbName[];
			key: FlagKeyHolding<readonly string[]>;
			kind: "list";
	  }>
	| Readonly<{
			verbs: readonly VerbName[];
			key: FlagKeyHolding<SecretSource>;
			kind: "secret";
	  }>
	| Readonly<{
			verbs: readonly VerbName[];
			key: FlagKeyHolding<boolean>;
			kind: "switch";
			set?: false;
			once?: true;
	  }>;

function requireProfileName(profile: string): void {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(profile))
		throw new UsageError("Expected a devenv profile name.");
}

function requireDeploymentMode(mode: string): void {
	if (mode !== "incremental" && mode !== "complete")
		throw new UsageError('--mode must be "incremental" or "complete".');
}

export const SHELL_OPTIONS = {
	"--to": { verbs: ["up", "claim"], key: "to", kind: "value" },
	"--rollback": { verbs: ["up"], key: "rollback", kind: "switch" },
	"--target": {
		verbs: ["build", "plan", "erase", "trails"],
		key: "target",
		kind: "value",
	},
	"--check": {
		verbs: ["codegen", "stub", "collect"],
		key: "check",
		kind: "switch",
	},
	"-t": { verbs: ["new"], key: "template", kind: "value" },
	"--template": { verbs: ["new"], key: "template", kind: "value" },
	"--force": { verbs: ["new"], key: "force", kind: "switch" },
	"--hold": { verbs: ["add"], key: "hold", kind: "switch" },
	"--runtime": { verbs: ["build"], key: "runtime", kind: "value" },
	"--config": { verbs: ["broker"], key: "config", kind: "value" },
	"--policies": { verbs: ["broker"], key: "policies", kind: "value" },
	"--request": { verbs: ["broker"], key: "request", kind: "value" },
	"--init": { verbs: ["broker"], key: "init", kind: "switch" },
	"--assist": { verbs: ["doctor"], key: "assist", kind: "switch" },
	"--fix": { verbs: ["doctor"], key: "fix", kind: "switch" },
	"--offline": { verbs: ["doctor"], key: "offline", kind: "switch" },
	"--once": { verbs: ["dev", "serve"], key: "once", kind: "switch" },
	"--devenv": { verbs: ["dev"], key: "devenv", kind: "switch" },
	"--no-devenv": { verbs: ["dev"], key: "devenv", kind: "switch", set: false },
	"--devenv-profile": {
		verbs: ["dev"],
		key: "devenvProfile",
		kind: "value",
		validate: requireProfileName,
	},
	"--serve": { verbs: ["dev"], key: "serve", kind: "switch" },
	"--region": {
		verbs: ["verify", "up", "plan"],
		key: "region",
		kind: "value",
	},
	"--budget": { verbs: ["up", "plan"], key: "budgetId", kind: "value" },
	"--budget-id": { verbs: ["up", "plan"], key: "budgetId", kind: "value" },
	"--what-if": { verbs: ["up", "down"], key: "whatIf", kind: "switch" },
	"--dry-run": { verbs: ["up", "down"], key: "whatIf", kind: "switch" },
	"--preview": { verbs: ["up", "down"], key: "whatIf", kind: "switch" },
	"--recovery": { verbs: ["down"], key: "recovery", kind: "list" },
	"--delete": { verbs: ["down"], key: "delete", kind: "switch" },
	"--rotate-access": { verbs: ["up"], key: "rotateAccess", kind: "switch" },
	"--mode": {
		verbs: ["up", "plan"],
		key: "mode",
		kind: "value",
		validate: requireDeploymentMode,
	},
	"--port": { verbs: ["dev", "serve"], key: "port", kind: "value" },
	"--home": {
		verbs: [
			"doctor",
			"dev",
			"up",
			"claim",
			"login",
			"serve",
			"connection",
			"identity",
			"offer",
			"broker",
		],
		key: "home",
		kind: "value",
	},
	"--host": { verbs: ["serve"], key: "host", kind: "value" },
	"--broker": { verbs: ["up", "claim", "login"], key: "broker", kind: "value" },
	"--broker-uri": {
		verbs: ["up", "claim", "login"],
		key: "brokerUri",
		kind: "value",
	},
	"--logout": { verbs: ["login"], key: "logout", kind: "switch", once: true },
	"--relay": { verbs: ["login"], key: "relay", kind: "value" },
	"--anonymous": { verbs: ["up"], key: "anonymous", kind: "switch" },
	"--temporary": { verbs: ["up"], key: "temporary", kind: "switch" },
	"--token-file": { verbs: ["claim"], key: "tokenFile", kind: "secret" },
} as const satisfies Readonly<Record<string, ShellOption>>;

const DECLARED: ReadonlyMap<string, ShellOption> = new Map(
	Object.entries(SHELL_OPTIONS),
);

export function shellOption(
	token: string,
	verb: string | null,
): ShellOption | undefined {
	const option = DECLARED.get(token);
	return option?.verbs.some((declared) => declared === verb)
		? option
		: undefined;
}
