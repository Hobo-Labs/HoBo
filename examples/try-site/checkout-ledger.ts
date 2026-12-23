import { randomBytes } from "node:crypto";
import { open, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { encodeState, reviveStateRecursive } from "alchemy/State";
import type { ResourceState } from "alchemy/State/ResourceState";
import { hasProperty, isString } from "effect/Predicate";
import * as Schema from "effect/Schema";

const micros = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const StoredRow = Schema.declare(
	(value): value is ResourceState =>
		hasProperty(value, "fqn") &&
		isString(value.fqn) &&
		hasProperty(value, "instanceId") &&
		isString(value.instanceId) &&
		hasProperty(value, "resourceType") &&
		isString(value.resourceType) &&
		hasProperty(value, "status") &&
		isString(value.status),
);

const Resource = Schema.Struct({
	fqn: Schema.String,
	logicalId: Schema.String,
	type: Schema.String,
	instanceId: Schema.String,
	ids: Schema.Array(Schema.String),
	row: StoredRow,
});

const Target = Schema.Struct({
	yard: Schema.String,
	state: Schema.Literals([
		"planned",
		"apply-pending",
		"teardown-pending",
		"absent",
	]),
	account: Schema.NullOr(Schema.String),
	endpoint: Schema.NullOr(Schema.String),
	reservedMicros: micros,
	observedMicros: Schema.NullOr(micros),
	resources: Schema.Array(Resource),
});

const Ledger = Schema.Struct({
	schema: Schema.Literal("hobo.checkout-teardown/v2"),
	execution: Schema.Literals(["local-emulator", "emulated", "live"]),
	stage: Schema.String,
	revision: Schema.String,
	commit: Schema.NullOr(Schema.String),
	createdAt: Schema.String,
	expiresAt: Schema.NullOr(Schema.String),
	allowanceMicros: Schema.NullOr(micros),
	redactionSalt: Schema.String,
	targets: Schema.Array(Target),
});

const decodeLedger = Schema.decodeUnknownSync(Ledger);
const ledgerText = (value: typeof Ledger.Type) =>
	JSON.stringify(encodeState(value));

export type CheckoutLedger = typeof Ledger.Type;
export type CheckoutLedgerTarget = typeof Target.Type;
export type CheckoutLedgerResource = typeof Resource.Type;

export interface CheckoutLedgerFile {
	readonly value: CheckoutLedger;
	target(yard: string): CheckoutLedgerTarget;
	update(
		yard: string,
		change: Partial<Omit<CheckoutLedgerTarget, "yard">>,
	): Promise<void>;
}

export const checkoutLedgerPath = (directory: string) =>
	join(directory, "checkout-teardown.json");

async function syncDirectory(directory: string) {
	if (process.platform === "win32") return;
	const handle = await open(directory, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export async function writePrivateFile(
	directory: string,
	name: string,
	contents: string,
) {
	const path = join(directory, name);
	const temporary = `${path}.tmp`;
	await writeFile(temporary, contents, { mode: 0o600, flush: true });
	await rename(temporary, path);
	await syncDirectory(directory);
}

function ledgerFile(
	directory: string,
	initial: CheckoutLedger,
): CheckoutLedgerFile {
	let value = initial;
	const target = (yard: string) => {
		const found = value.targets.find((entry) => entry.yard === yard);
		if (!found) throw new Error(`The teardown ledger has no ${yard} target`);
		return found;
	};
	return {
		get value() {
			return value;
		},
		target,
		async update(yard, change) {
			const updated = { ...target(yard), ...change };
			value = {
				...value,
				targets: value.targets.map((entry) =>
					entry.yard === yard ? updated : entry,
				),
			};
			await writePrivateFile(
				directory,
				"checkout-teardown.json",
				ledgerText(value),
			);
		},
	};
}

export async function createCheckoutLedger(
	directory: string,
	input: Pick<CheckoutLedger, "execution" | "stage" | "revision"> &
		Partial<
			Pick<
				CheckoutLedger,
				"commit" | "createdAt" | "expiresAt" | "allowanceMicros"
			>
		> & {
			readonly targets: readonly (Pick<CheckoutLedgerTarget, "yard"> &
				Partial<Pick<CheckoutLedgerTarget, "reservedMicros">>)[];
		},
): Promise<CheckoutLedgerFile> {
	if (
		new Set(input.targets.map(({ yard }) => yard)).size !== input.targets.length
	)
		throw new Error("Each checkout target needs its own Yard name");
	const value: CheckoutLedger = {
		commit: null,
		createdAt: new Date().toISOString(),
		expiresAt: null,
		allowanceMicros: null,
		...input,
		schema: "hobo.checkout-teardown/v2",
		redactionSalt: randomBytes(32).toString("hex"),
		targets: input.targets.map((target) => ({
			state: "planned",
			account: null,
			endpoint: null,
			reservedMicros: 0,
			observedMicros: null,
			resources: [],
			...target,
		})),
	};
	await writeFile(checkoutLedgerPath(directory), ledgerText(value), {
		mode: 0o600,
		flush: true,
		flag: "wx",
	});
	await syncDirectory(directory);
	return ledgerFile(directory, value);
}

export async function openCheckoutLedger(
	directory: string,
): Promise<CheckoutLedgerFile> {
	return ledgerFile(
		directory,
		decodeLedger(
			reviveStateRecursive(
				JSON.parse(await readFile(checkoutLedgerPath(directory), "utf8")),
			),
		),
	);
}
