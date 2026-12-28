import { create } from "@bufbuild/protobuf";
import {
	type CredentialResolver,
	type NotificationPort,
	type Outcome,
	ReasonRecordSchema,
	type TelemetrySink,
} from "@hobo/cd-core";
import {
	checkEscalationPolicy,
	createEscalationNotifier,
	createEscalations,
	type Escalations,
} from "@hobo/cd-core/escalation";
import {
	checkPagerDutyId,
	createPagerDutyReceiver,
	createPagerDutyRotation,
	readPagerDutyConfig,
} from "@hobo/cd-pagerduty";
import type { OpenedSecretStore } from "@hobo/ci-cli";
import type { DurableEventStore, HttpTransport } from "@hobo/core";
import {
	OWNER_CREDENTIAL_SCHEME,
	OwnerCredentialUnavailable,
	readMaterial,
} from "./owner-store-session.js";

type Env = Readonly<Record<string, string | undefined>>;

export const ON_CALL_ENV = Object.freeze({
	channel: "HOBO_CD_ON_CALL_CHANNEL",
	rotationId: "HOBO_CD_ON_CALL_ROTATION_ID",
	ackTimeoutMs: "HOBO_CD_ON_CALL_ACK_TIMEOUT_MS",
	maxRounds: "HOBO_CD_ON_CALL_MAX_ROUNDS",
});

const DEFAULT_CHANNEL = "on-call";
const DEFAULT_ACK_TIMEOUT_MS = "300000";
const DEFAULT_MAX_ROUNDS = "3";
const CREDENTIAL_CHECK_SCOPE = "cd-on-call";
const CREDENTIAL_CHECK_MS = 60_000;
const CREDENTIAL_RETRY_MS = 10_000;
const UNREADABLE =
	"On-call paging cannot read its PagerDuty credentials from the owner's secret store. Pages wait and are sent once the store opens.";

export type OnCall = Readonly<{
	escalations: Escalations;
	notify: NotificationPort;
}>;

export type OnCallComposer = (
	scope: Readonly<{ telemetry: TelemetrySink; otherwise: NotificationPort }>,
) => OnCall;

export function onCallChannel(env: Env): string {
	return env[ON_CALL_ENV.channel]?.trim() || DEFAULT_CHANNEL;
}

function invalid(message: string): Outcome<never> {
	return {
		ok: false,
		reasons: [
			create(ReasonRecordSchema, {
				code: "cd-on-call-invalid",
				message,
				remediation:
					"Set the PagerDuty service, both owner:// references and the on-call rotation together, or remove all of them (apps/cli/CD.md, On-call paging).",
			}),
		],
	};
}

export function onCallCredentialRefs(env: Env): readonly string[] {
	const selected = readPagerDutyConfig(env);
	return selected.ok && selected.value
		? [selected.value.credentialRef, selected.value.fromRef]
		: [];
}

function onlyOnCall(
	refs: readonly string[],
	source: CredentialResolver,
): CredentialResolver {
	return {
		async resolve(ref, scope) {
			if (!refs.includes(ref))
				throw new OwnerCredentialUnavailable(ref, "no-session");
			return source.resolve(ref, scope);
		},
	};
}

export function onCallStoreCredentials(
	env: Env,
	store: Pick<OpenedSecretStore, "port">,
): CredentialResolver | undefined {
	const refs = onCallCredentialRefs(env);
	if (refs.length === 0) return undefined;
	return onlyOnCall(refs, {
		async resolve(ref) {
			const token = await readMaterial(
				store.port,
				ref.slice(OWNER_CREDENTIAL_SCHEME.length),
			);
			if (token === undefined)
				throw new OwnerCredentialUnavailable(ref, "not-in-store");
			return { token };
		},
	});
}

async function readable(
	refs: readonly string[],
	credentials: CredentialResolver,
): Promise<boolean> {
	try {
		for (const ref of refs)
			if (!(await credentials.resolve(ref, CREDENTIAL_CHECK_SCOPE)).token)
				return false;
		return true;
	} catch {
		return false;
	}
}

export async function onCallCredentialWarning(
	env: Env,
	credentials: CredentialResolver,
): Promise<string | undefined> {
	const refs = onCallCredentialRefs(env);
	return refs.length === 0 || (await readable(refs, credentials))
		? undefined
		: UNREADABLE;
}

function reportUnreadable(
	escalations: Escalations,
	refs: readonly string[],
	credentials: CredentialResolver,
): Escalations {
	let checked = Promise.resolve(true);
	let checkAtMs = Number.NEGATIVE_INFINITY;
	async function check(now: number) {
		if (now >= checkAtMs) {
			checkAtMs = now + CREDENTIAL_CHECK_MS;
			checked = readable(refs, credentials).then((ok) => {
				if (!ok) checkAtMs = now + CREDENTIAL_RETRY_MS;
				return ok;
			});
		}
		if (!(await checked)) throw new Error(UNREADABLE);
	}
	return Object.freeze({
		...escalations,
		async tick(ctx) {
			const [readiness, ticked] = await Promise.allSettled([
				check(ctx.now()),
				escalations.tick(ctx),
			]);
			for (const result of [readiness, ticked])
				if (result.status === "rejected") throw result.reason;
		},
	} satisfies Escalations);
}

export function readOnCall(
	input: Readonly<{
		env: Env;
		simulate: boolean;
		store: DurableEventStore;
		credentials: CredentialResolver;
		http: HttpTransport;
	}>,
): Outcome<OnCallComposer | undefined> {
	const read = (name: string) => input.env[name]?.trim() || undefined;
	const selected = readPagerDutyConfig(input.env);
	if (!selected.ok) return invalid(selected.message);
	const rotationId = read(ON_CALL_ENV.rotationId);
	const config = selected.value;
	if (!config && Object.values(ON_CALL_ENV).every((name) => !read(name)))
		return { ok: true, value: undefined };
	if (!config)
		return invalid("An on-call rotation is set without a PagerDuty service.");
	const policy = checkEscalationPolicy({
		rotationId,
		ackTimeoutMs: Number(
			read(ON_CALL_ENV.ackTimeoutMs) ?? DEFAULT_ACK_TIMEOUT_MS,
		),
		maxRounds: Number(read(ON_CALL_ENV.maxRounds) ?? DEFAULT_MAX_ROUNDS),
	});
	if (!policy.ok || !checkPagerDutyId(rotationId).ok)
		return invalid(
			`${ON_CALL_ENV.rotationId} is the id of a PagerDuty escalation policy, ${ON_CALL_ENV.ackTimeoutMs} is 60000 to 86400000 and ${ON_CALL_ENV.maxRounds} is 1 to 10.`,
		);
	if (input.simulate) return { ok: true, value: undefined };
	const channels = new Map([[onCallChannel(input.env), policy.value]]);
	const deps = { config, credentials: input.credentials, http: input.http };
	return {
		ok: true,
		value: ({ telemetry, otherwise }) => {
			const escalations = reportUnreadable(
				createEscalations({
					store: input.store,
					rotation: createPagerDutyRotation(deps),
					receiver: createPagerDutyReceiver(deps),
					telemetry,
				}),
				[config.credentialRef, config.fromRef],
				input.credentials,
			);
			return {
				escalations,
				notify: createEscalationNotifier({ escalations, channels, otherwise }),
			};
		},
	};
}
