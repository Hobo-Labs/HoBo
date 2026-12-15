import { deepStrictEqual, equal, throws } from "node:assert/strict";
import {
	comparePlacementCosts,
	type PlacementComparison,
	type PlacementTerms,
} from "../dist/index.js";

function admission(q: PlacementComparison, t: PlacementTerms) {
	const reasons: string[] = [];
	if (q.currency !== t.currency) reasons.push("currency");
	if (q.region !== t.region) reasons.push("region");
	if (!new Set(q.accounts).has(t.account)) reasons.push("account");
	if (!t.privateNetwork && q.needsPrivateNetwork)
		reasons.push("private-network");
	if (q.services > t.maxServices) reasons.push("service-count");
	if (q.cpuMilliPerService > t.maxCpuMilli) reasons.push("per-service-cpu");
	if (q.memoryMibPerService > t.maxMemoryMib)
		reasons.push("per-service-memory");
	if (q.startDay < t.quotedDay) reasons.push("future-quote");
	if (q.startDay >= t.validUntilDay) reasons.push("expired-quote");
	for (const f of q.requiredFeatures ?? [])
		if (!new Set(t.features).has(f)) reasons.push(`feature:${f}`);
	const context = {
		id: t.id,
		payer: t.payer,
		source: t.source,
		quotedDay: t.quotedDay,
		choice: t.choice,
		account: t.account,
	};
	if (reasons.length) return { ...context, status: "excluded", reasons };
	const missing: string[] = [];
	function need(label: string, rate: string | undefined, volume: string) {
		if (rate === undefined && /[1-9]/.test(volume)) missing.push(label);
	}
	need("service-day", t.serviceDay, String(q.services));
	need("disk", t.diskGibDay, q.retainedGib);
	need("backup", t.backupGibDay, q.backupGib);
	if (t.choice !== "pause") {
		need("egress", t.egressGib, q.dailyEgressGib);
		need("build-minute", t.buildMinute, q.dailyBuildMinutes);
	}
	if (t.choice === "move") {
		need("transfer", t.transferGib, q.migrationGib);
		need("overlap", t.overlap, "1");
	}
	if (t.credit) {
		if (t.currency !== t.credit.asset) missing.push("credit-currency");
		if (t.credit.expires <= (t.credit.starts ?? 0))
			missing.push("credit-window");
	}
	return missing.length
		? { ...context, status: "unpriced", missing }
		: { ...context, status: "estimated" };
}
export function verifyPlacement(q: PlacementComparison) {
	if (
		new Set(q.terms.map((t) => t.id)).size < q.terms.length ||
		q.terms.reduce((n, t) => n + Number(t.choice === "stay"), 0) !== 1
	) {
		throws(() => comparePlacementCosts(q), RangeError);
		return;
	}
	const { options, lowestEstimated90DayIds, ...context } =
		comparePlacementCosts(q);
	deepStrictEqual(context, {
		startDay: q.startDay,
		currency: q.currency,
		region: q.region,
		workload: q.workload,
	});
	equal(options.length, q.terms.length);
	for (const [i, t] of [...q.terms]
		.sort((a, b) => (a.id < b.id ? -1 : 1))
		.entries()) {
		const r = options[i];
		if (!r) throw Error("missing placement");
		if (r.status === "estimated") {
			const { totals, serving, breakEvenByDay90, ...view } = r;
			deepStrictEqual(view, admission(q, t));
			equal(serving, t.choice !== "pause");
			equal(/^[0-9]+(\.[0-9]+)?$/.test(totals.day90), true);
			if (t.choice !== "move") equal(breakEvenByDay90, null);
		} else deepStrictEqual(r, admission(q, t));
	}
	if (
		!q.terms.some(
			(t) => t.choice === "stay" && admission(q, t).status === "estimated",
		)
	)
		deepStrictEqual(lowestEstimated90DayIds, []);
	equal(q.minorDigits <= 4, true);
}
