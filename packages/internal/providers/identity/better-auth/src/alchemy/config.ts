import * as Config from "effect/Config";
import { SourceError } from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

export interface HoboBetterAuthResolvedConfig {
	readonly signingSecret: Redacted.Redacted<string>;
	readonly baseUrl: string;
	readonly basePath: string;
	readonly trustedOrigins: readonly string[];
	readonly githubAppOAuth: Option.Option<{
		readonly clientId: string;
		readonly clientSecret: Redacted.Redacted<string>;
	}>;
}

function readHttpOrigin(raw: string, field: string, allowLoopback: boolean) {
	const origin = /^https?:\/\/[^/\\?#@*\s]+\/?$/iu.test(raw)
		? URL.parse(raw)
		: null;
	if (origin !== null) {
		const host = origin.hostname;
		const loopback =
			host === "localhost" ||
			host.endsWith(".localhost") ||
			host === "[::1]" ||
			/^127(?:\.[0-9]{1,3}){3}$/u.test(host);
		if (origin.protocol === "https:" || (allowLoopback && loopback))
			return Effect.succeed(origin.origin);
	}
	return Effect.fail(
		new Config.ConfigError(
			new SourceError({
				message: `${field} must be an exact HTTPS origin or an allowed loopback development origin`,
			}),
		),
	);
}

const requiredConfig = Effect.all({
	signingSecret: Config.Redacted("HOBO_AUTH_SECRET"),
	configuredBaseUrl: Config.String("HOBO_AUTH_BASE_URL"),
});

const originConfig = Effect.all({
	basePath: Config.String("HOBO_AUTH_BASE_PATH").pipe(
		Config.withDefault("/api/auth"),
	),
	trustedRaw: Config.option(Config.String("HOBO_AUTH_TRUSTED_ORIGINS")),
});

const githubConfig = Effect.all({
	clientId: Config.option(Config.String("HOBO_AUTH_GITHUB_APP_CLIENT_ID")),
	clientSecret: Config.option(
		Config.Redacted("HOBO_AUTH_GITHUB_APP_CLIENT_SECRET"),
	),
});

export const readHoboBetterAuthConfig: Effect.Effect<
	HoboBetterAuthResolvedConfig,
	Config.ConfigError
> = Effect.gen(function* () {
	const { signingSecret, configuredBaseUrl } = yield* requiredConfig;
	const baseUrl = yield* readHttpOrigin(
		configuredBaseUrl,
		"HOBO_AUTH_BASE_URL",
		true,
	);
	const { basePath, trustedRaw } = yield* originConfig;
	const entries = Option.getOrElse(trustedRaw, () => "")
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	const allowLoopback = baseUrl.startsWith("http://");
	const trustedOrigins =
		entries.length === 0
			? [baseUrl]
			: yield* Effect.forEach(entries, (entry) =>
					readHttpOrigin(entry, "HOBO_AUTH_TRUSTED_ORIGINS", allowLoopback),
				);
	const githubAppOAuth = Option.all(yield* githubConfig);
	return {
		signingSecret,
		baseUrl,
		basePath,
		trustedOrigins,
		githubAppOAuth,
	};
});
