import { checkUpgradeRolloutFactRecord } from "./_generated/cue/trails/parse.js";
import type { UpgradeRolloutFactRecord } from "./_generated/cue/trails/types.js";
import type { JsonObject } from "./json.js";
import type { PortResult } from "./schema-apply-port.js";
import { stableDigest } from "./upgrade-preflight.js";
import {
	UpgradeRolloutError,
	type UpgradeRolloutPlan,
} from "./upgrade-rollout-plan.js";
import { RolloutState } from "./upgrade-rollout-state.js";

export interface UpgradeRolloutFact {
	readonly type: string;
	readonly data: JsonObject;
}

export interface UpgradeRolloutJournal {
	load(rolloutId: string): PortResult<readonly UpgradeRolloutFact[]>;
	count(rolloutId: string): PortResult<number>;
	append(
		rolloutId: string,
		fact: UpgradeRolloutFact,
		expectedCount: number,
	): PortResult<void>;
}

export class RolloutSuperseded extends Error {
	constructor() {
		super("another controller advanced this rollout");
		this.name = "RolloutSuperseded";
	}
}

function parseFact(fact: UpgradeRolloutFact): UpgradeRolloutFactRecord {
	const checked = checkUpgradeRolloutFactRecord(fact);
	if (!checked.ok) {
		throw new UpgradeRolloutError(
			"INVALID_JOURNAL",
			`the rollout journal holds a fact outside its contract: ${checked.violations
				.map((violation) => `${violation.path || "/"} ${violation.message}`)
				.join("; ")}`,
		);
	}
	return checked.value;
}

function sameFact(
	left: UpgradeRolloutFact,
	right: UpgradeRolloutFact,
): boolean {
	return (
		left.type === right.type &&
		stableDigest(left.data) === stableDigest(right.data)
	);
}

export class RolloutLedger {
	readonly state: RolloutState;
	readonly #journal: UpgradeRolloutJournal;
	readonly #rolloutId: string;
	#count = 0;
	#queue: Promise<unknown> = Promise.resolve();

	private constructor(
		journal: UpgradeRolloutJournal,
		plan: UpgradeRolloutPlan,
	) {
		this.#journal = journal;
		this.#rolloutId = plan.definition.rolloutId;
		this.state = new RolloutState(plan);
	}

	static async open(
		journal: UpgradeRolloutJournal,
		plan: UpgradeRolloutPlan,
	): Promise<RolloutLedger> {
		const ledger = new RolloutLedger(journal, plan);
		for (const fact of await journal.load(ledger.#rolloutId)) {
			ledger.state.apply(parseFact(fact));
			ledger.#count += 1;
		}
		return ledger;
	}

	record(fact: UpgradeRolloutFactRecord): Promise<void> {
		return this.#enqueue(() => this.#append(fact));
	}

	assertLeading(): Promise<void> {
		return this.#enqueue(() => this.#checkLead());
	}

	whileLeading<T>(work: () => PortResult<T>): Promise<T> {
		return this.#enqueue(async () => {
			await this.#checkLead();
			try {
				return await work();
			} catch (error) {
				await this.#checkLead();
				throw error;
			}
		});
	}

	async #checkLead(): Promise<void> {
		if ((await this.#journal.count(this.#rolloutId)) !== this.#count) {
			throw new RolloutSuperseded();
		}
	}

	#enqueue<T>(work: () => Promise<T>): Promise<T> {
		const result = this.#queue.then(work);
		this.#queue = result;
		return result;
	}

	async #append(fact: UpgradeRolloutFactRecord): Promise<void> {
		const entry: UpgradeRolloutFact = JSON.parse(JSON.stringify(fact));
		const parsed = parseFact(entry);
		try {
			await this.#journal.append(this.#rolloutId, entry, this.#count);
		} catch (error) {
			const landed = (await this.#journal.load(this.#rolloutId))[this.#count];
			if (landed === undefined) throw error;
			if (!sameFact(landed, entry)) throw new RolloutSuperseded();
		}
		this.state.apply(parsed);
		this.#count += 1;
	}
}
