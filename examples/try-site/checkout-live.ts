import { createHmac, randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { AWSEnvironment } from "@alchemy.run/aws/Environment";
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import { AlchemyContext } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import { ResourceContext } from "alchemy/ResourceContext";
import * as Secrets from "alchemy/Secrets";
import type { StackSecrets } from "alchemy/Stack";
import type { ResourceState } from "alchemy/State/ResourceState";
import { isResourceState } from "alchemy/State/State";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { isString } from "effect/Predicate";
import { MinimumLogLevel } from "effect/References";
import type * as Scope from "effect/Scope";
import { dollarsToMicros } from "./budget-route.js";
import {
	checkoutRevision,
	checkoutRevisionHeader,
} from "./checkout/application.js";
import station from "./checkout.station.js";
import {
	type CheckoutYard,
	checkoutStack,
	checkoutStackName,
} from "./checkout-deployment.js";
import {
	type CheckoutLedger,
	type CheckoutLedgerFile,
	type CheckoutLedgerResource,
	type CheckoutLedgerTarget,
	createCheckoutLedger,
	openCheckoutLedger,
	writePrivateFile,
} from "./checkout-ledger.js";

export const checkoutProbeCount = 20;
const readinessAttempts = 30;
const absenceAttempts = 5;
const pauseMs = 2_000;
const requestTimeoutMs = 10_000;
const longestLifetimeMs = 24 * 60 * 60 * 1000;

const retainedAfterTeardown = (type: string) =>
	type === "AWS.Lambda.WebFunction"
		? "The function bundle stays in the account's shared Alchemy assets bucket"
		: undefined;

const pauseFor = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

export type CheckoutSecrets = Readonly<Record<string, string>>;

interface CheckoutLiveOptions {
	readonly directory: string;
	readonly yards?: readonly CheckoutYard[];
	readonly secrets?: CheckoutSecrets;
	readonly now?: () => Date;
	readonly pause?: (ms: number) => Promise<void>;
}

function executionOf(
	yards: readonly CheckoutYard[],
	secrets: CheckoutSecrets | undefined,
	customRequest = false,
): "live" | "emulated" {
	const live = new Set<CheckoutYard>(station.yards);
	const count = yards.filter((yard) => live.has(yard)).length;
	if (count === 0) return "emulated";
	if (count !== yards.length || customRequest || !secrets)
		throw new Error(
			"A live checkout run needs provider credentials, only the checkout Station's Yards and its own HTTP transport",
		);
	return "live";
}

const stackSecrets = (values: CheckoutSecrets): StackSecrets => [
	ConfigProvider.layerAdd(ConfigProvider.fromEnv({ env: { ...values } }), {
		asPrimary: true,
	}),
	Secrets.ProcessEnv({ disabled: true }),
];

function runAlchemy<Result, Failure>(
	directory: string,
	program: Effect.Effect<Result, Failure, Alchemist.Services | Scope.Scope>,
) {
	return Effect.runPromise(
		Effect.scoped(program).pipe(
			Effect.provideService(AlchemyContext, {
				dotAlchemy: directory,
				dev: false,
				adopt: false,
				updateStateStore: false,
			}),
			Effect.provide(Alchemist.layer()),
			Effect.provideService(MinimumLogLevel, "None"),
		),
	);
}

const ownedIds = (attributes: ResourceState["attr"]) =>
	Object.entries(attributes ?? {}).flatMap(([key, value]) =>
		/(?:Arn|Name|Id)$/u.test(key) && key !== "accountId" && isString(value)
			? [value]
			: [],
	);

const recordResources = Effect.fn(function* (
	ledger: CheckoutLedgerFile,
	yard: string,
) {
	const state = yield* Alchemist.State.store({ type: "local" });
	const address = {
		stack: checkoutStackName({ name: yard }),
		stage: ledger.value.stage,
	};
	const found: CheckoutLedgerResource[] = [];
	for (const fqn of yield* state.list(address)) {
		const row = yield* state.get({ ...address, fqn });
		if (!isResourceState(row)) continue;
		found.push({
			fqn,
			logicalId: row.logicalId,
			type: row.resourceType,
			instanceId: row.instanceId,
			ids: ownedIds(row.attr),
			row: JSON.parse(JSON.stringify(row)),
		});
	}
	const resources = [
		...ledger
			.target(yard)
			.resources.filter(
				({ instanceId }) =>
					!found.some((resource) => resource.instanceId === instanceId),
			),
		...found,
	];
	yield* Effect.promise(() => ledger.update(yard, { resources }));
	return resources;
});

const restoreResources = Effect.fn(function* (
	ledger: CheckoutLedgerFile,
	yard: string,
) {
	const state = yield* Alchemist.State.store({ type: "local" });
	const address = {
		stack: checkoutStackName({ name: yard }),
		stage: ledger.value.stage,
	};
	const present = new Set(yield* state.list(address));
	for (const { fqn, row } of ledger.target(yard).resources)
		if (!present.has(fqn))
			yield* state.set({
				...address,
				fqn,
				value: row,
			});
});

const observeResource = Effect.fn(function* ({
	fqn,
	logicalId,
	type,
	instanceId,
	row,
}: CheckoutLedgerResource) {
	const provider = yield* Provider.findProviderByType(type);
	if (!provider.read) return "unverified" as const;
	const recorded = row;
	for (const output of [recorded.attr, undefined])
		if (
			yield* provider
				.read({
					id: logicalId,
					fqn,
					instanceId,
					olds: recorded.props as never,
					output: output as never,
				})
				.pipe(
					Effect.provideService(ResourceContext, {
						logicalId,
						fqn,
						instanceId,
						type,
					}),
				)
		)
			return "present" as const;
	return "absent" as const;
});

const targetAccount = Effect.gen(function* () {
	const aws = yield* Effect.serviceOption(AWSEnvironment);
	if (Option.isSome(aws)) {
		const { accountId, region } = yield* aws.value;
		return `aws:${accountId}:${region}`;
	}
	const cloudflare = yield* Effect.serviceOption(CloudflareEnvironment);
	if (Option.isSome(cloudflare))
		return `cloudflare:${(yield* cloudflare.value).accountId}`;
	return null;
});

type Presence = "present" | "absent" | "unverified";

function opaque(ledger: CheckoutLedger, value: string) {
	return `id-${createHmac("sha256", ledger.redactionSalt).update(value).digest("hex").slice(0, 16)}`;
}

const failureCode = ({ name }: Error) =>
	/^[\w.:]{1,80}$/u.test(name) ? name : "Error";

export interface CheckoutProbeReport {
	readonly readinessAttempts: number;
	readonly contract: Readonly<Record<"head" | "method" | "path", boolean>>;
	readonly probes: number;
	readonly passed: number;
	readonly revisions: readonly string[];
	readonly slowestMs: number;
}

export async function probeCheckout(
	endpoint: URL,
	request: typeof fetch = fetch,
	pause: (ms: number) => Promise<void> = pauseFor,
): Promise<CheckoutProbeReport> {
	const send = async (target: URL, method: string) => {
		const started = performance.now();
		try {
			const response = await request(target, {
				method,
				redirect: "error",
				signal: AbortSignal.timeout(requestTimeoutMs),
			});
			return {
				status: response.status,
				allow: response.headers.get("allow"),
				revision: response.headers.get(checkoutRevisionHeader),
				body: await response.text(),
				ms: performance.now() - started,
			};
		} catch {
			return {
				status: 0,
				allow: null,
				revision: null,
				body: "",
				ms: performance.now() - started,
			};
		}
	};
	let attempts = 0;
	do {
		if (attempts) await pause(pauseMs);
		attempts++;
	} while (
		(await send(endpoint, "HEAD")).status !== 200 &&
		attempts < readinessAttempts
	);
	const head = await send(endpoint, "HEAD");
	const method = await send(endpoint, "POST");
	const path = await send(new URL("/checkout-absent", endpoint), "GET");
	const replies: Awaited<ReturnType<typeof send>>[] = [];
	for (let probe = 0; probe < checkoutProbeCount; probe++)
		replies.push(await send(endpoint, "GET"));
	const greeting = replies[0]?.body;
	return {
		readinessAttempts: attempts,
		contract: {
			head:
				head.status === 200 &&
				head.body === "" &&
				head.revision === checkoutRevision,
			method: method.status === 405 && method.allow === "GET, HEAD",
			path: path.status === 404,
		},
		probes: replies.length,
		passed: replies.filter(
			({ status, revision, body }) =>
				status === 200 &&
				revision === checkoutRevision &&
				body === greeting &&
				/^Hello from [^!\n]+!$/u.test(body),
		).length,
		revisions: [
			...new Set(
				replies.map(({ revision }) =>
					revision === checkoutRevision
						? revision
						: revision === null
							? "missing"
							: "unexpected",
				),
			),
		],
		slowestMs: Math.round(Math.max(...replies.map(({ ms }) => ms))),
	};
}

const probesPassed = ({ contract, probes, passed }: CheckoutProbeReport) =>
	Object.values(contract).every(Boolean) &&
	probes === checkoutProbeCount &&
	passed === probes;

function evidence(ledger: CheckoutLedger, recordedAt: Date) {
	const applied = ledger.targets.filter(({ state }) => state !== "planned");
	const settled =
		applied.every(({ state }) => state === "absent") &&
		applied.every(({ observedMicros }) => observedMicros !== null);
	return {
		schema: "hobo.checkout-live-evidence/v1",
		execution: ledger.execution,
		revision: ledger.revision,
		commit: ledger.commit,
		recordedAt: recordedAt.toISOString(),
		createdAt: ledger.createdAt,
		expiresAt: ledger.expiresAt,
		expired:
			ledger.expiresAt !== null && recordedAt >= new Date(ledger.expiresAt),
		budget: {
			allowanceMicros: ledger.allowanceMicros,
			reservedMicros: ledger.targets.reduce(
				(total, { reservedMicros }) => total + reservedMicros,
				0,
			),
			reservationBasis: "demo-monthly-usd",
			status: settled ? "settled" : "held",
		},
	} as const;
}

const targetEvidence = (
	ledger: CheckoutLedger,
	target: CheckoutLedgerTarget,
) => ({
	yard: target.yard,
	state: target.state,
	endpoint: target.endpoint && opaque(ledger, target.endpoint),
	reservedMicros: target.reservedMicros,
	observedMicros: target.observedMicros,
	resources: target.resources.map(({ type, instanceId, ids }) => ({
		type,
		instance: opaque(ledger, instanceId),
		ids: ids.map((id) => opaque(ledger, id)),
	})),
});

async function privateDirectory(directory: string) {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	if ((await stat(directory)).mode & 0o077)
		throw new Error("The checkout state directory must be private (mode 0700)");
}

const isPublicEndpoint = ({ protocol, hostname }: URL) =>
	protocol === "https:" && !/(?:^|\.)localhost$|^\[|^[\d.]+$/u.test(hostname);

export async function applyCheckout({
	directory,
	yards = station.yards,
	secrets,
	allowanceMicros,
	lifetimeMs,
	commit = null,
	request,
	now = () => new Date(),
	pause = pauseFor,
}: CheckoutLiveOptions & {
	readonly allowanceMicros: number;
	readonly lifetimeMs: number;
	readonly commit?: string | null;
	readonly request?: typeof fetch;
}) {
	const execution = executionOf(yards, secrets, request !== undefined);
	const targets = yards.map((yard) => ({
		yard: yard.name,
		reservedMicros: dollarsToMicros(yard, "monthlyEstimate"),
	}));
	const reserved = targets.reduce(
		(total, { reservedMicros }) => total + reservedMicros,
		0,
	);
	if (!Number.isSafeInteger(allowanceMicros) || allowanceMicros < reserved)
		throw new RangeError(
			`The spend allowance must cover the ${reserved / 1_000_000} USD reservation`,
		);
	if (!(lifetimeMs > 0 && lifetimeMs <= longestLifetimeMs))
		throw new RangeError("The checkout lifetime must be at most 24 hours");
	await privateDirectory(directory);
	const created = now();
	const ledger = await createCheckoutLedger(directory, {
		execution,
		stage: `live-${randomUUID().slice(0, 8)}`,
		revision: checkoutRevision,
		commit,
		createdAt: created.toISOString(),
		expiresAt: new Date(created.getTime() + lifetimeMs).toISOString(),
		allowanceMicros,
		targets,
	});
	const reports = new Map<string, CheckoutProbeReport>();
	let failure: { yard: string; step: "apply" | "probe"; code: string } | null =
		null;

	for (const yard of yards) {
		try {
			const result = await runAlchemy(
				directory,
				Effect.gen(function* () {
					const plan = yield* Alchemist.plan({
						stack: checkoutStack(yard, secrets && stackSecrets(secrets)),
						operation: "deploy",
						stage: ledger.value.stage,
						dev: false,
					});
					const account = yield* targetAccount.pipe(
						Effect.provide(plan.context),
					);
					if (execution === "live" && !account)
						return yield* Effect.die(
							new Error("A live Yard must resolve its provider account"),
						);
					yield* Effect.promise(() =>
						ledger.update(yard.name, { state: "apply-pending", account }),
					);
					return yield* Alchemist.apply(plan).pipe(
						Effect.tapCause(() =>
							recordResources(ledger, yard.name).pipe(
								Effect.flatMap((resources) =>
									resources.length
										? Effect.void
										: Effect.promise(() =>
												ledger.update(yard.name, { state: "planned" }),
											),
								),
								Effect.ignoreCause,
							),
						),
						Effect.tap(() => recordResources(ledger, yard.name)),
					);
				}),
			);
			const endpoint = new URL(result.endpoint);
			await ledger.update(yard.name, {
				state: "teardown-pending",
				endpoint: endpoint.href,
			});
			if (execution === "live" && !isPublicEndpoint(endpoint))
				throw new Error("A live target must return a public HTTPS endpoint");
		} catch (cause) {
			failure = {
				yard: yard.name,
				step: "apply",
				code: failureCode(
					cause instanceof Error ? cause : new Error(String(cause)),
				),
			};
			await writePrivateFile(
				directory,
				"checkout-failure.log",
				cause instanceof Error ? (cause.stack ?? cause.message) : String(cause),
			);
			break;
		}
	}
	if (!failure)
		for (const { yard, endpoint } of ledger.value.targets) {
			if (!endpoint) continue;
			const report = await probeCheckout(new URL(endpoint), request, pause);
			reports.set(yard, report);
			if (!probesPassed(report))
				failure ??= { yard, step: "probe", code: "ContractMismatch" };
		}
	const result = {
		...evidence(ledger.value, now()),
		action: "apply",
		status: failure ? "failed" : "passed",
		failure,
		targets: ledger.value.targets.map((target) => ({
			...targetEvidence(ledger.value, target),
			checks: reports.get(target.yard) ?? null,
		})),
	} as const;
	await writePrivateFile(
		directory,
		"checkout-apply-evidence.json",
		JSON.stringify(result, null, 2),
	);
	return result;
}

async function removeTarget(
	directory: string,
	ledger: CheckoutLedgerFile,
	yard: CheckoutYard,
	secrets: CheckoutSecrets | undefined,
	pause: (ms: number) => Promise<void>,
): Promise<ReadonlyMap<string, Presence>> {
	return runAlchemy(
		directory,
		Effect.gen(function* () {
			yield* recordResources(ledger, yard.name);
			if (ledger.target(yard.name).state !== "absent")
				yield* restoreResources(ledger, yard.name);
			const { resources } = ledger.target(yard.name);
			if (resources.length === 0)
				return yield* Effect.die(
					new Error("The recorded target has no resource inventory"),
				);
			const removal = yield* Alchemist.plan({
				stack: checkoutStack(yard, secrets && stackSecrets(secrets)),
				operation: "destroy",
				stage: ledger.value.stage,
				dev: false,
			});
			const account = yield* targetAccount.pipe(
				Effect.provide(removal.context),
			);
			if (account !== ledger.target(yard.name).account)
				return yield* Effect.die(
					new Error(
						"The credentials or Region differ from the ones that created this target",
					),
				);
			yield* Alchemist.apply(removal);
			const presence = new Map<string, Presence>();
			for (const resource of resources) {
				const observe = observeResource(resource).pipe(
					Effect.provide(removal.context),
					Effect.catchCause(() => Effect.succeed("unverified" as const)),
				);
				let seen: Presence = yield* observe;
				for (
					let attempt = 1;
					seen !== "absent" && attempt < absenceAttempts;
					attempt++
				) {
					yield* Effect.promise(() => pause(pauseMs));
					seen = yield* observe;
				}
				presence.set(resource.instanceId, seen);
			}
			return presence;
		}),
	);
}

export async function cleanupCheckout({
	directory,
	yards = station.yards,
	secrets,
	observedMicros = {},
	now = () => new Date(),
	pause = pauseFor,
}: CheckoutLiveOptions & {
	readonly observedMicros?: Readonly<Record<string, number>>;
}) {
	const ledger = await openCheckoutLedger(directory);
	if (executionOf(yards, secrets) !== ledger.value.execution)
		throw new Error(
			"The supplied Yards do not match the ledger's recorded execution",
		);
	for (const [yard, amount] of Object.entries(observedMicros)) {
		if (!Number.isSafeInteger(amount) || amount < 0)
			throw new RangeError(`The observed cost for ${yard} is not an amount`);
		await ledger.update(yard, { observedMicros: amount });
	}
	const remaining: {
		yard: string;
		resource: string | null;
		type: string | null;
		reason: string;
		observedMicros: null;
	}[] = [];
	const failures: string[] = [];
	const outcomes = new Map<string, "never-applied" | "absent" | "unresolved">();

	for (const { yard: name } of [...ledger.value.targets].reverse()) {
		if (ledger.target(name).state === "planned") {
			outcomes.set(name, "never-applied");
			continue;
		}
		const yard = yards.find((candidate) => candidate.name === name);
		if (!yard)
			throw new Error(`Import the ${name} Yard to clean up its target`);
		const keep = (
			reason: string,
			resource: CheckoutLedgerResource | null = null,
		) =>
			remaining.push({
				yard: name,
				resource: resource && opaque(ledger.value, resource.instanceId),
				type: resource?.type ?? null,
				reason,
				observedMicros: null,
			});
		let presence: ReadonlyMap<string, Presence> | undefined;
		try {
			presence = await removeTarget(directory, ledger, yard, secrets, pause);
		} catch (cause) {
			failures.push(
				`${name}: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`,
			);
		}
		const { resources, observedMicros: observed } = ledger.target(name);
		for (const resource of resources) {
			const seen = presence?.get(resource.instanceId) ?? "unverified";
			if (seen === "present") keep("The provider still returns it", resource);
			if (seen === "unverified")
				keep("Its absence could not be verified", resource);
			const retained = retainedAfterTeardown(resource.type);
			if (retained) keep(retained, resource);
		}
		const absent =
			presence !== undefined &&
			[...presence.values()].every((seen) => seen === "absent");
		if (!presence && resources.length === 0)
			keep("The target could not be inventoried");
		if (observed === null && resources.length)
			keep("Usage before teardown has no observed bill yet");
		if (presence)
			await ledger.update(name, {
				state: absent ? "absent" : "teardown-pending",
			});
		outcomes.set(name, absent ? "absent" : "unresolved");
	}
	if (failures.length)
		await writePrivateFile(
			directory,
			"checkout-failure.log",
			failures.join("\n"),
		);
	const result = {
		...evidence(ledger.value, now()),
		action: "cleanup",
		status: [...outcomes.values()].includes("unresolved") ? "failed" : "passed",
		targets: ledger.value.targets.map((target) => ({
			...targetEvidence(ledger.value, target),
			outcome: outcomes.get(target.yard) ?? "unresolved",
		})),
		remaining,
	} as const;
	await writePrivateFile(
		directory,
		"checkout-cleanup-evidence.json",
		JSON.stringify(result, null, 2),
	);
	return result;
}
