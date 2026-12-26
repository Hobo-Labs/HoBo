import type { CommandResult } from "@hobo/commands";
import { parseTenantId } from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";
import {
	BillingDeniedError,
	type BillingProvider,
	BillingUnavailableError,
	openPostgresTenantBilling,
	parseBillingKey,
	parsePlan,
	parseProviderCostBook,
	parseSubscription,
	parseSubscriptionEnd,
	parseTenantPeriod,
	type TenantBilling,
} from "@hobo/economics-billing";
import { createStripeBillingProvider } from "@hobo/fleet-connectivity";
import { z } from "zod";
import { createCdOwnerSessions } from "./cd-release-session.js";
import { reconcileProviderCharges } from "./hosted-billing.js";
import { parsedBy } from "./parsed-by.js";
import {
	type ReleaseStore,
	stopReleasesForCharge,
} from "./release-operations.js";

const DATABASE_ENTRY = "HOBO_BILLING_DATABASE_URL";
const STRIPE_ENTRY = "HOBO_BILLING_STRIPE_KEY";

export interface BillingHost {
	readonly billing: TenantBilling;
	provider(): Promise<BillingProvider>;
	close(): Promise<void>;
}

export type OpenBillingHost = (input: {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}) => Promise<BillingHost | undefined>;

export const openBillingHost: OpenBillingHost = async (input) => {
	const sessions = createCdOwnerSessions(input);
	try {
		const session = await sessions.establish(input.cwd, "cd");
		if (session.status !== "established") {
			await sessions.close();
			return undefined;
		}
		const read = async (name: string) =>
			(
				await sessions
					.credentials(input.cwd, "cd")
					.resolve(`owner://${name}`, "tenant-billing")
			).token;
		const connectionString = await read(DATABASE_ENTRY);
		if (!connectionString)
			throw new Error(`owner://${DATABASE_ENTRY} is empty`);
		const store = openPostgresTenantBilling({
			connectionString,
			statementTimeoutMs: 60_000,
			transactionTimeoutMs: 60_000,
		});
		return {
			billing: store.billing,
			async provider() {
				const secretKey = await read(STRIPE_ENTRY);
				if (!secretKey) throw new Error(`owner://${STRIPE_ENTRY} is empty`);
				return createStripeBillingProvider({ secretKey });
			},
			async close() {
				await store.close();
				await sessions.close();
			},
		};
	} catch (error) {
		await sessions.close();
		throw error;
	}
};

const tenant = z.string().transform((value, context) => {
	try {
		return parseTenantId(value);
	} catch (error) {
		context.addIssue({
			code: "custom",
			message: error instanceof Error ? error.message : "invalid tenant",
		});
		return z.NEVER;
	}
});
const period = parsedBy(parseTenantPeriod);
const Operation = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("publish-plan"),
		plan: parsedBy(parsePlan),
	}),
	z.strictObject({
		action: z.literal("subscribe"),
		subscription: parsedBy(parseSubscription),
	}),
	z.strictObject({
		action: z.literal("end-subscription"),
		end: parsedBy(parseSubscriptionEnd),
	}),
	z.strictObject({ action: z.literal("usage"), period }),
	z.strictObject({ action: z.literal("close"), period }),
	z.strictObject({
		action: z.literal("release"),
		tenantId: tenant,
		admissionKey: z.string(),
	}),
	z.strictObject({ action: z.literal("invoices"), tenantId: tenant }),
	z.strictObject({
		action: z.literal("charge"),
		invoiceId: parsedBy(parseBillingKey),
	}),
	z.strictObject({
		action: z.literal("reconcile"),
		periodId: z.string(),
		tenantId: z.string().optional(),
		costBook: parsedBy(parseProviderCostBook),
		observedThrough: z.iso.datetime(),
		toleranceBasisPoints: z.int().min(0).max(10_000).optional(),
		charges: z.array(
			z.strictObject({
				resource: z.string().min(1),
				minorUnits: z.int(),
				currency: z.string().regex(/^[A-Z]{3}$/u),
			}),
		),
	}),
]);

class BillingRefusal extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

async function runBillingOperation(
	host: BillingHost,
	operation: z.infer<typeof Operation>,
	releases: ReleaseStore,
	nowMs: () => number,
): Promise<object> {
	const { billing } = host;
	await billing.initialize();
	switch (operation.action) {
		case "publish-plan":
			return billing.publishPlan(operation.plan);
		case "subscribe":
			return billing.subscribe(operation.subscription);
		case "end-subscription": {
			await billing.endSubscription(operation.end);
			return operation.end;
		}
		case "usage": {
			const { period } = operation;
			const [usage, plan, held] = await Promise.all([
				billing.readUsage(period),
				billing.readPlanUsage(period),
				billing.listHeldAdmissions(period),
			]);
			return { usage, plan, held };
		}
		case "close":
			return billing.closePeriod(operation.period);
		case "release": {
			const reference = {
				tenantId: operation.tenantId,
				admissionKey: operation.admissionKey,
			};
			if (!(await billing.release(reference)))
				throw new BillingRefusal(
					"admission-not-held",
					`${operation.admissionKey} is not held for this tenant`,
				);
			return reference;
		}
		case "invoices":
			return billing.listInvoices(operation.tenantId);
		case "charge": {
			const charge = await billing.chargeInvoice(
				operation.invoiceId,
				await host.provider(),
			);
			if (charge.status === "failed")
				throw new BillingRefusal(
					"charge-failed",
					`the payment provider refused ${charge.invoiceId}: ${charge.failureCode ?? "no reason given"}`,
				);
			return charge;
		}
		case "reconcile": {
			const { action: _action, ...input } = operation;
			const report = await reconcileProviderCharges({ billing, nowMs }, input);
			return {
				...report,
				stoppedReleases:
					report.unexpected.length === 0
						? []
						: await stopReleasesForCharge(
								releases,
								`${input.periodId}: ${report.unexpected.join("; ")}`
									.replace(/[\s\p{Cc}]+/gu, " ")
									.trim(),
								nowMs(),
							),
			};
		}
	}
}

function refused(
	status: string,
	code: string,
	message: string,
	remediation: string,
): CommandResult {
	return {
		ok: false,
		status,
		code,
		message: `hobo broker billing: ${message}`,
		remediation: [remediation],
		data: { command: "broker", subcommand: "billing" },
	};
}

export async function billingCommand(input: {
	readonly request: JsonValue;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly releases: ReleaseStore;
	readonly open?: OpenBillingHost;
	readonly nowMs?: () => number;
}): Promise<CommandResult> {
	const parsed = Operation.safeParse(input.request);
	if (!parsed.success)
		return refused(
			"invalid_input",
			"HOBO_BILLING_INVALID",
			z.prettifyError(parsed.error),
			"Fix the request document and retry.",
		);
	const host = await (input.open ?? openBillingHost)(input);
	if (!host)
		return refused(
			"sign_in_needed",
			"HOBO_BILLING_SIGN_IN",
			"the owner store session is not established",
			"Sign in to the CD owner store, then retry.",
		);
	try {
		const result = await runBillingOperation(
			host,
			parsed.data,
			input.releases,
			input.nowMs ?? Date.now,
		);
		return {
			ok: true,
			status: parsed.data.action,
			code: "HOBO_BILLING",
			message: `hobo broker billing: ${parsed.data.action} done`,
			data: { command: "broker", subcommand: "billing", result },
		};
	} catch (error) {
		if (error instanceof BillingDeniedError || error instanceof BillingRefusal)
			return refused(
				error.code,
				"HOBO_BILLING_DENIED",
				error.message,
				"Correct the request, or the billing state it names, and retry.",
			);
		if (error instanceof BillingUnavailableError)
			return refused(
				error.code,
				"HOBO_BILLING_UNAVAILABLE",
				error.message,
				"Check the billing database, then repeat the same request.",
			);
		throw error;
	} finally {
		await host.close();
	}
}
