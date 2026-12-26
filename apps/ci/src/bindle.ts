import { redisCompatible } from "@hobo/data-kv";
import {
	bindle,
	cadence,
	config,
	continuity,
	env,
	secret,
} from "@hobo-labs/sdk";

export const RELAY_RESOURCES = Object.freeze({
	http: "relay",
	queue: "hobo-ci",
	intake: "hobo-ci-intake",
	steps: "hobo-ci-lease-steps",
	usage: "hobo-ci-plan-usage",
	schedule: "hobo-ci-repair",
	cache: "cache",
	config: "config",
} as const);

export const RELAY_REPAIR_SCHEDULE = Object.freeze({
	name: RELAY_RESOURCES.schedule,
	cron: "*/15 * * * *",
	topic: RELAY_RESOURCES.queue,
} as const);

export const relayCache: ReturnType<typeof redisCompatible.store> =
	redisCompatible.store({
		ttl: true,
		atomicIncrement: true,
		atomicCompareAndSet: true,
	});

export const relayConfigService = Object.freeze({
	access: "read-only",
	holds: Object.freeze(["config-document", "secrets"] as const),
	authentication: "workload-identity",
	refreshSeconds: 60,
} as const);

export const relayConfig = config({
	HOBO_CI_SOURCE_SHA: env
		.string()
		.docs(
			"The pinned source commit supplied by HoBo CD for a managed deployment.",
		),
	HOBO_CI_PUBLIC_URL: env
		.string()
		.docs("The stable HTTPS origin GitHub calls."),
	HOBO_CI_BOOTSTRAP_ACCOUNT_ID: env
		.string()
		.docs("The owner account bootstrap mode creates."),
	HOBO_CI_INVITATION_EXPIRES_AT: env
		.string()
		.docs("When the onboarding invitation stops being accepted."),
	HOBO_CI_GITHUB_APP_ID: env.string().docs("An existing GitHub App's id."),
	HOBO_CI_GITHUB_APP_CLIENT_ID: env
		.string()
		.docs("That App's OAuth client id, for browser installation."),
	HOBO_CI_SANDBOX_ENABLED: env
		.string()
		.docs("`1` admits isolated Sandbox runner jobs."),
	HOBO_CI_SANDBOX_TEAM_ID: env.string().docs("The Sandbox team."),
	HOBO_CI_SANDBOX_PROJECT_ID: env.string().docs("The Sandbox project."),
	HOBO_CI_SANDBOX_ISSUER: env.string().docs("The pinned team token issuer."),
	HOBO_CI_SANDBOX_DOMAINS_JSON: env
		.string()
		.docs("The explicit hostname allowlist for runner traffic."),
	HOBO_CI_SANDBOX_PLAN: env
		.string()
		.docs("The Sandbox plan; `hobby` if unset."),
	HOBO_CI_SANDBOX_PROVIDER: env
		.string()
		.optional()
		.docs("The isolated runner guest backend; the runtime default if unset."),
	HOBO_CI_EVENTS_URL: env
		.string()
		.docs("Where relay failures are also delivered as CloudEvents."),
	HOBO_CI_EVENTS_TENANT: env
		.string()
		.docs("The tenant those events carry; `hobo-ci` if unset."),
	HOBO_CI_CACHE_MONTHLY_COMMANDS: env
		.string()
		.docs(
			"The monthly command allowance of the cache fleet's command-billed default offer; 500000 if unset.",
		),
	HOBO_CI_CACHE_OFFERS_JSON: env
		.string()
		.docs(
			"The cache fleet's declared offers and switch marks (`RelayCacheOffers` in data-models/cache_offers.proto, as JSON): what each cache backend costs and allows and its budget cap. Defaults are the vendor free tiers; the config service's value wins over this one.",
		),
	HOBO_CI_CONFIG_SERVICE: env
		.string()
		.docs(
			"Production requires the bundled store binding. Only local and preview runs can read the environment.",
		),
	HOBO_CI_PLAN_ORIGIN: env
		.string()
		.docs(
			"The HTTPS origin of the hosted HoBo that answers for account plans; set with HOBO_CI_PLAN_TOKEN, or neither.",
		),

	CRON_SECRET: secret
		.string()
		.required()
		.docs(
			"Authenticates the schedule and the queue handoff; 32 bytes or more.",
		),
	HOBO_CI_SESSION_KEY: secret.string().docs("32 random bytes, base64url."),
	HOBO_CI_BOOTSTRAP_TOKEN_SHA256: secret
		.string()
		.docs("The digest of the owner's bootstrap bearer token."),
	HOBO_CI_ONBOARDING_CONTROL_TOKEN: secret
		.string()
		.docs("The onboarding control bearer token."),
	HOBO_CI_CONTROL_TOKENS_JSON: secret.string().docs("Trusted control tokens."),
	HOBO_CI_CONFIG_JSON: secret
		.string()
		.docs("The initial account and provider configuration."),
	HOBO_CI_GITHUB_APP_PRIVATE_KEY: secret
		.string()
		.docs("An existing GitHub App's private key."),
	HOBO_CI_WEBHOOK_SECRET: secret
		.string()
		.docs("An existing GitHub App's webhook secret."),
	HOBO_CI_GITHUB_APP_CLIENT_SECRET: secret
		.string()
		.docs("That App's OAuth client secret."),
	HOBO_CI_SANDBOX_PROXY_TOKEN_KEY: secret
		.string()
		.docs(
			"32 random bytes, base64url: Sandbox proxy session tokens are derived from it. Required with HOBO_CI_SANDBOX_ENABLED.",
		),
	HOBO_CI_PLAN_TOKEN: secret
		.string()
		.docs(
			"32 random bytes, base64url: the bearer token the plan host accepts. Required with HOBO_CI_PLAN_ORIGIN.",
		),
});

export const RELAY_CONTINUITY = Object.freeze({
	cache: continuity({ tier: "rebuildable" }),
	queue: continuity({ tier: "rebuildable" }),
	intake: continuity({ tier: "rebuildable" }),
	steps: continuity({ tier: "rebuildable" }),
	usage: continuity({ tier: "rebuildable" }),
	config: continuity({ tier: "rebuildable" }),
});

export default bindle("hobo-ci-relay", (b) => {
	const cache = b
		.kv()
		.allow("get", "set", "delete")
		.with(RELAY_CONTINUITY.cache);
	const configService = b
		.secret()
		.allow("access")
		.with(RELAY_CONTINUITY.config);
	const queue = b
		.queue()
		.allow("enqueue", "dequeue")
		.with(RELAY_CONTINUITY.queue);
	const intake = b
		.queue()
		.allow("enqueue", "dequeue")
		.with(RELAY_CONTINUITY.intake);
	const steps = b
		.queue()
		.allow("enqueue", "dequeue")
		.with(RELAY_CONTINUITY.steps);
	const usage = b
		.queue()
		.allow("enqueue", "dequeue")
		.with(RELAY_CONTINUITY.usage);
	const schedule = b
		.schedule()
		.dependsOn(queue)
		.with(cadence(RELAY_REPAIR_SCHEDULE.cron));
	const http = b
		.api()
		.dependsOn(cache, configService, queue, intake, steps, usage);
	return {
		[RELAY_RESOURCES.http]: http,
		[RELAY_RESOURCES.queue]: queue,
		[RELAY_RESOURCES.intake]: intake,
		[RELAY_RESOURCES.steps]: steps,
		[RELAY_RESOURCES.usage]: usage,
		[RELAY_RESOURCES.schedule]: schedule,
		[RELAY_RESOURCES.cache]: cache,
		[RELAY_RESOURCES.config]: configService,
	};
});
