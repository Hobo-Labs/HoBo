import type { OptionKind } from "./_generated/cue/clishell/types.js";
import type { SecretSource } from "./secret-source.js";
import type { VerbName } from "./verbs.js";

export type SubcommandOptionKind = OptionKind;

export type SubcommandOptionValue = string | true;

type OptionKinds = Readonly<Record<string, SubcommandOptionKind>>;

type SubcommandNames = Readonly<Record<string, readonly string[]>>;

export interface VerbSubcommandTable<
	Options extends OptionKinds = OptionKinds,
	Common extends string = string,
	Subcommands extends SubcommandNames = SubcommandNames,
> {
	readonly options: ReadonlyMap<string, SubcommandOptionKind>;
	readonly common: readonly Common[];
	readonly subcommands: ReadonlyMap<string, readonly string[]>;
	readonly strict: boolean;
	readonly defaultSubcommand?: string;
	readonly operand?: readonly string[];
	readonly declared: Readonly<{ options: Options; subcommands: Subcommands }>;
}

function table<
	const Options extends OptionKinds,
	const Common extends keyof Options & string,
	const Subcommands extends Readonly<
		Record<string, readonly (keyof Options & string)[]>
	>,
>(
	input: Readonly<{
		options: Options;
		common: readonly Common[];
		subcommands: Subcommands;
		strict: boolean;
		defaultSubcommand?: keyof Subcommands & string;
		operand?: readonly Common[];
	}>,
): VerbSubcommandTable<Options, Common, Subcommands> {
	return Object.freeze({
		options: new Map(Object.entries(input.options)),
		common: Object.freeze([...input.common]),
		subcommands: new Map(Object.entries(input.subcommands)),
		strict: input.strict,
		...(input.defaultSubcommand === undefined
			? undefined
			: { defaultSubcommand: input.defaultSubcommand }),
		...(input.operand === undefined
			? undefined
			: { operand: Object.freeze([...input.operand]) }),
		declared: Object.freeze({
			options: input.options,
			subcommands: input.subcommands,
		}),
	});
}

export const CD_SUBCOMMANDS = table({
	strict: true,
	options: {
		format: "value",
		simulate: "switch",
		yard: "value",
		file: "value",
		bindle: "value",
		limit: "value",
		reason: "value",
		camp: "value",
		"ttl-ms": "value",
		pipeline: "value",
		node: "value",
		"source-camp": "value",
		strategy: "value",
		propose: "switch",
		"idempotency-key": "value",
		to: "value",
		"camp-set": "value",
		mode: "value",
		"token-file": "secret",
		"publisher-token-file": "secret",
		"jwk-file": "value",
		authority: "value",
		tenant: "value",
		fleet: "value",
		"key-dir": "value",
		feed: "value",
		reconciler: "value",
		"key-file": "value",
		"svid-file": "value",
		"window-ms": "value",
		campset: "value",
		key: "value",
		value: "value",
		effect: "value",
		management: "value",
		count: "value",
		station: "value",
	},
	common: ["format", "simulate", "yard"],
	subcommands: {
		"build record": ["file", "publisher-token-file"],
		"build list": ["bindle", "limit"],
		"build show": [],
		"build yank": ["reason"],
		"build bypass": ["camp", "reason", "ttl-ms"],
		"source define": ["file"],
		"source list": [],
		"source poll": ["publisher-token-file"],
		"pipeline apply": ["file"],
		"pipeline show": [],
		"pipeline graph": [],
		"pipeline list": [],
		"window define": ["file"],
		"window list": [],
		"window override": ["camp", "reason", "ttl-ms"],
		promote: [
			"camp",
			"pipeline",
			"node",
			"source-camp",
			"strategy",
			"propose",
			"idempotency-key",
		],
		approve: [],
		reject: ["reason"],
		abort: ["reason"],
		status: ["camp", "pipeline", "limit"],
		logs: ["camp", "limit"],
		rollback: ["camp", "reason", "to", "idempotency-key"],
		reconcile: ["camp"],
		"preview create": [
			"source-camp",
			"ttl-ms",
			"pipeline",
			"node",
			"idempotency-key",
		],
		"preview list": [],
		"verify show": [],
		"verify rerun": ["reason", "idempotency-key"],
		"verify stop": ["reason"],
		"agent token": ["camp-set", "camp", "mode", "ttl-ms"],
		"agent enroll": [
			"token-file",
			"jwk-file",
			"authority",
			"tenant",
			"fleet",
			"key-dir",
		],
		"agent approve-key": [],
		"agent accept": ["camp"],
		"agent run": ["feed", "reconciler", "key-file", "svid-file", "camp"],
		"agent revoke": ["reason"],
		"publisher define": ["file"],
		metrics: ["window-ms", "camp"],
		"campset define": ["file"],
		"campset list": [],
		"camp list": ["campset"],
		"camp show": [],
		"camp enroll": [],
		"camp taint": ["key", "value", "effect", "reason"],
		"camp untaint": ["key", "effect"],
		"camp manage": ["management"],
		"placement define": ["file"],
		"placement decide": ["count", "pipeline", "node", "station"],
		"placement show": [],
		"scores report": ["file"],
		"fanout show": ["pipeline", "node"],
		"fanout halt": ["reason"],
		"fanout resume": [],
		"fanout rollback": ["reason"],
		"failover list": ["camp", "limit"],
		"failover approve": [],
		rebalance: ["pipeline", "node", "reason", "idempotency-key"],
		"compliance show": [],
		"hosting-status": [],
		"hosting-resume": [],
		"hosting-cancel": [],
		"hosting-resume-mutation": [],
	},
});

export const INCIDENT_SUBCOMMANDS = table({
	strict: true,
	options: {
		format: "value",
		simulate: "switch",
		yard: "value",
		camp: "value",
		signal: "value",
		reason: "value",
	},
	common: ["format", "simulate", "yard"],
	subcommands: {
		status: ["camp"],
		open: ["camp", "signal", "reason"],
	},
	defaultSubcommand: "status",
});

export const SERVE_SUBCOMMANDS = table({
	strict: false,
	options: { simulate: "switch", yard: "value", config: "value" },
	common: [],
	subcommands: {
		control: [],
		console: ["config"],
		cd: ["simulate", "yard"],
		hosting: [],
	},
	defaultSubcommand: "control",
});

const featureSubcommands = table({
	strict: true,
	options: {
		state: "value",
		percent: "value",
		tenant: "value",
		subject: "value",
		env: "value",
		actor: "value",
	},
	common: [],
	subcommands: {
		list: [],
		status: [],
		set: ["state", "percent"],
		eval: ["tenant", "subject", "env"],
		kill: ["actor"],
		"canary status": [],
		"experiment status": [],
	},
	defaultSubcommand: "list",
});

const accessGrant = ["env", "reason", "duration", "subject", "actor"] as const;

const accessSubcommands = table({
	strict: false,
	options: {
		env: "value",
		reason: "value",
		duration: "value",
		subject: "value",
		actor: "value",
		from: "value",
		approver: "value",
		tenant: "value",
	},
	common: ["tenant"],
	subcommands: {
		status: [],
		request: [...accessGrant, "from"],
		"break-glass": [...accessGrant, "approver"],
		operate: [],
	},
	defaultSubcommand: "status",
});

const connectionSubcommands = table({
	strict: false,
	options: {
		tenant: "value",
		station: "value",
		alias: "value",
		scopes: "value",
		flow: "value",
		"installation-id": "value",
		provider: "value",
		status: "value",
		subject: "value",
		reason: "value",
	},
	common: ["tenant"],
	subcommands: {
		create: ["station", "alias", "scopes", "flow"],
		authorize: ["scopes", "installation-id"],
		list: ["provider", "status", "subject"],
		get: [],
		revoke: ["reason"],
		rotate: [],
	},
});

const identitySubcommands = table({
	strict: false,
	options: { tenant: "value" },
	common: [],
	subcommands: {
		status: ["tenant"],
		inspect: ["tenant"],
	},
	defaultSubcommand: "status",
});

const trailsSubcommands = table({
	strict: false,
	options: { tenant: "value" },
	common: ["tenant"],
	subcommands: {
		status: [],
		plan: [],
		inspect: [],
	},
	defaultSubcommand: "status",
});

const replaySubcommands = table({
	strict: false,
	options: { station: "value", error: "value", trail: "value" },
	common: ["station"],
	subcommands: {
		list: ["error", "trail"],
		get: [],
		open: [],
		summarize: [],
		retention: [],
		doctor: [],
	},
	defaultSubcommand: "list",
});

const stationSubcommands = table({
	strict: false,
	options: { name: "value", id: "value", tenant: "value", station: "value" },
	common: [],
	subcommands: {
		init: ["name", "id", "tenant"],
		status: ["station"],
		up: ["station"],
		down: ["station"],
		rails: ["station"],
	},
	defaultSubcommand: "status",
});

const brokerSubcommands = table({
	strict: false,
	options: { station: "value" },
	common: [],
	subcommands: {
		up: ["station"],
		resolve: ["station"],
		config: [],
		matrix: [],
	},
	defaultSubcommand: "up",
});

const offerSubcommands = table({
	strict: false,
	options: { at: "value", digest: "value", consent: "value" },
	common: ["at"],
	operand: ["at"],
	subcommands: {
		accept: ["digest", "consent"],
		decline: ["digest"],
		withdraw: [],
		status: [],
	},
});

const loginSubcommands = table({
	strict: false,
	options: {
		setup: "switch",
		resume: "switch",
		revoke: "switch",
		"authorize-box": "switch",
		workspace: "value",
		session: "value",
		box: "value",
		"auth-profile": "value",
		stage: "value",
		issuer: "value",
		"base-path": "value",
		"signing-key-ref": "value",
		"auth-db": "value",
		"domain-db": "value",
		principal: "value",
		"vault-provider": "value",
		storage: "value",
		email: "value",
		name: "value",
		reason: "value",
	},
	common: [
		"setup",
		"resume",
		"revoke",
		"authorize-box",
		"workspace",
		"session",
		"box",
		"auth-profile",
		"stage",
		"issuer",
		"base-path",
		"signing-key-ref",
		"auth-db",
		"domain-db",
		"principal",
		"vault-provider",
		"storage",
		"email",
		"name",
		"reason",
	],
	subcommands: {},
});

const TABLES = {
	cd: CD_SUBCOMMANDS,
	feature: featureSubcommands,
	incident: INCIDENT_SUBCOMMANDS,
	serve: SERVE_SUBCOMMANDS,
	login: loginSubcommands,
	access: accessSubcommands,
	connection: connectionSubcommands,
	identity: identitySubcommands,
	trails: trailsSubcommands,
	replay: replaySubcommands,
	station: stationSubcommands,
	broker: brokerSubcommands,
	offer: offerSubcommands,
} as const satisfies Partial<Record<VerbName, VerbSubcommandTable>>;

type Tables = typeof TABLES;

export type SubcommandVerb = keyof Tables;

export const VERB_SUBCOMMANDS: ReadonlyMap<string, VerbSubcommandTable> =
	new Map(Object.entries(TABLES));

type OptionsOf<V extends VerbName> = V extends SubcommandVerb
	? Tables[V]["declared"]["options"]
	: Readonly<Record<never, never>>;

type OptionValueOf<Kind> = Kind extends "switch"
	? true
	: Kind extends "secret"
		? SecretSource
		: string;

type Values<Options> = {
	readonly [Name in keyof Options]?: OptionValueOf<Options[Name]>;
};

type Intersection<Union> = (
	Union extends Union
		? (member: Union) => void
		: never
) extends (member: infer Merged) => void
	? Merged
	: never;

export type SubcommandOptions = Intersection<
	{ [V in SubcommandVerb]: Values<OptionsOf<V>> }[SubcommandVerb]
>;

export type VerbOptions<V extends VerbName> = Pick<
	SubcommandOptions,
	keyof OptionsOf<V> & keyof SubcommandOptions
>;

export type SubcommandName<V extends SubcommandVerb> =
	keyof Tables[V]["declared"]["subcommands"] & string;

export type VerbSubcommandOptions<
	V extends SubcommandVerb,
	Subcommand extends SubcommandName<V>,
> = Pick<
	SubcommandOptions,
	(
		| Tables[V]["common"][number]
		| (Tables[V]["declared"]["subcommands"][Subcommand] extends readonly (infer Name)[]
				? Name
				: never)
	) &
		keyof SubcommandOptions
>;

export function resolveSubcommand(
	verbTable: VerbSubcommandTable,
	args: readonly string[],
): string | undefined {
	const two = args.length >= 2 ? `${args[0]} ${args[1]}` : undefined;
	if (two !== undefined && verbTable.subcommands.has(two)) return two;
	const one = args[0];
	if (one === undefined) return verbTable.defaultSubcommand;
	return verbTable.subcommands.has(one) ? one : undefined;
}

export function acceptedOptions(
	verbTable: VerbSubcommandTable,
	subcommand: string,
): ReadonlySet<string> {
	return new Set([
		...verbTable.common,
		...(verbTable.subcommands.get(subcommand) ?? []),
	]);
}
