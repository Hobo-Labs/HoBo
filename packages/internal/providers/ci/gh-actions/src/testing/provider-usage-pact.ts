import type { PactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { loadPackagePact, requestLine } from "./package-pact.js";
import { uniqueMap } from "./unique-map.js";

export const USAGE_PACT_FILES = {
	depot: "depot-usage.pact.json",
	namespace: "namespace-usage.pact.json",
	warpbuild: "warpbuild-usage.pact.json",
} as const;

export type UsagePactProvider = keyof typeof USAGE_PACT_FILES;

export const USAGE_PACT_PROVIDERS: readonly UsagePactProvider[] = [
	"depot",
	"namespace",
	"warpbuild",
];

export function loadUsagePact(provider: UsagePactProvider): PactDocument {
	return loadPackagePact(USAGE_PACT_FILES[provider]);
}

export const USAGE_PACT_ORIGINS = {
	depot: "https://depot.pact.test",
	namespace: "https://us.namespace.pact.test",
	warpbuild: "https://warpbuild.pact.test/api/v1",
} as const;

export type UsagePactWorlds = Readonly<{
	fetch: typeof fetch;
	worlds: ReadonlyMap<UsagePactProvider, PactWorld>;
	strays: readonly string[];
}>;

function hostOf(input: Parameters<typeof fetch>[0]): string {
	return new URL(input instanceof Request ? input.url : String(input)).host;
}

export function usagePactWorlds(
	providers: readonly UsagePactProvider[] = USAGE_PACT_PROVIDERS,
): UsagePactWorlds {
	const worlds = uniqueMap(
		providers.map((provider): [UsagePactProvider, PactWorld] => [
			provider,
			pactBackedTransport(loadUsagePact(provider)),
		]),
	);
	const byHost = uniqueMap(
		[...worlds].map(([provider, world]): [string, PactWorld] => [
			new URL(USAGE_PACT_ORIGINS[provider]).host,
			world,
		]),
	);
	const strays: string[] = [];
	return {
		worlds,
		strays,
		fetch: async (input, init) => {
			const host = hostOf(input);
			const world = byHost.get(host);
			if (world === undefined) {
				strays.push(host);
				throw new TypeError(`no usage pact answers ${host}`);
			}
			return world.fetchImpl(input, init);
		},
	};
}

export type UsagePactFake = Readonly<{
	fetch: typeof fetch;
	matched: readonly string[];
	unmatched: readonly string[];
	authorizations: readonly string[];
}>;

export function usagePactFake(
	providers: readonly UsagePactProvider[] = USAGE_PACT_PROVIDERS,
): UsagePactFake {
	const pacts = usagePactWorlds(providers);
	const entries = () => [...pacts.worlds];
	return {
		fetch: pacts.fetch,
		get matched() {
			return entries().flatMap(([provider, world]) => {
				const broken = new Set(
					world.fidelityViolations().map((violation) => violation.callIndex),
				);
				return world.calls
					.filter((_call, index) => !broken.has(index))
					.map((call) => `${provider}: ${requestLine(call)}`);
			});
		},
		get unmatched() {
			return [
				...pacts.strays,
				...entries().flatMap(([provider, world]) =>
					world
						.fidelityViolations()
						.map(
							(violation) =>
								`${provider}: ${violation.kind} ${violation.method} ${violation.path}`,
						),
				),
			];
		},
		get authorizations() {
			return entries().flatMap(([, world]) =>
				world.calls.map((call) => call.headers?.authorization ?? ""),
			);
		},
	};
}
