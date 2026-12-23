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
import type { OpenedSecretStore } from "@hobo/ci";
import type { DurableEventStore, HttpTransport } from "@hobo/core";
import { createCdOwnerSessions } from "./cd-release-session.js";
import {
	OWNER_CREDENTIAL_SCHEME,
	OwnerCredentialUnavailable,
	type OwnerStoreSessions,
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

export type OnCall = Readonly<{
	escalations: Escalations;
	notify: NotificationPort;
}>;

export type OnCallComposer = (
	scope: Readonly<{ telemetry: TelemetrySink; otherwise: NotificationPort }>,
) => OnCall;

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

type OnCallStore = Pick<
	OwnerStoreSessions,
	"establish" | "credentials" | "close"
>;

export type OnCallSession = Readonly<{
	credentials: CredentialResolver;
	close(): Promise<void>;
}>;

export async function openOnCallSession(
	input: Readonly<{ cwd: string; env: NodeJS.ProcessEnv; simulate: boolean }>,
	open: (
		input: Readonly<{ cwd: string; env: NodeJS.ProcessEnv }>,
	) => OnCallStore = createCdOwnerSessions,
): Promise<Outcome<OnCallSession | undefined>> {
	const refs = onCallCredentialRefs(input.env);
	if (input.simulate || refs.length === 0)
		return { ok: true, value: undefined };
	const sessions = open(input);
	const established = await sessions
		.establish(input.cwd, "cd")
		.catch(() => undefined);
	if (established?.status !== "established") {
		await sessions.close();
		return {
			ok: false,
			reasons: [
				create(ReasonRecordSchema, {
					code: "cd-on-call-store-unavailable",
					message:
						"On-call paging is set, but the owner's secret store did not open.",
					remediation:
						"Choose and sign in to the owner's secret store (HoBo MCP choose_secret_store), then start the service again.",
				}),
			],
		};
	}
	return {
		ok: true,
		value: {
			credentials: onlyOnCall(refs, sessions.credentials(input.cwd, "cd")),
			close: () => sessions.close(),
		},
	};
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
	const channels = new Map([
		[read(ON_CALL_ENV.channel) ?? DEFAULT_CHANNEL, policy.value],
	]);
	const deps = { config, credentials: input.credentials, http: input.http };
	return {
		ok: true,
		value: ({ telemetry, otherwise }) => {
			const escalations = createEscalations({
				store: input.store,
				rotation: createPagerDutyRotation(deps),
				receiver: createPagerDutyReceiver(deps),
				telemetry,
			});
			return {
				escalations,
				notify: createEscalationNotifier({ escalations, channels, otherwise }),
			};
		},
	};
}
