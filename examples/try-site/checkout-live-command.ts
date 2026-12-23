import { isAbsolute, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import {
	applyCheckout,
	type CheckoutSecrets,
	cleanupCheckout,
} from "./checkout-live.js";

const requiredEntries = [
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"CLOUDFLARE_ACCOUNT_ID",
	"CLOUDFLARE_API_TOKEN",
] as const;
export const checkoutLiveEntries = [
	...requiredEntries,
	"AWS_SESSION_TOKEN",
] as const;

export type CheckoutLiveReport =
	| Awaited<ReturnType<typeof applyCheckout>>
	| Awaited<ReturnType<typeof cleanupCheckout>>
	| {
			readonly schema: "hobo.checkout-live-evidence/v1";
			readonly action: "apply" | "cleanup";
			readonly status: "skipped";
			readonly reason: "not-opted-in" | "credentials-missing";
			readonly missing: readonly string[];
			readonly provisioned: 0;
	  };

export interface CheckoutLiveHost {
	readonly repository: string;
	readonly resolveEntries: (
		names: readonly string[],
	) => Promise<ReadonlyMap<string, string>>;
	readonly commit: () => string;
	readonly print: (report: CheckoutLiveReport) => void;
	readonly apply?: typeof applyCheckout;
	readonly cleanup?: typeof cleanupCheckout;
}

function dollars(value: string | undefined, name: string) {
	if (!value || !/^\d{1,6}(?:\.\d{1,6})?$/u.test(value))
		throw new TypeError(`${name} needs an amount in US dollars`);
	return Math.round(Number(value) * 1_000_000);
}

function observedCosts(values: readonly string[]) {
	return Object.fromEntries(
		values.map((value) => {
			const [, yard, amount] = /^([^=]+)=(.+)$/u.exec(value) ?? [];
			if (!yard) throw new TypeError("--observed-usd needs <Yard>=<amount>");
			return [yard, dollars(amount, "--observed-usd")];
		}),
	);
}

export async function runCheckoutLive(
	args: readonly string[],
	{
		repository,
		resolveEntries,
		commit,
		print,
		apply = applyCheckout,
		cleanup = cleanupCheckout,
	}: CheckoutLiveHost,
): Promise<number> {
	const { positionals, values } = parseArgs({
		args: [...args],
		allowPositionals: true,
		options: {
			live: { type: "boolean", default: false },
			"state-dir": { type: "string" },
			"aws-region": { type: "string" },
			"allowance-usd": { type: "string" },
			"expires-in-minutes": { type: "string", default: "120" },
			"observed-usd": { type: "string", multiple: true, default: [] },
		},
	});
	const [action] = positionals;
	if ((action !== "apply" && action !== "cleanup") || positionals.length !== 1)
		throw new TypeError("Choose one action: apply or cleanup");
	const skip = (
		reason: "not-opted-in" | "credentials-missing",
		missing: readonly string[] = [],
	) => {
		print({
			schema: "hobo.checkout-live-evidence/v1",
			action,
			status: "skipped",
			reason,
			missing,
			provisioned: 0,
		});
		return action === "apply" ? 0 : 1;
	};
	if (!values.live) return skip("not-opted-in");
	const directory = values["state-dir"];
	if (!directory || !isAbsolute(directory))
		throw new TypeError("--state-dir needs an absolute path");
	if (relative(repository, directory).split(sep)[0] !== "..")
		throw new TypeError("Keep --state-dir outside the repository");
	const region = values["aws-region"];
	if (!region || !/^[a-z]{2}(?:-[a-z]+)+-\d$/u.test(region))
		throw new TypeError("--aws-region needs an AWS Region name");
	const run =
		action === "apply"
			? {
					action,
					allowanceMicros: dollars(values["allowance-usd"], "--allowance-usd"),
					lifetimeMs: Number(values["expires-in-minutes"]) * 60_000,
					commit: commit(),
				}
			: { action, observedMicros: observedCosts(values["observed-usd"]) };
	const entries = await resolveEntries(checkoutLiveEntries);
	const missing = requiredEntries.filter((name) => !entries.get(name));
	if (missing.length) return skip("credentials-missing", missing);
	const secrets: CheckoutSecrets = {
		...Object.fromEntries(entries),
		AWS_REGION: region,
	};
	const report =
		run.action === "apply"
			? await apply({ directory, secrets, ...run })
			: await cleanup({ directory, secrets, ...run });
	print(report);
	return report.status === "passed" ? 0 : 1;
}
