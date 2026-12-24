import type { PoolClient } from "pg";

const TABLES = [
	"CREATE TABLE hobo_billing_plans (plan_id text NOT NULL, revision bigint NOT NULL, plan jsonb NOT NULL, PRIMARY KEY (plan_id, revision))",
	"CREATE TABLE hobo_billing_tenants (tenant_id text PRIMARY KEY, currency text NOT NULL)",
	"CREATE TABLE hobo_billing_subscriptions (tenant_id text NOT NULL REFERENCES hobo_billing_tenants(tenant_id), effective_period text NOT NULL, plan_id text, plan_revision bigint, PRIMARY KEY (tenant_id, effective_period), FOREIGN KEY (plan_id, plan_revision) REFERENCES hobo_billing_plans(plan_id, revision))",
	"CREATE TABLE hobo_billing_usage (tenant_id text NOT NULL, usage_key text NOT NULL, event_type text NOT NULL, unit text NOT NULL, resource text NOT NULL, quantity numeric(38,12) NOT NULL CHECK (quantity >= 0), occurred_at text NOT NULL, period_id text NOT NULL, attribution jsonb, admission_key text, invoiced_period text, PRIMARY KEY (tenant_id, usage_key))",
	"CREATE INDEX hobo_billing_usage_period ON hobo_billing_usage (period_id, tenant_id, event_type, unit) INCLUDE (quantity)",
	"CREATE INDEX hobo_billing_usage_open ON hobo_billing_usage (tenant_id, period_id) WHERE invoiced_period IS NULL",
	"CREATE INDEX hobo_billing_usage_invoiced ON hobo_billing_usage (tenant_id, invoiced_period, period_id) WHERE invoiced_period IS NOT NULL",
	"CREATE INDEX hobo_billing_usage_admission ON hobo_billing_usage (tenant_id, admission_key) WHERE admission_key IS NOT NULL",
	"CREATE TABLE hobo_billing_admissions (tenant_id text NOT NULL REFERENCES hobo_billing_tenants(tenant_id), admission_key text NOT NULL, period_id text NOT NULL, plan_id text NOT NULL, plan_revision bigint NOT NULL, admitted_at text NOT NULL, released_at text, PRIMARY KEY (tenant_id, admission_key))",
	"CREATE INDEX hobo_billing_admissions_held ON hobo_billing_admissions (tenant_id, period_id) WHERE released_at IS NULL",
	"CREATE TABLE hobo_billing_admission_usage (tenant_id text NOT NULL, admission_key text NOT NULL, event_type text NOT NULL, unit text NOT NULL, quantity numeric(38,12) NOT NULL, PRIMARY KEY (tenant_id, admission_key, event_type, unit), FOREIGN KEY (tenant_id, admission_key) REFERENCES hobo_billing_admissions(tenant_id, admission_key))",
	"CREATE TABLE hobo_billing_invoices (invoice_id text PRIMARY KEY, tenant_id text NOT NULL REFERENCES hobo_billing_tenants(tenant_id), period_id text NOT NULL, invoice jsonb NOT NULL, UNIQUE (tenant_id, period_id))",
	"CREATE TABLE hobo_billing_charges (invoice_id text PRIMARY KEY REFERENCES hobo_billing_invoices(invoice_id), provider_id text NOT NULL, attempt bigint NOT NULL, status text NOT NULL, external_id text, failure_code text, updated_at text NOT NULL)",
];

async function schemaExists(client: PoolClient): Promise<boolean> {
	const result = await client.query<{ present: boolean }>(
		"SELECT to_regclass('hobo_billing_charges') IS NOT NULL AS present",
	);
	return result.rows[0]?.present === true;
}

export async function createBillingSchema(client: PoolClient): Promise<void> {
	if (await schemaExists(client)) return;
	await client.query(
		"SELECT pg_advisory_xact_lock(hashtext('hobo-billing-schema-v1'))",
	);
	if (await schemaExists(client)) return;
	for (const statement of TABLES) await client.query(statement);
}
