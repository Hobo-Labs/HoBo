import type { EventEnvelope, PrincipalRef } from "@hobo/core";
import { describe, expect, test } from "vitest";

import {
	CREDENTIAL_AUDIT_EVENT_PREFIXES,
	CREDENTIAL_AUDIT_EVENTS,
	CREDENTIAL_AUDIT_RETENTION,
	CREDENTIAL_AUDIT_RETENTION_FLOOR_DAYS,
	CREDENTIAL_AUDIT_RETENTION_FLOOR_MS,
	compactCredentialAuditStream,
	credentialAuditProjection,
	isCredentialAuditEvent,
} from "../src/index.js";

const ACTOR: PrincipalRef = { kind: "service", id: "yard/token-broker" };
const CORRELATION = "run:deploy-1";

let nextSeq = 0;

function envelope(
	type: string,
	data: Record<string, JsonValue>,
	overrides: Partial<EventEnvelope> = {},
): EventEnvelope {
	nextSeq += 1;
	return {
		id: `evt-${nextSeq}`,
		type,
		v: 1,
		streamId: "credential-audit/run-1",
		seq: nextSeq,
		ts: "2026-01-01T00:00:00.000Z",
		actor: ACTOR,
		tenant: "tenant-a",
		correlationId: CORRELATION,
		data,
		...overrides,
	} as EventEnvelope;
}

function rowOf(events: readonly EventEnvelope[], key = CORRELATION) {
	const snapshot = credentialAuditProjection.fold(events);
	return credentialAuditProjection.get(snapshot, key);
}

describe("the audit event classifier", () => {
	test("it accepts every family the projection folds", () => {
		for (const type of Object.values(CREDENTIAL_AUDIT_EVENTS)) {
			expect(isCredentialAuditEvent(envelope(type, {}))).toBe(true);
		}
	});

	test("every declared prefix is one the classifier honours", () => {
		for (const prefix of CREDENTIAL_AUDIT_EVENT_PREFIXES) {
			expect(isCredentialAuditEvent(envelope(`${prefix}Something`, {}))).toBe(
				true,
			);
		}
	});

	test("it rejects unrelated event types", () => {
		for (const type of ["deploy.Started", "resource.Created", "run.Finished"]) {
			expect(isCredentialAuditEvent(envelope(type, {}))).toBe(false);
		}
	});

	test("the match is on a prefix, not a substring", () => {
		expect(isCredentialAuditEvent(envelope("my.identity.Issued", {}))).toBe(
			false,
		);
	});

	test("the retention descriptor is never-compact", () => {
		expect(CREDENTIAL_AUDIT_RETENTION.neverCompact).toBe(true);
		expect(CREDENTIAL_AUDIT_RETENTION.class).toBe("security-audit");
	});

	test("the retention floor is seven years in both units", () => {
		expect(CREDENTIAL_AUDIT_RETENTION_FLOOR_DAYS).toBe(2555);
		expect(CREDENTIAL_AUDIT_RETENTION_FLOOR_MS).toBe(
			2555 * 24 * 60 * 60 * 1000,
		);
	});
});

describe("the correlation key", () => {
	test("an explicit correlationId on the envelope wins", () => {
		const row = rowOf(
			[
				envelope(
					CREDENTIAL_AUDIT_EVENTS.IdentityIssued,
					{ identityId: "svid-1", correlationId: "from-data" },
					{ correlationId: "from-envelope" },
				),
			],
			"from-envelope",
		);
		expect(row?.correlationId).toBe("from-envelope");
	});

	test("a correlationId in the data is used when the envelope has none", () => {
		const row = rowOf(
			[
				envelope(
					CREDENTIAL_AUDIT_EVENTS.IdentityIssued,
					{ identityId: "svid-1", correlationId: "from-data" },
					{ correlationId: undefined },
				),
			],
			"from-data",
		);
		expect(row?.identityIds).toEqual(["svid-1"]);
	});

	test("the grantId is the next fallback", () => {
		const row = rowOf(
			[
				envelope(
					CREDENTIAL_AUDIT_EVENTS.TokenGranted,
					{ grantId: "grant-1" },
					{ correlationId: undefined },
				),
				envelope(
					CREDENTIAL_AUDIT_EVENTS.TokenUsed,
					{ grantId: "grant-1" },
					{ correlationId: undefined },
				),
			],
			"grant-1",
		);
		expect(row?.grantCount).toBe(1);
		expect(row?.useCount).toBe(1);
	});

	test("the streamId is the last resort", () => {
		const row = rowOf(
			[
				envelope(
					CREDENTIAL_AUDIT_EVENTS.SessionStarted,
					{ sessionId: "sess-1" },
					{ correlationId: undefined, streamId: "stream-fallback" },
				),
			],
			"stream-fallback",
		);
		expect(row?.sessionIds).toEqual(["sess-1"]);
	});

	test("events with different correlations land in different rows", () => {
		const snapshot = credentialAuditProjection.fold([
			envelope(
				CREDENTIAL_AUDIT_EVENTS.IdentityIssued,
				{ identityId: "a" },
				{ correlationId: "run-a" },
			),
			envelope(
				CREDENTIAL_AUDIT_EVENTS.IdentityIssued,
				{ identityId: "b" },
				{ correlationId: "run-b" },
			),
		]);
		expect(credentialAuditProjection.query(snapshot)).toHaveLength(2);
		expect(
			credentialAuditProjection.get(snapshot, "run-a")?.identityIds,
		).toEqual(["a"]);
	});
});

describe("the grant lifecycle", () => {
	test("grant then use then revoke ends revoked with the reason recorded", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenGranted, {
				grantId: "g1",
				svidSubject: "spiffe://agent",
				tokenRef: "tokenref://g1",
				scope: { port: "db", resource: "shop", action: "write" },
			}),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenUsed, { grantId: "g1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenRevoked, {
				grantId: "g1",
				reason: "run finished",
			}),
		]);
		const grant = row?.grants.g1;
		expect(grant?.status).toBe("revoked");
		expect(grant?.revokedReason).toBe("run finished");
		expect(grant?.svidSubject).toBe("spiffe://agent");
		expect(grant?.scope).toEqual({
			port: "db",
			resource: "shop",
			action: "write",
		});
		expect(grant?.useCount).toBe(1);
	});

	test("a use after a revoke does not downgrade the status", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenGranted, { grantId: "g1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenRevoked, { grantId: "g1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenUsed, { grantId: "g1" }),
		]);
		expect(row?.grants.g1?.status).toBe("revoked");
		expect(row?.grants.g1?.useCount).toBe(1);
		expect(row?.grants.g1?.usedAt).toBeDefined();
		expect(row?.useCount).toBe(1);
	});

	test("a use with no preceding grant is folded anomaly-tolerantly", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenUsed, { grantId: "orphan" }),
		]);
		expect(row?.grants.orphan?.status).toBe("used");
		expect(row?.grants.orphan?.useCount).toBe(1);
		expect(row?.grantCount).toBe(0);
	});

	test("a revoke with no preceding grant still records the revocation", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenRevoked, {
				grantId: "orphan",
				reason: "emergency",
			}),
		]);
		expect(row?.grants.orphan?.status).toBe("revoked");
		expect(row?.revokeCount).toBe(1);
	});

	test("repeated uses accumulate on the grant and the row", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenGranted, { grantId: "g1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenUsed, { grantId: "g1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenUsed, { grantId: "g1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenUsed, { grantId: "g1" }),
		]);
		expect(row?.grants.g1?.useCount).toBe(3);
		expect(row?.useCount).toBe(3);
	});

	test("several grants on one correlation are tracked independently", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenGranted, { grantId: "g1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenGranted, { grantId: "g2" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenUsed, { grantId: "g2" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenRevoked, { grantId: "g1" }),
		]);
		expect(row?.grants.g1?.status).toBe("revoked");
		expect(row?.grants.g2?.status).toBe("used");
		expect(row?.grantCount).toBe(2);
	});

	test("optional grant fields are omitted rather than set undefined", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenGranted, { grantId: "g1" }),
		]);
		const grant = row?.grants.g1;
		expect(grant && "svidSubject" in grant).toBe(false);
		expect(grant && "tokenRef" in grant).toBe(false);
		expect(grant && "scope" in grant).toBe(false);
	});

	test("a revoke with no reason omits the field", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenRevoked, { grantId: "g1" }),
		]);
		const grant = row?.grants.g1;
		expect(grant?.status).toBe("revoked");
		expect(grant && "revokedReason" in grant).toBe(false);
	});

	test("a re-grant of the same id updates rather than duplicating", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenGranted, {
				grantId: "g1",
				tokenRef: "first",
			}),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenGranted, {
				grantId: "g1",
				tokenRef: "second",
			}),
		]);
		expect(Object.keys(row?.grants ?? {})).toEqual(["g1"]);
		expect(row?.grants.g1?.tokenRef).toBe("second");
		expect(row?.grantCount).toBe(2);
	});
});

describe("identity and session tracking", () => {
	test("identity ids are deduplicated across issue and rotate", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.IdentityIssued, { identityId: "i1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.IdentityRotated, { identityId: "i1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.IdentityRotated, { identityId: "i2" }),
		]);
		expect(row?.identityIds).toEqual(["i1", "i2"]);
		expect(row?.timeline).toHaveLength(3);
	});

	test("an SVID revocation is folded and counted", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.IdentityIssued, { identityId: "i1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.IdentityRevoked, {
				identityId: "i1",
				reason: "role-changed",
			}),
		]);
		expect(row?.identityIds).toEqual(["i1"]);
		expect(row?.timeline.map((entry) => entry.type)).toEqual([
			"identity.Issued",
			"identity.Revoked",
		]);
		expect(row?.revokeCount).toBe(1);
	});

	test("session ids are deduplicated across start and revoke", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.SessionStarted, { sessionId: "s1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.SessionRevoked, { sessionId: "s1" }),
		]);
		expect(row?.sessionIds).toEqual(["s1"]);
		expect(row?.timeline).toHaveLength(2);
	});

	test("connection ids are gathered from every connection event", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.ConnectionCreated, {
				connectionId: "c1",
			}),
			envelope(CREDENTIAL_AUDIT_EVENTS.ConnectionAuthorized, {
				connectionId: "c1",
			}),
			envelope(CREDENTIAL_AUDIT_EVENTS.ConnectionTokenIssued, {
				connectionId: "c1",
				grantId: "g1",
			}),
			envelope(CREDENTIAL_AUDIT_EVENTS.ConnectionNeedsReauth, {
				connectionId: "c2",
			}),
			envelope(CREDENTIAL_AUDIT_EVENTS.ConnectionRevoked, {
				connectionId: "c1",
			}),
		]);
		expect(row?.connectionIds).toEqual(["c1", "c2"]);
		expect(row?.timeline).toHaveLength(5);
	});

	test("a token grant carrying a connection id records the connection too", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenGranted, {
				grantId: "g1",
				connectionId: "c1",
			}),
		]);
		expect(row?.connectionIds).toEqual(["c1"]);
	});

	test("a connection-issued token event carries its grant onto the timeline", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.ConnectionTokenIssued, {
				connectionId: "c1",
				grantId: "g1",
			}),
		]);
		expect(row?.timeline[0]?.grantId).toBe("g1");
	});

	test("a connection-issued token event without a grant omits the field", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.ConnectionTokenIssued, {
				connectionId: "c1",
			}),
		]);
		const entry = row?.timeline[0];
		expect(entry && "grantId" in entry).toBe(false);
	});

	test("a missing connection id is ignored rather than recorded as undefined", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.ConnectionCreated, {}),
		]);
		expect(row?.connectionIds).toEqual([]);
		expect(row?.timeline).toHaveLength(1);
	});
});

describe("the migration event family", () => {
	const MIGRATION_TYPES = [
		CREDENTIAL_AUDIT_EVENTS.MigrationStarted,
		CREDENTIAL_AUDIT_EVENTS.DualLinked,
		CREDENTIAL_AUDIT_EVENTS.ShadowVerified,
		CREDENTIAL_AUDIT_EVENTS.DualConsistencyChecked,
		CREDENTIAL_AUDIT_EVENTS.MigrationProgressed,
		CREDENTIAL_AUDIT_EVENTS.Migrated,
		CREDENTIAL_AUDIT_EVENTS.MigrationCutover,
		CREDENTIAL_AUDIT_EVENTS.MigrationAborted,
		CREDENTIAL_AUDIT_EVENTS.MigrationCompensated,
	];

	test("every migration event type is folded", () => {
		const row = rowOf(
			MIGRATION_TYPES.map((type) => envelope(type, { migrationId: "m1" })),
		);
		expect(row?.migrationEventCount).toBe(MIGRATION_TYPES.length);
		expect(row?.timeline).toHaveLength(MIGRATION_TYPES.length);
	});

	test("migration ids are deduplicated but the event count is not", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.MigrationStarted, { migrationId: "m1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.DualLinked, { migrationId: "m1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.DualLinked, { migrationId: "m2" }),
		]);
		expect(row?.migrationIds).toEqual(["m1", "m2"]);
		expect(row?.migrationEventCount).toBe(3);
	});

	test("a migration event with no id still lands on the timeline", () => {
		const row = rowOf([envelope(CREDENTIAL_AUDIT_EVENTS.MigrationStarted, {})]);
		expect(row?.migrationIds).toEqual([]);
		expect(row?.timeline).toHaveLength(1);
		expect(row?.migrationEventCount).toBe(0);
	});
});

describe("config resolution and secret access", () => {
	test("config names are deduplicated and counted", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.ConfigResolved, {
				name: "DATABASE_URL",
				source: "provider-federation",
			}),
			envelope(CREDENTIAL_AUDIT_EVENTS.ConfigResolved, {
				name: "DATABASE_URL",
				source: "provider-federation",
			}),
			envelope(CREDENTIAL_AUDIT_EVENTS.ConfigResolved, { name: "REGION" }),
		]);
		expect(row?.configNames).toEqual(["DATABASE_URL", "REGION"]);
		expect(row?.configResolveCount).toBe(3);
	});

	test("a config event with no name is still counted", () => {
		const row = rowOf([envelope(CREDENTIAL_AUDIT_EVENTS.ConfigResolved, {})]);
		expect(row?.configNames).toEqual([]);
		expect(row?.configResolveCount).toBe(1);
	});

	test("secret value refs are recorded, deduplicated and counted", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.SecretAccessed, {
				name: "DB",
				valueRef: "secref://DB/v1",
				versionId: "v1",
			}),
			envelope(CREDENTIAL_AUDIT_EVENTS.SecretAccessed, {
				valueRef: "secref://DB/v1",
			}),
			envelope(CREDENTIAL_AUDIT_EVENTS.SecretAccessed, {
				valueRef: "secref://DB/v2",
			}),
		]);
		expect(row?.secretValueRefs).toEqual(["secref://DB/v1", "secref://DB/v2"]);
		expect(row?.secretAccessCount).toBe(3);
	});

	test("a secret access claiming plaintext is refused by the fold", () => {
		expect(() =>
			credentialAuditProjection.fold([
				envelope(CREDENTIAL_AUDIT_EVENTS.SecretAccessed, {
					valueRef: "secref://DB/v1",
					plaintextPresent: true,
				}),
			]),
		).toThrow(/plaintextPresent/);
	});

	test("plaintextPresent false or absent folds normally", () => {
		expect(() =>
			credentialAuditProjection.fold([
				envelope(CREDENTIAL_AUDIT_EVENTS.SecretAccessed, {
					valueRef: "a",
					plaintextPresent: false,
				}),
				envelope(CREDENTIAL_AUDIT_EVENTS.SecretAccessed, { valueRef: "b" }),
			]),
		).not.toThrow();
	});

	test("a secret access carrying a grant id joins it on the timeline", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.SecretAccessed, {
				valueRef: "secref://DB/v1",
				grantId: "g1",
			}),
		]);
		expect(row?.timeline[0]?.grantId).toBe("g1");
	});
});

describe("the timeline", () => {
	test("it preserves the sequence of every folded event", () => {
		const events = [
			envelope(CREDENTIAL_AUDIT_EVENTS.IdentityIssued, { identityId: "i1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenGranted, { grantId: "g1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenUsed, { grantId: "g1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenRevoked, { grantId: "g1" }),
		];
		const row = rowOf(events);
		expect(row?.timeline.map((t) => t.type)).toEqual(events.map((e) => e.type));
		expect(row?.timeline.map((t) => t.seq)).toEqual(events.map((e) => e.seq));
	});

	test("it records the events in fold order even when sequences are out of order", () => {
		const row = rowOf([
			envelope(
				CREDENTIAL_AUDIT_EVENTS.TokenUsed,
				{ grantId: "g1" },
				{ seq: 9 },
			),
			envelope(
				CREDENTIAL_AUDIT_EVENTS.TokenGranted,
				{ grantId: "g1" },
				{ seq: 2 },
			),
		]);
		expect(row?.timeline.map((t) => t.seq)).toEqual([9, 2]);
	});

	test("token events carry their grant id, identity events do not", () => {
		const row = rowOf([
			envelope(CREDENTIAL_AUDIT_EVENTS.IdentityIssued, { identityId: "i1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenGranted, { grantId: "g1" }),
		]);
		expect(row?.timeline[0] && "grantId" in row.timeline[0]).toBe(false);
		expect(row?.timeline[1]?.grantId).toBe("g1");
	});

	test("unrelated event types are not folded at all", () => {
		const snapshot = credentialAuditProjection.fold([
			envelope("deploy.Started", { deployId: "d1" }),
		]);
		expect(credentialAuditProjection.query(snapshot)).toHaveLength(0);
	});

	test("the read-set names every handled type", () => {
		expect([...credentialAuditProjection.readSet].sort()).toEqual(
			[...new Set(Object.values(CREDENTIAL_AUDIT_EVENTS))].sort(),
		);
	});
});

describe("the fold as a pure function", () => {
	test("folding the same events twice gives the same row", () => {
		const events = [
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenGranted, { grantId: "g1" }),
			envelope(CREDENTIAL_AUDIT_EVENTS.TokenUsed, { grantId: "g1" }),
		];
		expect(rowOf(events)).toEqual(rowOf(events));
	});

	test("folding does not mutate a previously produced row", () => {
		const first = [
			envelope(CREDENTIAL_AUDIT_EVENTS.IdentityIssued, { identityId: "i1" }),
		];
		const rowA = rowOf(first);
		const identitiesBefore = [...(rowA?.identityIds ?? [])];
		rowOf([
			...first,
			envelope(CREDENTIAL_AUDIT_EVENTS.IdentityIssued, { identityId: "i2" }),
		]);
		expect(rowA?.identityIds).toEqual(identitiesBefore);
	});

	test("an empty event list yields no rows", () => {
		const snapshot = credentialAuditProjection.fold([]);
		expect(credentialAuditProjection.query(snapshot)).toHaveLength(0);
	});

	test("the snapshot names the projection", () => {
		expect(credentialAuditProjection.fold([]).projection).toBe(
			"credential-audit",
		);
	});

	test("get returns undefined for a correlation that was never seen", () => {
		const snapshot = credentialAuditProjection.fold([
			envelope(CREDENTIAL_AUDIT_EVENTS.IdentityIssued, { identityId: "i1" }),
		]);
		expect(credentialAuditProjection.get(snapshot, "never")).toBeUndefined();
	});
});

describe("compaction against the retention floor", () => {
	function old(type: string): EventEnvelope {
		return envelope(type, {}, { ts: "2000-01-01T00:00:00.000Z" });
	}
	function recent(type: string): EventEnvelope {
		return envelope(type, {}, { ts: "2026-08-01T00:00:00.000Z" });
	}
	const NOW = Date.parse("2026-08-21T00:00:00.000Z");

	test("audit events survive compaction no matter how old", () => {
		const events = [
			old("identity.Issued"),
			old("token.Granted"),
			old("session.Started"),
			old("connection.Created"),
			old("config.Resolved"),
			old("secret.Accessed"),
		];
		const result = compactCredentialAuditStream(events, { now: NOW });
		expect(result.retained).toHaveLength(events.length);
		expect(result.droppedCount).toBe(0);
		expect(result.auditPreserved).toBe(true);
	});

	test("non-audit events older than the floor are dropped", () => {
		const result = compactCredentialAuditStream(
			[old("deploy.Started"), recent("deploy.Started")],
			{ now: NOW },
		);
		expect(result.droppedCount).toBe(1);
		expect(result.retained).toHaveLength(1);
		expect(result.auditPreserved).toBe(true);
	});

	test("non-audit events inside the floor are kept", () => {
		const result = compactCredentialAuditStream([recent("deploy.Started")], {
			now: NOW,
		});
		expect(result.droppedCount).toBe(0);
	});

	test("an event exactly at the floor is retained", () => {
		const ts = new Date(
			NOW - CREDENTIAL_AUDIT_RETENTION_FLOOR_MS,
		).toISOString();
		const result = compactCredentialAuditStream(
			[envelope("deploy.Started", {}, { ts })],
			{ now: NOW },
		);
		expect(result.droppedCount).toBe(0);
	});

	test("a custom retention floor is honoured", () => {
		const result = compactCredentialAuditStream([recent("deploy.Started")], {
			now: NOW,
			retentionFloorMs: 1000,
		});
		expect(result.droppedCount).toBe(1);
	});

	test("a mixed stream keeps every audit event and drops only stale others", () => {
		const result = compactCredentialAuditStream(
			[
				old("identity.Issued"),
				old("deploy.Started"),
				recent("token.Granted"),
				recent("deploy.Finished"),
			],
			{ now: NOW },
		);
		expect(result.retained.map((e) => e.type)).toEqual([
			"identity.Issued",
			"token.Granted",
			"deploy.Finished",
		]);
		expect(result.auditPreserved).toBe(true);
	});

	test("an empty stream compacts to an empty stream and still reports preserved", () => {
		const result = compactCredentialAuditStream([], { now: NOW });
		expect(result.retained).toEqual([]);
		expect(result.droppedCount).toBe(0);
		expect(result.auditPreserved).toBe(true);
	});

	test("compaction does not mutate the input", () => {
		const events = [old("deploy.Started"), old("identity.Issued")];
		compactCredentialAuditStream(events, { now: NOW });
		expect(events).toHaveLength(2);
	});
});

import type { JsonValue } from "../src/plan-types.js";
