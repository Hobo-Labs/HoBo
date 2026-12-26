export interface Verb {
	readonly name: string;
	readonly role: string;
	readonly summary: string;
	readonly usage?: readonly string[];
	readonly examples?: readonly string[];
}

const ISOLATION_CLASSES =
	"production|staging|development|preview|ephemeral|local-dev";

const VERBS = [
	{
		name: "up",
		role: "lifecycle",
		summary: "Realize the current object graph",
	},
	{ name: "down", role: "lifecycle", summary: "Tear down what up realized" },
	{ name: "dev", role: "local loop", summary: "Run against runtime-local" },
	{
		name: "new",
		role: "local loop",
		summary: "Scaffold a runnable SDK program",
	},
	{
		name: "login",
		role: "identity",
		summary: "Obtain a dev SVID through OIDC",
	},
	{
		name: "connection",
		role: "identity",
		summary:
			"Manage durable Connections (create/authorize/list/get/revoke/rotate)",
		usage: [
			"hobo connection list [global flags] [--provider <id>] [--status <status>] [--subject <id>]",
			"hobo connection create <provider> [--alias <alias>] [--scopes <scope,...>] [--flow <flow>] [--station <id>]",
			"hobo connection authorize <id-or-alias> [--scopes <scope,...>] [--installation-id <id>]",
			"hobo connection revoke <id-or-alias> [--reason <reason>]",
			"hobo connection get|rotate <id-or-alias>",
			"hobo connection <subcommand> [--tenant <id>] [--home <path>]",
		],
		examples: [
			"hobo connection list --provider asana",
			"hobo connection create asana --alias work --scopes tasks:read,tasks:write",
		],
	},
	{
		name: "identity",
		role: "identity",
		summary:
			"Inspect migration identity (status/inspect) or manage auth.md agents (agent discover/register/status/claim/poll/token/rotate/revoke)",
	},
	{
		name: "trails",
		role: "read-only",
		summary:
			"Observe Trails status/plan/inspect (continuous migration; identity hands-off)",
		usage: [
			"hobo trails [status|plan] [global flags] [--target <target>] [--tenant <id>]",
			"hobo trails inspect [trail-id] [--tenant <id>]",
		],
		examples: [
			"hobo trails status",
			"hobo trails plan --target local-dev",
			"hobo trails inspect app.checkout.migrate",
		],
	},
	{
		name: "access",
		role: "identity",
		summary:
			"Request elevated/cross-env access or break-glass (short-lived capability; audited)",
		usage: [
			"hobo access [status] [global flags] [--tenant <id>]",
			`hobo access request <${ISOLATION_CLASSES}> [--reason <text>] [--from <isolation-class>]`,
			`hobo access break-glass <${ISOLATION_CLASSES}> [--reason <text>] [--approver <id>]`,
			"hobo access operate <request-json>",
			"hobo access request|break-glass [--env <isolation-class>] [--duration <n>[s|m|h]] [--subject <id>] [--actor <id>] [--tenant <id>]",
		],
		examples: [
			"hobo access status",
			"hobo access request staging",
			"hobo access request production --reason 'incident 42' --duration 30m",
		],
	},
	{
		name: "feature",
		role: "delivery",
		summary:
			"OpenFeature flags / canary / experiment status (list|eval|set|kill)",
		usage: [
			"hobo feature [list|status]",
			"hobo feature eval <key> [--tenant <id>] [--subject <id>] [--env <env>]",
			"hobo feature set <key> [--state ENABLED|DISABLED] [--percent <0-100>]",
			"hobo feature kill <key> [--actor <id>]",
			"hobo feature canary status",
			"hobo feature experiment status",
		],
		examples: [
			"hobo feature list",
			"hobo feature eval example-feature",
			"hobo feature set example-feature --percent 25",
			"hobo feature canary status",
		],
	},
	{
		name: "ci",
		role: "delivery",
		summary:
			"Connect a repository and inspect CI runs (connect/list/inspect); up/down/plan/status converge the CI project",
	},
	{
		name: "cd",
		role: "delivery",
		summary:
			"Move builds between environments (status/promote/rollback/logs) and converge the CD project (up/down/plan)",
	},
	{
		name: "fleet",
		role: "control plane",
		summary:
			"Enroll devices and run fleet work (login/enroll/run/status/member/fleet/connect/submit/audit/ops)",
		usage: [
			"hobo fleet login [--provider <id>] [--device] [--tenant <id>]",
			"hobo fleet logout",
			"hobo fleet enroll (--token-file <path|-> | --oidc <path|-> | --fleet <id>) [--name <n>] [--display-name <n>] [--class personal|dedicated|ephemeral] [--role executor|dispatcher|observer|reconciler|junction]... [--region <r>] [--provider <id>] [--device]",
			"hobo fleet run [--fleets <a,b>]",
			"hobo fleet service install|uninstall|status",
			"hobo fleet status [--fleet <id>]",
			"hobo fleet doctor",
			"hobo fleet token create --fleet <id> [--name <n>] [--display-name <n>] [--class <c>] [--role <r>]... [--ttl <seconds>] | list | revoke <hash>",
			"hobo fleet member list [--fleet <id>] | show <id> | declare --fleet <id> --kind backend|target --name <n> ... | approve|accept|reject|suspend|resume|unlock|revoke <id> [--reason <r>] [--fleets <a,b>] | assign <id> --fleet <id> --name <n> [--role <r>]... | rotate",
			"hobo fleet fleet list | show <id> | apply <policy.json> | verdict <id> --label <label>",
			"hobo fleet connect <member> --order <id> [--forward <local>:<remote>]",
			"hobo fleet cp <member>:<sha256:hex> <path> --order <id>",
			"hobo fleet submit --fleet <id> --image <ref> --digest <sha256:hex> [--egress <host>]... [--ttl <seconds>] -- <args>",
			"hobo fleet work show|logs <submission>",
			"hobo fleet audit verify [--trust <file>] [--journal <file>] | export [--out <file>]",
			"hobo fleet leave",
			"hobo fleet ops provision [--replicas 1|3] | ceremony | rotate-key <key> | backup <archive> | restore <archive>  --config <path>",
		],
		examples: [
			"hobo fleet doctor",
			"hobo fleet status",
			"hobo fleet login --device",
		],
	},
	{
		name: "incident",
		role: "delivery",
		summary: "CD failure disposition: A2H handoff or sandboxed self-heal",
		usage: [
			"hobo incident [status] [--camp <a,b>] [--format json|text] [--simulate] [--yard <file,...>]",
			"hobo incident open --camp <camp> --signal slo-burn|apply-failed|verification-failed [--reason <text>]",
		],
		examples: [
			"hobo incident status --simulate",
			"hobo incident open --camp staging --signal slo-burn --simulate",
		],
	},
	{
		name: "claim",
		role: "identity",
		summary: "Bind an anonymous deployment to an account",
		usage: [
			"hobo claim <account> [global flags] [--home <path>]",
			"hobo claim --to <account>",
			"hobo claim <account> --broker <uri> --token-file <path|->",
			"hobo claim status",
			"hobo claim open|finalize <item>",
		],
		examples: [
			"hobo claim status",
			"hobo claim acme",
			"hobo claim acme --broker https://broker.example --token-file -",
		],
	},
	{
		name: "recipes",
		role: "read-only",
		summary: "List and inspect deployment recipes and their claim terms",
		usage: [
			"hobo recipes [list] [global flags]",
			"hobo recipes show <recipe-id>",
		],
		examples: [
			"hobo recipes list",
			"hobo recipes show recipe.cloudflare-neon.portable-sql-api/v1",
		],
	},
	{
		name: "offer",
		role: "identity",
		summary:
			"Compile a deployment offer, then accept or decline those exact terms",
		usage: [
			"hobo offer <recipe-id> [global flags] [--at <epoch-ms>] [--home <path>]",
			"hobo offer accept <recipe-id> --at <epoch-ms> --digest <sha256> [--consent <name,...>]",
			"hobo offer decline <recipe-id> --at <epoch-ms> --digest <sha256>",
			"hobo offer withdraw",
			"hobo offer status",
		],
		examples: [
			"hobo offer recipe.cloudflare-neon.portable-sql-api/v1",
			"hobo offer recipe.cloudflare.claimable-webhook-inbox/v1 --json",
			"hobo offer status",
		],
	},
	{ name: "plan", role: "read-only", summary: "Dry-run the up decision" },
	{
		name: "verify",
		role: "read-only",
		summary: "Run the unified Gatekeeper preflight",
		usage: ["hobo verify [global flags] [--region <region>]"],
		examples: ["hobo verify --json", "hobo verify --region eu-west-1"],
	},
	{
		name: "can-deploy",
		role: "read-only",
		summary: "Diagnose producer/consumer compatibility",
		usage: ["hobo can-deploy [global flags]"],
		examples: ["hobo can-deploy --json"],
	},
	{
		name: "status",
		role: "read-only",
		summary: "Show whether this app is deployed and what is running",
		usage: ["hobo status [global flags]"],
		examples: ["hobo status --json", "hobo status --cwd ./my-app"],
	},
	{
		name: "inspect",
		role: "read-only",
		summary: "Render projections and time-travel views",
		usage: [
			"hobo inspect [global flags]",
			"hobo inspect graph",
			"hobo inspect source [root=<dir>] [kind=<kind>] [manager=<manager>] [output=<dir>] [environment=<env>] [port=<port>]",
			"hobo inspect source image=<ref@sha256:digest> port=<port>",
		],
		examples: [
			"hobo inspect --json",
			"hobo inspect graph",
			"hobo inspect source",
		],
	},
	{
		name: "logs",
		role: "read-only",
		summary: "Live-tail Camp runtime streams",
		usage: ["hobo logs [global flags]"],
		examples: ["hobo logs --json"],
	},
	{
		name: "doctor",
		role: "diagnostics",
		summary: "Report environment and portability hazards",
	},
	{
		name: "messaging",
		role: "diagnostics",
		summary: "Inspect messaging capability and delivery-guarantee readiness",
		usage: [
			"hobo messaging [status] [global flags]",
			"hobo messaging component-yaml|dry-run-yaml [binding]",
			"hobo messaging realize [topic]",
		],
		examples: [
			"hobo messaging status",
			"hobo messaging component-yaml",
			"hobo messaging realize events",
		],
	},
	{
		name: "codegen",
		role: "authoring",
		summary: "Regenerate checked-in generated clients",
	},
	{
		name: "build",
		role: "authoring",
		summary: "Compile services to wasm components",
	},
	{
		name: "collect",
		role: "authoring",
		summary: "Run resource collection and print manifest IR",
	},
	{
		name: "stub",
		role: "authoring",
		summary: "Run with a contract-backed stub",
	},
	{
		name: "drift",
		role: "diagnostics",
		summary: "Report drift and governed remediation paths",
		usage: ["hobo drift [global flags]"],
		examples: ["hobo drift --json"],
	},
	{
		name: "add",
		role: "distribution",
		summary: "Install a provider or listing",
		usage: ["hobo add <provider> [global flags] [--hold]"],
		examples: ["hobo add local", "hobo add local --hold"],
	},
	{
		name: "registry",
		role: "distribution",
		summary: "Administer registry artifacts",
		usage: [
			"hobo registry [global flags]",
			"hobo registry add <provider-manifest.json>",
		],
		examples: ["hobo registry --json"],
	},
	{
		name: "import",
		role: "migration",
		summary: "Adopt existing estate in place",
		usage: ["hobo import [global flags]"],
		examples: ["hobo import --json"],
	},
	{
		name: "generate",
		role: "generation",
		summary: "Request provider generation",
		usage: ["hobo generate <name> [port...] [global flags]"],
		examples: ["hobo generate my-provider kv objectStore"],
	},
	{
		name: "sandbox",
		role: "test loop",
		summary: "Run a contract-backed isolated lane",
		usage: ["hobo sandbox [global flags]"],
		examples: ["hobo sandbox --json"],
	},
	{
		name: "test",
		role: "test loop",
		summary: "Alias for the sandbox test lane",
		usage: ["hobo test [global flags]"],
		examples: ["hobo test --json"],
	},
	{
		name: "attest",
		role: "governance",
		summary: "Produce signed external evidence exports",
		usage: ["hobo attest [global flags]", "hobo attest netlify [global flags]"],
		examples: ["hobo attest --json", "hobo attest netlify"],
	},
	{
		name: "erase",
		role: "governance",
		summary: "Request crypto-shred erasure",
		usage: [
			"hobo erase <subject> [global flags]",
			"hobo erase --target <subject>",
		],
		examples: ["hobo erase user:alice"],
	},
	{
		name: "broker",
		role: "governance",
		summary: "Resolve placements through the broker (the Conductor)",
		usage: [
			"hobo broker [up] [global flags] [--config <file>] [--station <id>] [--home <path>]",
			"hobo broker config [--config <file>] [--init]",
			"hobo broker resolve --policies <file> --request <file> [--station <id>] [--home <path>]",
			"hobo broker matrix",
		],
		examples: [
			"hobo broker matrix",
			"hobo broker config",
			"hobo broker config --init",
		],
	},
	{
		name: "station",
		role: "control plane",
		summary:
			"Station occupancy setup/ops (init/up/status/rails); not a lifecycle verb",
		usage: [
			"hobo station init [global flags] [--name <name>] [--id <station-id>] [--tenant <id>]",
			"hobo station [status|up|down] [--station <id>]",
			"hobo station rails [list|status] [--station <id>]",
			"hobo station rails publish <rail-doc.json> [--station <id>]",
			"hobo station rails approve|activate <rail-id-or-hash> [--station <id>]",
		],
		examples: [
			"hobo station init",
			"hobo station status",
			"hobo station rails list",
		],
	},
	{
		name: "serve",
		role: "control plane",
		summary: "Serve the local control-plane HTTP and SSE API",
		usage: [
			"hobo serve [control] [global flags] [--port <port>] [--host <host>] [--home <path>] [--once]",
			"hobo serve cd [--port <port>] [--host <host>] [--home <path>] [--simulate] [--yard <file,...>] [--once]",
			"hobo serve console --config <file> [--port <port>] [--host <host>] [--home <path>] [--once]",
			"hobo serve hosting [--port <port>] [--host <host>] [--home <path>] [--once]",
		],
		examples: [
			"hobo serve control --port 8790",
			"hobo serve cd --simulate",
			"hobo serve console --config console.json",
		],
	},
	{
		name: "replay",
		role: "observability",
		summary:
			"Session Replay list/get/open/summarize/retention/doctor (privacy-first; distinct from event-log replay)",
		usage: [
			"hobo replay [list] [global flags] [--error <error-id>] [--trail <trail-id>] [--station <id>]",
			"hobo replay get|open|summarize <session-id> [--station <id>]",
			"hobo replay retention [--station <id>]",
			"hobo replay doctor [--station <id>]",
		],
		examples: [
			"hobo replay list",
			"hobo replay doctor",
			"hobo replay retention",
		],
	},
	{
		name: "derivative",
		role: "extensibility",
		summary: "Manage derived HoBo implementations",
		usage: [
			"hobo derivative [read] [global flags]",
			"hobo derivative upgrade [version]",
		],
		examples: ["hobo derivative read", "hobo derivative upgrade"],
	},
	{
		name: "runbook",
		role: "SRE",
		summary: "Execute or replay incident runbooks",
		usage: ["hobo runbook <file> [global flags]"],
		examples: ["hobo runbook runbook.json"],
	},
] as const satisfies readonly Verb[];

export type VerbName = (typeof VERBS)[number]["name"];

export const CANONICAL_VERBS: readonly Verb[] = VERBS;

export const GLOBAL_FLAGS = [
	"--json",
	"--camp <camp>",
	"--cwd <path>",
	"--verbose",
	"-q",
	"--help",
] as const;

export const verbNames: ReadonlySet<string> = new Set<string>(
	CANONICAL_VERBS.map((verb) => verb.name),
);

export const RETIRED_VERBS: ReadonlyMap<string, string> = new Map([
	[
		"deploy",
		"Use `hobo up` to deploy an app, or `hobo cd promote` to move a recorded build to another environment.",
	],
]);

export const projectScopedVerbs: ReadonlySet<string> = new Set<string>(
	CANONICAL_VERBS.map((verb) => verb.name).filter(
		(verb) =>
			![
				"new",
				"doctor",
				"login",

				"ci",
				"cd",
				"fleet",
				"claim",
				"identity",
				"trails",
				"access",
				"feature",
				"add",
				"registry",
				"generate",
				"derivative",
				"broker",
				"station",
				"replay",

				"incident",
				"serve",
			].includes(verb),
	),
);

export function helpText(): string {
	const verbRows = CANONICAL_VERBS.map(
		(verb) => `  ${verb.name.padEnd(12)}${verb.role.padEnd(14)}${verb.summary}`,
	).join("\n");

	return `HoBo CLI

Usage:
  hobo [global flags] <verb> [args]
  hobo --help
  hobo <verb> --help

Start here:
  hobo doctor             Check local readiness and next steps
  hobo new my-app -t starter.cli.api  Scaffold an offline app
  cd my-app && hobo dev --once

Global flags:
  --json          Emit a machine-readable JSON envelope on stdout
  --camp <camp>   Select the target Camp
  --cwd <path>    Resolve the HoBo project from this directory
  --verbose       Print detailed diagnostics on stderr
  -q              Suppress non-error human output
  --help          Show help

Canonical verbs:
${verbRows}
`;
}

export interface VerbHelpOptions {
	readonly implemented?: boolean;
}

export function verbHelpText(
	verbName: string,
	options: VerbHelpOptions = {},
): string {
	const verb = CANONICAL_VERBS.find((candidate) => candidate.name === verbName);
	if (!verb) {
		throw new Error(`verbHelpText called with unknown verb: ${verbName}`);
	}

	const statusLine =
		options.implemented === undefined
			? ""
			: options.implemented
				? "Status: implemented in this composition\n"
				: "Status: not yet implemented in this composition\n";

	if (verb.name === "cd") {
		return `HoBo CD

Usage:
  hobo cd status [--camp <a,b>] [--pipeline <name>] [--limit <n>]
  hobo cd <subcommand> [--format json|text] [--simulate] [--yard <file,...>]
  hobo cd up [--what-if] [--mode incremental|complete] [--project <dir>] [-y]
  hobo cd down [--what-if] [--project <dir>]
               [--recovery <resource>=<evidence>]...
  hobo cd plan [--mode incremental|complete] [--project <dir>]

status shows which build each environment runs and how builds move through the
pipelines: promotions in flight, held or awaiting approval. For the app in the
working directory, use hobo status.

Builds:
  hobo cd build record --file <build-manifest.json>
  hobo cd build list [--bindle <name>] [--limit <n>]
  hobo cd build show <build-id|alias>
  hobo cd build yank <build-id|alias> --reason <text>
  hobo cd build bypass <build-id|alias> --camp <camp> --reason <text> [--ttl-ms <ms>]
Sources and pipelines (also as code: hobo.delivery.ts):
  hobo cd source define --file <f> | list | poll <name>
  hobo cd pipeline apply --file <pipeline.json|hobo.delivery.ts> | show <name> | list
  hobo cd window define --file <f> | list | override <window> --camp <a,b> --reason <text>
  hobo cd publisher define --file <publisher.json>
Promotion:
  hobo cd promote <build> --camp <a,b> [--pipeline <p> --node <n>] [--strategy <s>] [--propose]
  hobo cd approve <promotion-id|proposal-id>
  hobo cd reject <promotion-id|proposal-id> --reason <text>
  hobo cd abort <promotion-id> --reason <text>
  hobo cd logs --camp <camp> [--limit <n>]
  hobo cd rollback --camp <camp> --reason <text> [--to <set-id>]
  hobo cd reconcile --camp <camp>
  hobo cd preview create <build> --source-camp <camp> | preview list
  hobo cd verify show <verification-id>
  hobo cd verify rerun <verification-id> --reason <text> [--idempotency-key <k>]
  hobo cd verify stop <verification-id> --reason <text>
  hobo cd metrics [--window-ms <ms>]
Agents (double opt-in; a reconciler is a fleet device with role RECONCILER):
  hobo cd agent token|enroll|approve-key|accept|run|revoke
  aliases of hobo fleet token create|enroll --token-file|member approve|
  member accept|run|member revoke; --token <value> is refused
Fleet and policy:
  hobo cd campset define|list
  hobo cd camp list|show|enroll|taint|untaint|manage
  hobo cd placement define|decide|show
  hobo cd scores report --file <snapshot.json>
  hobo cd fanout show|halt|resume|rollback
  hobo cd failover list|approve
  hobo cd rebalance --pipeline <p> --node <n> --reason <text>
  hobo cd compliance show <camp>
  Rails promote through \`promote\` too.
Hosting supervision:
  hobo cd hosting-status|hosting-resume|hosting-cancel|hosting-resume-mutation <deployment-id>

CD project:
  up, down and plan converge HoBo CD's own project with the same engine as hobo
  up/down/plan, so re-running up is idempotent, a changed declaration is an
  upsert, down then up re-creates, and --mode complete prunes what is no longer
  declared. --what-if (aliases --dry-run, --preview) prints the change set and
  changes nothing.

  Project: --project <dir>, then HOBO_CD_PROJECT, then the bundled CD project,
  then the working directory.

  up builds HoBo.CD's current commit once with its store binding bundled from
  the owner's store session (removed once staged), then promotes that build to
  production. Without the owner's store session it stops with
  HOBO_CD_UP_STORE_SESSION_REQUIRED.

Role: ${verb.role}
${statusLine}
Each delivery subcommand takes exactly the flags its usage line names, plus
--format, --simulate and --yard (Yard/Camp topology: a yard.ts module, or a
delivery module exporting yards/camps; also HOBO_CD_TOPOLOGY). Any other flag
is refused with Unknown option. No Bindle is needed in the working directory.
Every refusal carries a code and a next step. Agents (HOBO_AGENT_ID) propose
by default. --simulate is the only fixture path and every simulated result is
labelled. See apps/cli/CD.md.
`;
	}

	if (verb.name === "ci") {
		return `HoBo CI

Usage:
  hobo ci connect
  hobo ci enable
  hobo ci route
  hobo ci list|ls
  hobo ci inspect
  hobo ci logs
  hobo ci grep
  hobo ci rerun
  hobo ci status
  hobo ci deploy

Role: ${verb.role}
${statusLine}`;
	}

	if (verb.name === "identity") {
		return `HoBo identity

Usage:
  hobo identity status [--tenant <id>] [--home <path>]
  hobo identity inspect <migration-id> [--tenant <id>] [--home <path>]
  hobo identity agent discover <https-resource>
  hobo identity agent register <agent.json>
  hobo identity agent status|poll|token|rotate|revoke <https-resource> <registration-ref>
  hobo identity agent claim <https-resource> <registration-ref> <email>
  hobo identity agent <operation> ... [--home <path>]

Role: ${verb.role}
${statusLine}
Agent registration config (agent.json):
  {"resource":"https://broker.example/","binding":{"sessionId":"session-1","tenantId":"tenant-1","projectId":"my-app","audience":"broker-api","service":"https://broker.example/"},"requestedScopes":["deploy:write"]}

Metadata controls registration and scopes. The selected broker advertises
resourceMetadataUrl; register calls the authorization server's agent_auth
identity_endpoint, and placement uses an access token exchanged for the identity
assertion through the jwt-bearer grant. Identity assertions and claim tokens
remain in owner-only HOBO_HOME files. token verifies exchange and prints
references and expiry only.

Agent claim starts the claim ceremony for the human's email and prints the
claim URL and user code; poll redeems the claim token at the token endpoint.
Human login and infrastructure ownership remain independent. After hobo claim
binds infrastructure, required rotation gates further agent management.
rotate exchanges the identity assertion for a fresh access token.
revoke revokes the current access token and refuses further agent token
exchange and placement.
`;
	}

	if (verb.name === "new") {
		return `HoBo new

Usage:
  hobo new <name> [global flags] [-t <starter-id>] [--force]

Role: ${verb.role}
${statusLine}
Scaffold an offline SDK program with checked-in generated bindings.
Starters: starter.cli.api (default), starter.cli.agent, starter.cli.fullstack.
A unique short name from the catalog can also select a starter.

Example:
  hobo new my-app -t starter.cli.api
`;
	}

	if (verb.name === "stub") {
		return `HoBo stub

Usage:
  hobo stub [global flags] [--check]

Role: ${verb.role}
${statusLine}
Materialize the contract-backed trainable stubs codegen emits for the
project's bindle steps (src/_generated/trainables.ts) — one training.define()
per step, served from its contract example until a training artifact is
promoted. Pass --check to validate the generated tree without writing.

Example:
  hobo stub --check
`;
	}

	if (verb.name === "codegen") {
		return `HoBo codegen

Usage:
  hobo codegen [global flags] [--check]

Role: ${verb.role}
${statusLine}
Regenerate the project's checked-in src/_generated/ tree from its
WIT/Zod/allow/bindle sources. Pass --check to report drift without writing
(exits non-zero when the tree is stale) — the same generator hobo build
asserts freshness against.

Example:
  hobo codegen --check
`;
	}

	if (verb.name === "build") {
		return `HoBo build

Usage:
  hobo build [global flags] [--runtime <runtime>] [--target <target>]

Role: ${verb.role}
${statusLine}
Compile the project's services to wasm components, asserting the checked-in
generated tree is fresh first (same generator as hobo codegen --check).

Example:
  hobo build
`;
	}

	if (verb.name === "collect") {
		return `HoBo collect

Usage:
  hobo collect [global flags] [--check]

Role: ${verb.role}
${statusLine}
Run resource collection over the project Bindle and print the manifest IR.
Pass --check to enforce the golden manifest instead of printing.

Example:
  hobo collect --json
`;
	}

	if (verb.name === "doctor") {
		return `HoBo doctor

Usage:
  hobo doctor [global flags] [--home <path>] [--offline]
  hobo doctor [global flags] [--home <path>] [--assist] [--fix]

Role: ${verb.role}
${statusLine}
Check local hosting readiness, the selected deployment target and the
toolchain. Use the same --home path as hobo up to inspect that installation.

Signed-in options:
  --assist  Ask an authorized agent for advice. The agent cannot apply changes.
  --fix     Repair local owner-only permissions and recheck them.

Use either option or both together. Neither is available with --offline.

Examples:
  hobo doctor --json
  hobo doctor --assist --fix
`;
	}

	if (verb.name === "dev") {
		return `HoBo dev

Usage:
  hobo dev [global flags] [--once] [--serve] [--port <port>] [--home <path>]
           [--devenv | --no-devenv] [--devenv-profile <name>]

Role: ${verb.role}
${statusLine}
Serve the project on the local Yard (bare-metal runtime-local). Long-lived
on an interactive terminal; --once (or a non-TTY / --json run) probes and
exits for tests and CI. Pass --serve to force the long-lived server from a
non-TTY caller (agent, supervisor, container); --once and --json win over --serve.
Pass --devenv to enter the project's devenv shell first. Use --devenv-profile
to select a profile declared by the project. The local Yard still owns placement.

Example:
  hobo dev --once
  hobo dev --serve --port 4000
`;
	}

	if (verb.name === "login") {
		return `HoBo login

Usage:
  hobo login [global flags] [--home <path>] [--broker <uri>]
  hobo login --relay <https-origin> [--revoke]
  hobo login --logout [--home <path>]

Role: ${verb.role}
${statusLine}
Obtain a dev session/identity context and persist it to .hobo/session.json
so hobo up / hobo down run under it. --broker targets a remote Conductor
endpoint (--broker-uri is an accepted alias).

--logout clears the local login session. Revoke upstream access at the issuer.

--relay signs in to an already configured HoBo CI relay instead: the owner
confirms one code with the configured identity provider. The session lives in this process's
memory; nothing is written. hobo ci and hobo cd take --relay <https-origin>
to sign in the same way when a credential is first needed.

--relay with --revoke signs the owner out of that relay on every machine. It
needs a terminal and a browser here: the owner signs in once more, then enters
the client ID and a one-use client secret of the config service's
hobo-secret-writer identity in private forms. Other running instances of the
relay follow when they next read their configuration, normally within a minute.

Example:
  hobo login
  hobo login --relay https://relay.example
  hobo login --relay https://relay.example --revoke
`;
	}

	if (verb.name === "plan") {
		return `HoBo plan

Usage:
  hobo plan [global flags] [--target <target>] [--region <region>]
            [--mode incremental|complete] [--budget <id>]

Role: ${verb.role}
${statusLine}
Dry-run the up decision (read-only): parse the project Bindle, run the
Planner against the provider registry, and render the content-addressed
DeploymentPlan. An unsatisfiable manifest exits non-zero with remediation.

Example:
  hobo plan --json
`;
	}

	if (verb.name === "up") {
		return `HoBo up

Usage:
  hobo up [global flags] [--to <revision> | --rollback] [--anonymous]
          [--what-if] [--mode incremental|complete] [--region <region>]
          [--budget <id>] [--broker <uri>] [--home <path>]
          [--rotate-access]

Role: ${verb.role}
${statusLine}
Deploy the project Bindle through the Conductor with progress on stderr.
HoBo sets up local hosting automatically when needed.
Run hobo doctor to check readiness.

For a prebuilt static site, use a folder containing only public files,
with index.html at its root. Review the folder before serving it locally.
  hobo up --cwd ./dist --what-if
  hobo up --cwd ./dist
  hobo down --cwd ./dist

Choose --to to pin a revision or --rollback to restore the previous one.
Use --anonymous (alias --temporary) to deploy without an account.
Use --broker (alias --broker-uri) to target a remote Conductor.
Use --what-if (aliases --dry-run, --preview) to preview without applying.
Use --rotate-access to replace the sign-in credential of an approved local
container Bindle and restart it. Its other credentials and data are kept.

Example:
  hobo up --anonymous
`;
	}

	if (verb.name === "down") {
		return `HoBo down

Usage:
  hobo down [global flags] [--what-if]
            [--recovery <resource>=<evidence>]...
  hobo down --delete [--what-if]

Role: ${verb.role}
${statusLine}
Tear down what up realized: reverse-dependency destroy of every provisioned
resource, with progress on stderr.

A resource that can hold data is destroyed only after you state how to recover
it. Repeat --recovery for each one. <evidence> is one of:
  backup:<reference>    a backup you took
  rollback:<reference>  a restore point you can return to
  waiver:<reason>       why the data can be lost
HoBo records the statement; it does not test the backup. Keep credentials and
signed URLs out of it.

For a local container deployment, hobo down stops it and keeps its data.
Use --delete to remove its containers, networks and the volumes HoBo created.
HoBo lists what goes and what stays, and asks the owner to confirm in a
terminal. Run it again to finish a deletion that was interrupted. Add --what-if
to see the lists without deleting.

Examples:
  hobo down --recovery orders=backup:snapshots/orders-0142
  hobo down --delete --what-if
`;
	}

	const usage = verb.usage ?? [`hobo ${verb.name} [global flags]`];
	const examples = verb.examples ?? [];
	const examplesSection =
		examples.length === 0
			? ""
			: `\nExamples:\n${examples.map((line) => `  ${line}`).join("\n")}\n`;

	return `HoBo ${verb.name}

Usage:
${usage.map((line) => `  ${line}`).join("\n")}

Role: ${verb.role}
${statusLine}
${verb.summary}.
${examplesSection}`;
}
