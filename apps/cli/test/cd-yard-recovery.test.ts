import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SetOrigin } from "@hobo/cd-core";
import { expect, it, onTestFinished } from "vitest";
import {
	app,
	live,
	type Release,
	retainedYard,
	shipPastContract,
	yardOperator,
} from "./support/cd-yard-fixture.js";

const loseJournal = (home: string) =>
	rename(join(home, "migration-journal"), join(home, "offline-journal"));

async function migratedYard() {
	const home = await mkdtemp(join(tmpdir(), "yard-recovery-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const time = { now: Date.now() };
	const fixture = await retainedYard(home, () => time.now, true);
	const operator = yardOperator(fixture, time);
	onTestFinished(() => operator.runtime.close());
	const sets = await shipPastContract(fixture, operator, time);
	return { fixture, operator, sets };
}

it.for([
	{ target: "before", release: "one" },
	{ target: "migrated", release: "moved" },
] as const)(
	"refuses recovery to $target without a safe hint when the migration journal is missing",
	{ timeout: 120_000 },
	async ({ target, release }) => {
		const { fixture, operator, sets } = await migratedYard();
		const current = sets.latest;
		const selected = fixture[release];
		await loseJournal(fixture.home);
		await expect(
			operator.prepare(selected, live, current, undefined, sets[target]),
		).rejects.toMatchObject({
			name: "RecoveryRefused",
			scope: { app, subjectId: selected.id },
			safeSetId: undefined,
		});
		expect((await operator.runtime.cd.desired.current(live))?.setId).toBe(
			current,
		);
	},
);

it("recovers between two later Sets when the finished migration journal is missing", {
	timeout: 120_000,
}, async () => {
	const { fixture, operator, sets } = await migratedYard();
	const current = await sets.shipNext();
	await loseJournal(fixture.home);
	const plan = await operator.prepare(
		fixture.three,
		live,
		current,
		undefined,
		sets.latest,
	);
	expect((await plan.act("recover", "responder", "recover")).reason).toBe(
		"ACCEPTED",
	);
});

it("recovers the Set that completed a contract and returns to the later one, but never crosses it", {
	timeout: 120_000,
}, async () => {
	const { fixture, operator, sets } = await migratedYard();
	const { one, three, moved } = fixture;
	const { before, migrated, latest } = sets;
	const recover = async (release: Release, from: string, to: string) => {
		const plan = await operator.prepare(release, live, from, undefined, to);
		expect((await plan.act("recover", "responder", "recover")).reason).toBe(
			"ACCEPTED",
		);
		const set = await plan.read();
		expect(set).toMatchObject({
			origin: SetOrigin.ROLLBACK,
			buildId: release.buildId,
			predecessorSetId: from,
		});
		expect(plan.writes.at(-1)).toMatchObject({
			physicalId: "south-web",
			build: release.buildId,
		});
		return set?.setId ?? "";
	};

	const refuses = async (from: string, safeSetId: string) => {
		const { generation } = operator;
		await expect(recover(one, from, before)).rejects.toMatchObject({
			name: "RecoveryRefused",
			safeSetId,
		});
		operator.generation = generation;
		expect((await operator.runtime.cd.desired.current(live))?.setId).toBe(from);
	};
	await refuses(latest, migrated);
	const restored = await recover(moved, latest, migrated);
	await refuses(restored, latest);
	await recover(three, restored, latest);
});
