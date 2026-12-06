import { Resource } from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { type AlchemyPrimitiveInput, snapshotData } from "./bindle.js";
import { AlchemyIacError } from "./plan.js";
import { acceptSynchronousTrue } from "./synchronous-result.js";

class ExternalCheckRunning extends Data.TaggedError(
	"ExternalCheckRunning",
)<{}> {}
class ExternalVerificationUnavailable extends Data.TaggedError(
	"ExternalVerificationUnavailable",
)<{}> {}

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
		Effect.catchDefect(() => Effect.fail(undefined)),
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
				read: ({ output }) => Effect.succeed(output),
				reconcile: () => verify,
				delete: () => Effect.void,
			}),
	});
}

export interface ExistingExternalClaim {
	readonly bindleName: string;
	readonly resourceName: string;
	readonly resourceType: string;
	readonly configuration: Readonly<{
		readonly runtime: "none";
		readonly kind: "external";
		readonly connectionString?: string;
		readonly endpoints?: Readonly<Record<string, string>>;
		readonly managedBy?: Readonly<{ provider: string; via: "marketplace" }>;
	}>;
}

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
export function existingExternalConnection<const Type extends string, Services>(
	type: Type,
	options: {
		readonly check: Effect.Effect<void, unknown, Services>;
		readonly timeoutMs: number;
		readonly verify: (claim: ExistingExternalClaim) => boolean;
	},
) {
	const verify = options.verify;
	const timeoutMs = options.timeoutMs;
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"external check timeout is invalid",
		);
	if (!Effect.isEffect(options.check))
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"external check is invalid",
		);
	const checkEffect = options.check;
	let checkRunning = false;
	const check = Effect.uninterruptibleMask((restore) =>
		Effect.gen(function* () {
			if (checkRunning) return yield* new ExternalCheckRunning();
			checkRunning = true;
			const fiber = yield* checkEffect.pipe(
				Effect.ensuring(
					Effect.sync(() => {
						checkRunning = false;
					}),
				),
				Effect.forkDetach({ uninterruptible: false }),
			);
			return yield* restore(
				Fiber.join(fiber).pipe(
					Effect.timeout(timeoutMs),
					Effect.ensuring(
						Fiber.interrupt(fiber).pipe(
							Effect.forkDetach({ uninterruptible: false }),
							Effect.asVoid,
						),
					),
				),
			);
		}),
	);
	if (typeof verify !== "function")
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"external verifier is required",
		);
	let captured: ExistingExternalClaim | undefined;
	let capturedKey: string | undefined;
	const isVerified = (claim: ExistingExternalClaim): boolean => {
		try {
			return acceptSynchronousTrue(verify(claim));
		} catch {
			return false;
		}
	};
	const owner = existingConnection(
		type,
		Effect.suspend(() => {
			const claim = captured;
			if (claim === undefined || !isVerified(claim))
				return Effect.fail(new ExternalVerificationUnavailable());
			return check.pipe(
				Effect.flatMap(() =>
					captured === claim && isVerified(claim)
						? Effect.void
						: Effect.fail(new ExternalVerificationUnavailable()),
				),
			);
		}),
	);
	function validate(input: AlchemyPrimitiveInput<unknown, unknown>): void {
		const annotation = input.declaration.annotations[0];
		if (
			input.declaration.kind !== "external" ||
			input.declaration.annotations.length !== 1 ||
			annotation?.provider !== "hobo" ||
			annotation.option !== "dependency" ||
			Object.keys(input.dependencyDeclarations).length !== 0
		)
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"an external dependency declaration is required",
			);
		let configuration: ExistingExternalClaim["configuration"];
		try {
			const data = snapshotData(annotation.config) as Record<string, unknown>;
			if (
				Object.keys(data).some(
					(key) =>
						![
							"runtime",
							"kind",
							"connectionString",
							"endpoints",
							"managedBy",
						].includes(key),
				) ||
				data.runtime !== "none" ||
				data.kind !== "external" ||
				(data.connectionString !== undefined &&
					(typeof data.connectionString !== "string" ||
						data.connectionString.length === 0 ||
						data.connectionString.length > 4096))
			)
				throw new Error("invalid external declaration");
			if (data.endpoints !== undefined) {
				if (
					typeof data.endpoints !== "object" ||
					data.endpoints === null ||
					Array.isArray(data.endpoints)
				)
					throw new Error("invalid endpoints");
				const entries = Object.entries(data.endpoints);
				if (
					entries.length > 32 ||
					entries.some(
						([name, value]) =>
							name.length === 0 ||
							name.length > 128 ||
							typeof value !== "string" ||
							value.length === 0 ||
							value.length > 4096,
					)
				)
					throw new Error("invalid endpoints");
			}
			if (data.managedBy !== undefined) {
				if (
					typeof data.managedBy !== "object" ||
					data.managedBy === null ||
					Array.isArray(data.managedBy)
				)
					throw new Error("invalid ownership");
				const managed = data.managedBy as Record<string, unknown>;
				if (
					Object.keys(managed).length !== 2 ||
					typeof managed.provider !== "string" ||
					managed.provider.length === 0 ||
					managed.provider.length > 128 ||
					managed.via !== "marketplace"
				)
					throw new Error("invalid ownership");
			}
			configuration = data as ExistingExternalClaim["configuration"];
		} catch {
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"external configuration is invalid",
			);
		}
		const claim = Object.freeze({
			bindleName: input.bindleName,
			resourceName: input.declaration.name,
			resourceType: type,
			configuration,
		});
		const key = JSON.stringify(claim);
		if (
			(capturedKey !== undefined && capturedKey !== key) ||
			!isVerified(claim)
		)
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"external declaration was not verified",
			);
		if (captured === undefined) {
			captured = claim;
			capturedKey = key;
		}
	}
	return Object.freeze({
		providers: owner.providers,
		mapping: Object.freeze({
			...owner.mapping,
			resourceTypes: Object.freeze([...owner.mapping.resourceTypes]),
			operations: Object.freeze([]),
			annotations: Object.freeze(["hobo:dependency"]),
			limitations: Object.freeze([
				"The host verifies and owns the existing connection; application binding and pricing require separate configuration.",
			]),
			validate,
			build(input: AlchemyPrimitiveInput<unknown, unknown>) {
				validate(input);
				return owner.mapping.build(input);
			},
		}),
	});
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
