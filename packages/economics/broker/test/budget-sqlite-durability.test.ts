import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	BudgetEntitlementSchema,
	BudgetLedgerSnapshotSchema,
	createSqliteBudgetAdmissionAuthority,
} from "../src/index.js";

const snapshot = create(BudgetLedgerSnapshotSchema, {
	identity: {
		tenantId: "tenant",
		budgetId: "budget",
		periodId: "period",
		policyRevision: "r1",
	},
	limitMicros: 100,
	observedAt: "2026-01-01T00:00:00Z",
	validUntil: "2027-01-01T00:00:00Z",
});

describe("durable SQLite budget authority", () => {
	it.each([
		":memory:",
		"file::memory:?cache=shared",
		"file:budget-memory?mode=memory&cache=shared",
		"",
	])("rejects memory-backed path %j", (path) => {
		expect(() => {
			const authority = createSqliteBudgetAdmissionAuthority({
				path,
				snapshot,
			});
			authority.close();
		}).toThrow();
	});

	it("rejects a persisted entitlement without a kind instead of reseeding it", () => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-budget-kind-"));
		const path = join(directory, "budget.db");
		const seed = create(BudgetLedgerSnapshotSchema, {
			...snapshot,
			entitlements: [
				create(BudgetEntitlementSchema, {
					kind: "credit",
					bucketId: "credit",
					unit: "micros",
					periodId: "period",
					remainingUnits: 10,
					observedAt: snapshot.observedAt,
					validUntil: snapshot.validUntil,
				}),
			],
		});
		try {
			const first = createSqliteBudgetAdmissionAuthority({
				path,
				snapshot: seed,
			});
			first.close();
			const database = new DatabaseSync(path);
			try {
				database.exec(
					"UPDATE budget_base SET body=json_remove(body, '$.entitlements[0].kind') WHERE id=1",
				);
			} finally {
				database.close();
			}
			const reopened = createSqliteBudgetAdmissionAuthority({
				path,
				snapshot: seed,
			});
			try {
				expect(() => reopened.read("2026-01-02T00:00:00Z")).toThrow(
					"entitlement scope",
				);
			} finally {
				reopened.close();
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
