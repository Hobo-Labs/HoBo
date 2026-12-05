import { Resource } from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";

export function existingConnection<const Type extends string, Services>(
	type: Type,
	check: Effect.Effect<void, unknown, Services>,
) {
	type Connection = Resource<
		Type,
		Record<string, never>,
		{ readonly reachable: boolean }
	>;
	const Connection = Resource<Connection>(type);
	const verify = check.pipe(
		Effect.mapError(() => ({
			_tag: "ConnectionUnavailable",
			message: "The declared connection could not be verified",
		})),
		Effect.as({ reachable: true }),
	);
	return Object.freeze({
		mapping: Object.freeze({
			resourceTypes: [type],
			operations: [],
			annotations: [],
			bindsEntrypoint: false,
			build(input: { readonly declaration: { readonly name: string } }) {
				return Effect.gen(function* () {
					const primary = yield* Connection(input.declaration.name, {});
					return { primary, resources: [primary], boundDependencies: [] };
				});
			},
		}),
		providers: () =>
			Provider.succeed(Connection, {
				read: () => verify,
				reconcile: () => verify,
				delete: () => Effect.void,
			}),
	});
}
