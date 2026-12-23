import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BindleRequirements } from "@hobo/bindles";
import {
	type AlchemyPrimitiveMapper,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import {
	isProviderYard,
	type PrimitiveImplementation,
	type ProviderYard,
	type YardPrimitiveMappings,
} from "@hobo/stations/yard";
import { AlchemyContext, localState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Output from "alchemy/Output";
import type { StackSecrets, StackServices } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
	checkoutApplication,
	checkoutRevision,
} from "./checkout/application.js";
import { createCheckoutLedger } from "./checkout-ledger.js";

const readEndpoint = Schema.decodeUnknownSync(
	Schema.Struct({ url: Schema.URLFromString }),
);

type Entrypoint = NonNullable<
	ReturnType<typeof checkoutApplication.entrypoint>
>;
export type CheckoutYard = ProviderYard<
	YardPrimitiveMappings,
	Layer.Layer<never, never, StackServices>
>;

function isHttpMapper(
	mapper: PrimitiveImplementation | undefined,
): mapper is AlchemyPrimitiveMapper<Entrypoint, BindleRequirements, never> {
	return (
		mapper !== undefined &&
		"bindsEntrypoint" in mapper &&
		mapper.bindsEntrypoint === true &&
		"resourceTypes" in mapper &&
		Array.isArray(mapper.resourceTypes) &&
		mapper.resourceTypes.length > 0 &&
		"operations" in mapper &&
		Array.isArray(mapper.operations) &&
		"annotations" in mapper &&
		Array.isArray(mapper.annotations)
	);
}

export type CheckoutRequest = (
	target: URL,
	method: "GET" | "HEAD",
) => Promise<Response>;

export interface CheckoutDeployment<Yard> {
	readonly yard: Yard;
	readonly endpoint: URL;
	readonly resourceType: string;
	readonly request?: CheckoutRequest;
}

export const checkoutStackName = (yard: Pick<CheckoutYard, "name">) =>
	`Checkout-${yard.name}`;

export function checkoutStack(yard: CheckoutYard, secrets?: StackSecrets) {
	if (!isProviderYard(yard))
		throw new TypeError("Import a configured checkout Yard");
	return Stack(
		checkoutStackName(yard),
		{
			providers: yard.providers(),
			state: localState(),
			...(secrets && { secrets }),
		},
		Effect.gen(function* () {
			const web = yard.mappings.web;
			if (!isHttpMapper(web))
				throw new Error(
					`${yard.name} requires a web primitive mapper with an HTTP entrypoint`,
				);
			const mapped = yield* mapBindleToAlchemy(
				checkoutApplication,
				{ web },
				{
					assessRequirements: (requirements) =>
						requirements.require.every((capability) => capability === "http") &&
						requirements.prefer.length === 0 &&
						requirements.runtimes.length === 0 &&
						Object.keys(requirements.labels).length === 0
							? { status: "supported" }
							: {
									status: "unsupported",
									reason: "This checkout supports HTTP hosting.",
								},
				},
			);
			const service = mapped.primary.web;
			if (!service)
				throw new Error(`${yard.name} did not map the checkout web primitive`);
			return {
				resourceType: service.Type,
				endpoint: Output.map(
					Output.of(service),
					(attributes) =>
						new URL("/checkout", readEndpoint(attributes).url).href,
				),
			};
		}),
	);
}

export class CheckoutCleanupError extends Error {
	constructor(
		readonly stateDirectory: string,
		readonly stage: string,
		yards: readonly string[],
		options: ErrorOptions,
	) {
		super(
			`Local destruction failed for ${yards.join(", ")}. Retry destruction with stage ${stage} and the state retained at ${stateDirectory}.`,
			options,
		);
		this.name = "CheckoutCleanupError";
	}
}

export async function withCheckoutDeployments<
	Yard extends CheckoutYard,
	Result,
>(
	yards: readonly Yard[],
	use: (deployments: readonly CheckoutDeployment<Yard>[]) => Promise<Result>,
	transports?: ReadonlyMap<
		Yard,
		(endpoint: URL) => CheckoutRequest | undefined
	>,
): Promise<Result> {
	const stage = `demo-${randomUUID().slice(0, 8)}`;
	const directory = await mkdtemp(join(tmpdir(), "hobo-checkout-"));
	const failedCleanup = new Set<string>();
	const ledger = await createCheckoutLedger(directory, {
		execution: "local-emulator",
		stage,
		revision: checkoutRevision,
		targets: yards.map((yard) => ({ yard: yard.name })),
	});
	try {
		return await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const deployments: CheckoutDeployment<Yard>[] = [];
					for (const yard of yards) {
						const stack = checkoutStack(yard);
						yield* Effect.promise(() =>
							ledger.update(yard.name, { state: "apply-pending" }),
						);
						yield* Effect.addFinalizer(() =>
							Effect.gen(function* () {
								const removal = yield* Alchemist.plan({
									stack,
									operation: "destroy",
									stage,
									dev: true,
								});
								yield* Alchemist.apply(removal);
								yield* Effect.promise(() =>
									ledger.update(yard.name, { state: "absent" }),
								);
							}).pipe(
								Effect.scoped,
								Effect.tapCause(() =>
									Effect.sync(() => {
										failedCleanup.add(yard.name);
									}),
								),
								Effect.orDie,
							),
						);
						const plan = yield* Alchemist.plan({
							stack,
							operation: "deploy",
							stage,
							dev: true,
						});
						const result = yield* Alchemist.apply(plan);
						const endpoint = new URL(result.endpoint);
						yield* Effect.promise(() =>
							ledger.update(yard.name, {
								state: "teardown-pending",
								endpoint: endpoint.href,
							}),
						);
						const request = transports?.get(yard)?.(endpoint);
						deployments.push({
							yard,
							resourceType: result.resourceType,
							endpoint,
							...(request ? { request } : undefined),
						});
					}
					return yield* Effect.promise(() => use(deployments));
				}),
			).pipe(
				Effect.provideService(AlchemyContext, {
					dotAlchemy: directory,
					dev: true,
					adopt: false,
					updateStateStore: false,
				}),
				Effect.provide(Alchemist.layer()),
			),
		);
	} catch (cause) {
		if (failedCleanup.size)
			throw new CheckoutCleanupError(directory, stage, [...failedCleanup], {
				cause,
			});
		throw cause;
	} finally {
		if (!failedCleanup.size)
			await rm(directory, { recursive: true, force: true });
	}
}
