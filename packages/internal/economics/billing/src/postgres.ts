import type { CueCheck } from "@hobo/core/cue";
import {
	DECIMAL_ZERO,
	formatDecimal,
	maxDecimal,
	subtractDecimal,
} from "@hobo/economics-calculator";
import { Pool, type PoolClient } from "pg";
import {
	checkAdmissionReference,
	checkAdmissionRequest,
	checkBillingDimension,
	checkBillingKey,
	checkBillingPeriodId,
	checkBillingTenantId,
	checkPlan,
	checkProviderCostBook,
	checkSubscription,
	checkSubscriptionEnd,
	checkTenantPeriod,
	checkUsageRecord,
	parseHeldAdmission,
	parseInvoice,
	parseInvoiceCharge,
	parsePlan,
} from "./_generated/cue/billing/parse.js";
import type {
	Invoice,
	InvoiceCharge,
	Plan,
	PlanMeter,
	PlannedUsage,
} from "./_generated/cue/billing/types.js";
import {
	buildInvoice,
	decimal,
	exceeds,
	expectedCosts,
	meterFor,
	onlyAddsMeters,
	type PeriodUsage,
} from "./invoice.js";
import { periodAfter, periodAt, periodEndsAtMs } from "./period.js";
import { createBillingSchema } from "./schema.js";
import {
	type BillingTimeouts,
	createBillingTransaction,
} from "./transactions.js";
import {
	type BillingDenialCode,
	BillingDeniedError,
	type BillingProvider,
	type MeterBalance,
	type ProviderChargeResult,
	type TenantBilling,
	type TenantBillingConnection,
	type UsageTotal,
} from "./types.js";

interface SubscriptionRow {
	effective_period: string;
	plan: Plan | null;
}

interface ChargeRow {
	provider_id: string;
	attempt: string;
	status: string;
	external_id: string | null;
	failure_code: string | null;
	updated_at: string;
}

interface BalanceRow {
	event_type: string;
	unit: string;
	used: string;
	reserved: string;
}

function deny(code: BillingDenialCode, message: string): never {
	throw new BillingDeniedError(code, message);
}

function accepted<Definition extends string, T>(
	check: CueCheck<Definition, T>,
) {
	if (check.ok) return check.value;
	return deny(
		"invalid",
		`invalid billing input: ${check.violations
			.map((violation) => `${violation.path || "/"} ${violation.message}`)
			.join("; ")}`,
	);
}

function plain(quantity: string): string {
	return formatDecimal(decimal(quantity));
}

function planIn(
	subscriptions: readonly SubscriptionRow[],
	periodId: string,
): Plan | undefined {
	return (
		subscriptions.filter((row) => row.effective_period <= periodId).at(-1)
			?.plan ?? undefined
	);
}

async function lockTenant(
	client: PoolClient,
	tenantId: string,
): Promise<{ currency: string } | undefined> {
	const result = await client.query<{ currency: string }>(
		"SELECT currency FROM hobo_billing_tenants WHERE tenant_id=$1 FOR UPDATE",
		[tenantId],
	);
	return result.rows[0];
}

async function readSubscriptions(
	client: PoolClient,
	tenantId: string,
): Promise<readonly SubscriptionRow[]> {
	const result = await client.query<SubscriptionRow>(
		'SELECT s.effective_period,p.plan FROM hobo_billing_subscriptions s LEFT JOIN hobo_billing_plans p ON p.plan_id=s.plan_id AND p.revision=s.plan_revision WHERE s.tenant_id=$1 ORDER BY s.effective_period COLLATE "C"',
		[tenantId],
	);
	return result.rows.map((row) => ({
		effective_period: row.effective_period,
		plan: row.plan === null ? null : parsePlan(row.plan),
	}));
}

async function lastClosedPeriod(
	client: PoolClient,
	tenantId: string,
): Promise<string | undefined> {
	const result = await client.query<{ period_id: string }>(
		'SELECT period_id FROM hobo_billing_invoices WHERE tenant_id=$1 ORDER BY period_id COLLATE "C" DESC LIMIT 1',
		[tenantId],
	);
	return result.rows[0]?.period_id;
}

async function readBalances(
	client: PoolClient,
	tenantId: string,
	periodId: string,
	excludedAdmission: string | null,
): Promise<(meter: PlanMeter) => MeterBalance> {
	const { rows } = await client.query<BalanceRow>(
		`WITH used AS (
			SELECT event_type,unit,SUM(quantity) AS quantity FROM hobo_billing_usage
			WHERE tenant_id=$1 AND period_id=$2 GROUP BY event_type,unit
		), drawn AS (
			SELECT u.admission_key,u.event_type,u.unit,SUM(u.quantity) AS quantity
			FROM hobo_billing_admissions a JOIN hobo_billing_usage u
				ON u.tenant_id=a.tenant_id AND u.admission_key=a.admission_key AND u.period_id=a.period_id
			WHERE a.tenant_id=$1 AND a.period_id=$2 AND a.released_at IS NULL
			GROUP BY u.admission_key,u.event_type,u.unit
		), reserved AS (
			SELECT p.event_type,p.unit,SUM(GREATEST(p.quantity-COALESCE(d.quantity,0),0)) AS quantity
			FROM hobo_billing_admissions a JOIN hobo_billing_admission_usage p
				ON p.tenant_id=a.tenant_id AND p.admission_key=a.admission_key
			LEFT JOIN drawn d
				ON d.admission_key=p.admission_key AND d.event_type=p.event_type AND d.unit=p.unit
			WHERE a.tenant_id=$1 AND a.period_id=$2 AND a.released_at IS NULL
				AND ($3::text IS NULL OR a.admission_key<>$3)
			GROUP BY p.event_type,p.unit
		)
		SELECT event_type,unit,COALESCE(used.quantity,0)::text AS used,COALESCE(reserved.quantity,0)::text AS reserved
		FROM used FULL JOIN reserved USING (event_type,unit)`,
		[tenantId, periodId, excludedAdmission],
	);
	return (meter) => {
		const row = rows.find(
			(candidate) =>
				candidate.event_type === meter.eventType &&
				candidate.unit === meter.unit,
		);
		return {
			...meter,
			usedQuantity: plain(row?.used ?? "0"),
			reservedQuantity: plain(row?.reserved ?? "0"),
		};
	};
}

async function readDrawn(
	client: PoolClient,
	tenantId: string,
	periodId: string,
	admissionKey: string,
): Promise<readonly UsageTotal[]> {
	const { rows } = await client.query<UsageTotal>(
		'SELECT event_type AS "eventType",unit,SUM(quantity)::text AS quantity FROM hobo_billing_usage WHERE tenant_id=$1 AND period_id=$2 AND admission_key=$3 GROUP BY event_type,unit',
		[tenantId, periodId, admissionKey],
	);
	return rows;
}

function quantityText(quantity: number): string {
	const text = String(
		Number.isInteger(quantity) ? quantity : Number(quantity.toPrecision(15)),
	);
	return text.includes("e") ? quantity.toFixed(12) : text;
}

async function heldAdmission(
	client: PoolClient,
	reference: { readonly tenantId: string; readonly admissionKey: string },
	periodId: string,
	usage: readonly PlannedUsage[],
): Promise<
	{ readonly planId: string; readonly planRevision: number } | undefined
> {
	const { rows } = await client.query<{
		plan_id: string;
		plan_revision: string;
		event_type: string;
		unit: string;
		same: boolean;
	}>(
		"SELECT a.plan_id,a.plan_revision,u.event_type,u.unit,COALESCE(u.quantity=p.quantity::numeric(38,12),false) AS same FROM hobo_billing_admissions a JOIN hobo_billing_admission_usage u USING(tenant_id,admission_key) LEFT JOIN jsonb_to_recordset($4::jsonb) AS p(event_type text,unit text,quantity text) USING(event_type,unit) WHERE a.tenant_id=$1 AND a.admission_key=$2 AND a.period_id=$3 AND a.released_at IS NULL",
		[
			reference.tenantId,
			reference.admissionKey,
			periodId,
			JSON.stringify(
				usage.map((item) => ({
					event_type: item.eventType,
					unit: item.unit,
					quantity: quantityText(item.quantity),
				})),
			),
		],
	);
	const [row] = rows;
	if (!row || rows.length !== usage.length || !rows.every((each) => each.same))
		return undefined;
	return { planId: row.plan_id, planRevision: Number(row.plan_revision) };
}

function undrawn(item: PlannedUsage, drawn: readonly UsageTotal[]): string {
	const used = drawn.find(
		(row) => row.eventType === item.eventType && row.unit === item.unit,
	);
	return formatDecimal(
		maxDecimal(
			subtractDecimal(
				decimal(quantityText(item.quantity)),
				decimal(used?.quantity ?? "0"),
			),
			DECIMAL_ZERO,
		),
	);
}

function mergePlannedUsage(
	usage: readonly PlannedUsage[],
): readonly PlannedUsage[] {
	const merged = new Map<string, PlannedUsage>();
	for (const item of usage) {
		const key = JSON.stringify([item.eventType, item.unit]);
		merged.set(key, {
			...item,
			quantity: item.quantity + (merged.get(key)?.quantity ?? 0),
		});
	}
	return [...merged.values()];
}

async function readInvoice(
	client: PoolClient,
	column: "invoice_id" | "tenant_id",
	value: string,
	periodId?: string,
): Promise<readonly Invoice[]> {
	const { rows } = await client.query<{ invoice: Invoice }>(
		`SELECT invoice FROM hobo_billing_invoices WHERE ${column}=$1 AND ($2::text IS NULL OR period_id=$2) ORDER BY period_id COLLATE "C"`,
		[value, periodId ?? null],
	);
	return rows.map((row) => parseInvoice(row.invoice));
}

function chargeFrom(invoiceId: string, row: ChargeRow): InvoiceCharge {
	return parseInvoiceCharge({
		invoiceId,
		providerId: row.provider_id,
		status: row.status,
		...(row.external_id === null ? undefined : { externalId: row.external_id }),
		...(row.failure_code === null
			? undefined
			: { failureCode: row.failure_code }),
		updatedAt: row.updated_at,
	});
}

export function createPostgresTenantBilling(
	options: BillingTimeouts & {
		readonly pool: Pool;
		readonly now?: () => string;
	},
): TenantBilling {
	const now = options.now ?? (() => new Date().toISOString());
	const transaction = createBillingTransaction(options.pool, options);

	let initializing: Promise<void> | undefined;
	async function initialize(): Promise<void> {
		initializing ??= transaction(createBillingSchema);
		try {
			await initializing;
		} catch (error) {
			initializing = undefined;
			throw error;
		}
	}

	async function run<T>(
		operation: (client: PoolClient) => Promise<T>,
	): Promise<T> {
		await initialize();
		return transaction(operation);
	}

	async function changeSubscription(
		client: PoolClient,
		tenantId: string,
		effectivePeriod: string,
		plan: Plan | null,
	): Promise<void> {
		const subscriptions = await readSubscriptions(client, tenantId);
		const existing = subscriptions.find(
			(row) => row.effective_period === effectivePeriod,
		);
		if (
			existing &&
			existing.plan?.planId === plan?.planId &&
			existing.plan?.revision === plan?.revision
		) {
			const later = subscriptions.some(
				(row) => row.effective_period > effectivePeriod,
			);
			if (plan || !later) return;
		}
		const current = planIn(subscriptions, effectivePeriod);
		if (!(current && plan && onlyAddsMeters(current, plan))) {
			const closed = await lastClosedPeriod(client, tenantId);
			if (closed !== undefined && effectivePeriod <= closed)
				deny("period-closed", `billing period ${effectivePeriod} is closed`);
			if (
				effectivePeriod <= periodAt(now()) &&
				(plan === null || current !== undefined)
			)
				deny(
					"period-started",
					"a started period accepts only a revision that adds meters",
				);
		}
		if (plan === null)
			await client.query(
				"DELETE FROM hobo_billing_subscriptions WHERE tenant_id=$1 AND effective_period>$2",
				[tenantId, effectivePeriod],
			);
		await client.query(
			"INSERT INTO hobo_billing_subscriptions(tenant_id,effective_period,plan_id,plan_revision) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,effective_period) DO UPDATE SET plan_id=EXCLUDED.plan_id,plan_revision=EXCLUDED.plan_revision",
			[tenantId, effectivePeriod, plan?.planId ?? null, plan?.revision ?? null],
		);
	}

	async function openCharge(
		client: PoolClient,
		invoiceId: string,
		provider: BillingProvider,
	): Promise<{ invoice: Invoice; attempt: string; charge: InvoiceCharge }> {
		const [invoice] = await readInvoice(client, "invoice_id", invoiceId);
		if (!invoice) return deny("invoice-unknown", "no invoice has this id");
		const { rows } = await client.query<ChargeRow>(
			"INSERT INTO hobo_billing_charges AS c(invoice_id,provider_id,attempt,status,updated_at) VALUES($1,$2,1,$3,$4) ON CONFLICT(invoice_id) DO UPDATE SET attempt=c.attempt+1 RETURNING provider_id,attempt,status,external_id,failure_code,updated_at",
			[
				invoiceId,
				provider.providerId,
				invoice.totalMinor === 0 ? "skipped" : "requested",
				now(),
			],
		);
		const row = rows[0];
		if (!row) throw new Error("invoice charge missing after insert");
		if (row.provider_id !== provider.providerId)
			deny(
				"provider-conflict",
				`invoice is already charged through ${row.provider_id}`,
			);
		return {
			invoice,
			attempt: row.attempt,
			charge: chargeFrom(invoiceId, row),
		};
	}

	async function recordCharge(
		client: PoolClient,
		invoiceId: string,
		attempt: string,
		result: ProviderChargeResult,
	): Promise<InvoiceCharge> {
		await client.query(
			"UPDATE hobo_billing_charges SET status=$2,external_id=COALESCE($3,external_id),failure_code=$6,updated_at=$4 WHERE invoice_id=$1 AND status<>'paid' AND (attempt=$5 OR $2='paid')",
			[
				invoiceId,
				result.status,
				result.externalId ?? null,
				now(),
				attempt,
				result.status === "failed" ? (result.failureCode ?? null) : null,
			],
		);
		const { rows } = await client.query<ChargeRow>(
			"SELECT provider_id,attempt,status,external_id,failure_code,updated_at FROM hobo_billing_charges WHERE invoice_id=$1",
			[invoiceId],
		);
		const row = rows[0];
		if (!row) throw new Error("invoice charge disappeared");
		return chargeFrom(invoiceId, row);
	}

	return {
		sinkId: "billing-postgres",
		initialize,
		async emit(event) {
			const usage = accepted(
				checkUsageRecord({
					usageKey: event.usageKey,
					tenantId: event.tenantId,
					eventType: event.eventType,
					unit: event.unit,
					resource: event.resource,
					quantity: event.quantity,
					timestamp: event.timestamp,
					...(event.attribution === undefined
						? undefined
						: { attribution: event.attribution }),
					...(event.admissionKey === undefined
						? undefined
						: { admissionKey: event.admissionKey }),
				}),
			);
			await run(async (client) => {
				const inserted = await client.query(
					"INSERT INTO hobo_billing_usage(tenant_id,usage_key,event_type,unit,resource,quantity,occurred_at,period_id,attribution,admission_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(tenant_id,usage_key) DO NOTHING",
					[
						usage.tenantId,
						usage.usageKey,
						usage.eventType,
						usage.unit,
						usage.resource,
						String(usage.quantity),
						usage.timestamp,
						periodAt(usage.timestamp),
						usage.attribution ? JSON.stringify(usage.attribution) : null,
						usage.admissionKey ?? null,
					],
				);
				if (inserted.rowCount === 1) return;
				const { rows } = await client.query<{ same: boolean }>(
					"SELECT event_type=$3 AND unit=$4 AND resource=$5 AS same FROM hobo_billing_usage WHERE tenant_id=$1 AND usage_key=$2",
					[
						usage.tenantId,
						usage.usageKey,
						usage.eventType,
						usage.unit,
						usage.resource,
					],
				);
				if (rows[0]?.same !== true)
					deny("usage-conflict", "usage key belongs to different usage");
			});
		},
		async publishPlan(input) {
			const plan = accepted(checkPlan(input));
			if (
				new Set(
					plan.meters.map((meter) =>
						JSON.stringify([meter.eventType, meter.unit]),
					),
				).size !== plan.meters.length
			)
				deny("invalid", "a plan has one meter for each event type and unit");
			return run(async (client) => {
				await client.query(
					"INSERT INTO hobo_billing_plans(plan_id,revision,plan) VALUES($1,$2,$3) ON CONFLICT(plan_id,revision) DO NOTHING",
					[plan.planId, plan.revision, JSON.stringify(plan)],
				);
				const { rows } = await client.query<{ same: boolean }>(
					"SELECT plan=$3::jsonb AS same FROM hobo_billing_plans WHERE plan_id=$1 AND revision=$2",
					[plan.planId, plan.revision, JSON.stringify(plan)],
				);
				if (rows[0]?.same !== true)
					deny(
						"plan-conflict",
						"a published plan revision cannot change; publish a new revision",
					);
				return plan;
			});
		},
		async subscribe(input) {
			const subscription = accepted(checkSubscription(input));
			return run(async (client) => {
				const { rows } = await client.query<{ plan: Plan }>(
					"SELECT plan FROM hobo_billing_plans WHERE plan_id=$1 AND revision=$2",
					[subscription.planId, subscription.planRevision],
				);
				if (!rows[0]) deny("plan-unknown", "plan revision is not published");
				const plan = parsePlan(rows[0]?.plan);
				await client.query(
					"INSERT INTO hobo_billing_tenants(tenant_id,currency) VALUES($1,$2) ON CONFLICT(tenant_id) DO NOTHING",
					[subscription.tenantId, plan.currency],
				);
				const tenant = await lockTenant(client, subscription.tenantId);
				if (tenant?.currency !== plan.currency)
					deny("currency-conflict", "a tenant is billed in one currency");
				await changeSubscription(
					client,
					subscription.tenantId,
					subscription.effectivePeriod,
					plan,
				);
				return subscription;
			});
		},
		async endSubscription(input) {
			const end = accepted(checkSubscriptionEnd(input));
			await run(async (client) => {
				if (!(await lockTenant(client, end.tenantId)))
					deny("no-plan", "tenant has no plan");
				await changeSubscription(
					client,
					end.tenantId,
					end.effectivePeriod,
					null,
				);
			});
		},
		async readUsage(input) {
			const { tenantId, periodId } = accepted(
				checkTenantPeriod({
					tenantId: input.tenantId,
					periodId: input.periodId,
				}),
			);
			const groupBy =
				input.groupBy === undefined
					? null
					: accepted(checkBillingDimension(input.groupBy));
			return run(async (client) => {
				const { rows } = await client.query<{
					event_type: string;
					unit: string;
					group_value: string | null;
					quantity: string;
				}>(
					"SELECT event_type,unit,attribution->>$3::text AS group_value,SUM(quantity)::text AS quantity FROM hobo_billing_usage WHERE tenant_id=$1 AND period_id=$2 GROUP BY 1,2,3 ORDER BY 1,2,3",
					[tenantId, periodId, groupBy],
				);
				return rows.map(
					(row): UsageTotal => ({
						eventType: row.event_type,
						unit: row.unit,
						quantity: plain(row.quantity),
						...(row.group_value === null
							? undefined
							: { group: row.group_value }),
					}),
				);
			});
		},
		async readPlanUsage(input) {
			const { tenantId, periodId } = accepted(checkTenantPeriod(input));
			return run(async (client) => {
				const plan = planIn(
					await readSubscriptions(client, tenantId),
					periodId,
				);
				if (!plan) return undefined;
				const balanceOf = await readBalances(client, tenantId, periodId, null);
				return {
					planId: plan.planId,
					planRevision: plan.revision,
					meters: plan.meters.map(balanceOf),
				};
			});
		},
		async listHeldAdmissions(input) {
			const { tenantId, periodId } = accepted(checkTenantPeriod(input));
			return run(async (client) => {
				const { rows } = await client.query<{
					admission_key: string;
					plan_id: string;
					plan_revision: string;
					admitted_at: string;
				}>(
					"SELECT admission_key,plan_id,plan_revision,admitted_at FROM hobo_billing_admissions WHERE tenant_id=$1 AND period_id=$2 AND released_at IS NULL ORDER BY admitted_at,admission_key",
					[tenantId, periodId],
				);
				return rows.map((row) =>
					parseHeldAdmission({
						admissionKey: row.admission_key,
						planId: row.plan_id,
						planRevision: Number(row.plan_revision),
						admittedAt: row.admitted_at,
					}),
				);
			});
		},
		async admit(input) {
			const request = accepted(checkAdmissionRequest(input));
			const usage = mergePlannedUsage(request.usage);
			const periodId = periodAt(request.at);
			return run(async (client) => {
				const tenant = await lockTenant(client, request.tenantId);
				const replayed = await heldAdmission(client, request, periodId, usage);
				if (replayed)
					return {
						verdict: "allow" as const,
						...replayed,
						admission: "existing" as const,
					};
				const plan = tenant
					? planIn(await readSubscriptions(client, request.tenantId), periodId)
					: undefined;
				if (!plan)
					return {
						verdict: "deny" as const,
						code: "plan.missing" as const,
						reason: `tenant has no plan for ${periodId}`,
					};
				const { rows } = await client.query<{ released_at: string | null }>(
					"SELECT released_at FROM hobo_billing_admissions WHERE tenant_id=$1 AND admission_key=$2",
					[request.tenantId, request.admissionKey],
				);
				const held = rows[0]?.released_at === null;
				if (rows[0] && !held) {
					const metered = await client.query(
						"SELECT 1 FROM hobo_billing_usage WHERE tenant_id=$1 AND admission_key=$2 LIMIT 1",
						[request.tenantId, request.admissionKey],
					);
					if (metered.rowCount !== 0)
						deny(
							"admission-released",
							"admission key belongs to finished, metered work",
						);
				}
				const balanceOf = await readBalances(
					client,
					request.tenantId,
					periodId,
					request.admissionKey,
				);
				const drawn = await readDrawn(
					client,
					request.tenantId,
					periodId,
					request.admissionKey,
				);
				for (const item of usage) {
					const meter = meterFor(plan, item);
					if (!meter)
						return {
							verdict: "deny" as const,
							code: "plan.not-included" as const,
							reason: `plan ${plan.planId} does not include ${item.eventType} (${item.unit})`,
						};
					const balance = balanceOf(meter);
					if (
						meter.limitQuantity !== undefined &&
						exceeds(
							balance.usedQuantity,
							balance.reservedQuantity,
							undrawn(item, drawn),
							meter.limitQuantity,
						)
					)
						return {
							verdict: "deny" as const,
							code: "plan.limit-exceeded" as const,
							reason: `plan ${plan.planId} limits ${item.eventType} to ${meter.limitQuantity} ${item.unit} in ${periodId}; ${balance.usedQuantity} used and ${balance.reservedQuantity} reserved`,
						};
				}
				await client.query(
					"INSERT INTO hobo_billing_admissions(tenant_id,admission_key,period_id,plan_id,plan_revision,admitted_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,admission_key) DO UPDATE SET period_id=EXCLUDED.period_id,plan_id=EXCLUDED.plan_id,plan_revision=EXCLUDED.plan_revision,admitted_at=EXCLUDED.admitted_at,released_at=NULL",
					[
						request.tenantId,
						request.admissionKey,
						periodId,
						plan.planId,
						plan.revision,
						request.at,
					],
				);
				await client.query(
					"DELETE FROM hobo_billing_admission_usage WHERE tenant_id=$1 AND admission_key=$2",
					[request.tenantId, request.admissionKey],
				);
				for (const item of usage)
					await client.query(
						"INSERT INTO hobo_billing_admission_usage(tenant_id,admission_key,event_type,unit,quantity) VALUES($1,$2,$3,$4,$5)",
						[
							request.tenantId,
							request.admissionKey,
							item.eventType,
							item.unit,
							quantityText(item.quantity),
						],
					);
				return {
					verdict: "allow" as const,
					planId: plan.planId,
					planRevision: plan.revision,
					admission: held ? ("existing" as const) : ("created" as const),
				};
			});
		},
		async release(input) {
			const reference = accepted(
				checkAdmissionReference({
					tenantId: input.tenantId,
					admissionKey: input.admissionKey,
				}),
			);
			return run(async (client) => {
				await lockTenant(client, reference.tenantId);
				const freed = await client.query(
					"UPDATE hobo_billing_admissions SET released_at=$3 WHERE tenant_id=$1 AND admission_key=$2 AND released_at IS NULL",
					[reference.tenantId, reference.admissionKey, now()],
				);
				return freed.rowCount === 1;
			});
		},
		async closePeriod(input) {
			const { tenantId, periodId } = accepted(checkTenantPeriod(input));
			const closedAt = now();
			if (Date.parse(closedAt) < periodEndsAtMs(periodId))
				deny("period-open", `billing period ${periodId} has not ended`);
			return run(async (client) => {
				const tenant = await lockTenant(client, tenantId);
				if (!tenant) return deny("no-plan", "tenant has no plan");
				const [existing] = await readInvoice(
					client,
					"tenant_id",
					tenantId,
					periodId,
				);
				if (existing) return existing;
				const subscriptions = await readSubscriptions(client, tenantId);
				const closed = await lastClosedPeriod(client, tenantId);
				if (closed !== undefined && periodId < closed)
					deny("period-closed", `a period after ${periodId} is closed`);
				for (
					let earlier =
						closed === undefined
							? (subscriptions[0]?.effective_period ?? periodId)
							: periodAfter(closed);
					earlier < periodId;
					earlier = periodAfter(earlier)
				)
					if (planIn(subscriptions, earlier))
						deny(
							"earlier-period-open",
							`close billing period ${earlier} before ${periodId}`,
						);
				const open = await client.query<{ period_id: string }>(
					"SELECT DISTINCT period_id FROM hobo_billing_usage WHERE tenant_id=$1 AND invoiced_period IS NULL AND period_id<=$2",
					[tenantId, periodId],
				);
				const billed = await client.query(
					"UPDATE hobo_billing_usage SET invoiced_period=$2 WHERE tenant_id=$1 AND invoiced_period IS NULL AND period_id=ANY($3)",
					[
						tenantId,
						periodId,
						open.rows
							.map((row) => row.period_id)
							.filter((candidate) => planIn(subscriptions, candidate)),
					],
				);
				if (billed.rowCount === 0 && !planIn(subscriptions, periodId))
					deny(
						"nothing-to-invoice",
						`tenant has no plan in ${periodId} and no late usage`,
					);
				const { rows } = await client.query<{
					period_id: string;
					event_type: string;
					unit: string;
					prior: string;
					total: string;
				}>(
					"SELECT period_id,event_type,unit,COALESCE(SUM(quantity) FILTER (WHERE invoiced_period<>$2),0)::text AS prior,SUM(quantity)::text AS total FROM hobo_billing_usage WHERE tenant_id=$1 AND invoiced_period IS NOT NULL AND period_id IN (SELECT period_id FROM hobo_billing_usage WHERE tenant_id=$1 AND invoiced_period=$2) GROUP BY 1,2,3 HAVING bool_or(invoiced_period=$2) ORDER BY 1,2,3",
					[tenantId, periodId],
				);
				const invoice = buildInvoice({
					tenantId,
					periodId,
					currency: tenant.currency,
					closedAt,
					planAt: (candidate) => planIn(subscriptions, candidate),
					usage: rows.map(
						(row): PeriodUsage => ({
							periodId: row.period_id,
							eventType: row.event_type,
							unit: row.unit,
							priorQuantity: row.prior,
							totalQuantity: row.total,
						}),
					),
				});
				await client.query(
					"INSERT INTO hobo_billing_invoices(invoice_id,tenant_id,period_id,invoice) VALUES($1,$2,$3,$4)",
					[invoice.invoiceId, tenantId, periodId, JSON.stringify(invoice)],
				);
				return invoice;
			});
		},
		async listInvoices(input) {
			const tenantId = accepted(checkBillingTenantId(input));
			return run((client) => readInvoice(client, "tenant_id", tenantId));
		},
		async chargeInvoice(input, provider) {
			const invoiceId = accepted(checkBillingKey(input));
			const { invoice, attempt, charge } = await run((client) =>
				openCharge(client, invoiceId, provider),
			);
			if (charge.status === "paid" || charge.status === "skipped")
				return charge;
			const result = await provider.charge(invoice);
			return run((client) => recordCharge(client, invoiceId, attempt, result));
		},
		async expectProviderCosts(input) {
			const periodId = accepted(checkBillingPeriodId(input.periodId));
			const tenantId =
				input.tenantId === undefined
					? null
					: accepted(checkBillingTenantId(input.tenantId));
			const costBook = accepted(checkProviderCostBook(input.costBook));
			return run(async (client) => {
				const { rows } = await client.query<{
					event_type: string;
					unit: string;
					quantity: string;
				}>(
					"SELECT event_type,unit,SUM(quantity)::text AS quantity FROM hobo_billing_usage WHERE period_id=$1 AND ($2::text IS NULL OR tenant_id=$2) GROUP BY 1,2 ORDER BY 1,2",
					[periodId, tenantId],
				);
				return expectedCosts(
					rows.map((row) => ({
						eventType: row.event_type,
						unit: row.unit,
						quantity: row.quantity,
					})),
					costBook,
				);
			});
		},
	};
}

export function openPostgresTenantBilling({
	connectionString,
	maxConnections = 4,
	...timeouts
}: BillingTimeouts & {
	readonly connectionString: string;
	readonly maxConnections?: number;
}): TenantBillingConnection {
	const pool = new Pool({
		connectionString,
		max: maxConnections,
		connectionTimeoutMillis: timeouts.connectionTimeoutMs ?? 5000,
	});
	pool.on("error", () => undefined);
	return {
		billing: createPostgresTenantBilling({ ...timeouts, pool }),
		close: () => pool.end(),
	};
}
