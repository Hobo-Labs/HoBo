import { createHash } from "node:crypto";
import {
	type CheckoutReplay,
	replayCheckoutEvidence,
} from "@hobo/example-try-site/checkout-evidence.ts";
import type {
	CheckoutEvidence,
	EvidenceRun,
	Host,
} from "@hobo/example-try-site/src/_generated/cue/checkout_evidence/types.js";

export type CheckoutStep = CheckoutReplay["budget"]["steps"][number];

const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;

export const seconds = (ms: number) =>
	`${(Math.round(ms / 10) / 100).toFixed(2)} s`;

function describeDecision(step: Extract<CheckoutStep, { kind: "decision" }>) {
	const price = (host: Host) => {
		const offer = step.offers.find((each) => each.host === host);
		if (!offer) return `${host} had no price`;
		return offer.creditMicros > 0
			? `${host} cost ${dollars(offer.netMicros)} after its ${dollars(offer.creditMicros)} credit`
			: `${host} cost ${dollars(offer.netMicros)}`;
	};
	const prices = `${price("AWS")} and ${price("Cloudflare")}, with a limit of ${dollars(step.capMicros)}.`;
	if (step.selected === null) return `HoBo chose neither host. ${prices}`;
	return step.outcome === "noop"
		? `HoBo stayed on ${step.selected}. ${prices}`
		: `HoBo chose ${step.selected}. ${prices}`;
}

export function describeStage(stage: string) {
	if (stage === "baseline") return "Before the move";
	if (stage === "restored") return "Back on AWS";
	return stage.replace(/^ramp-(\d+)$/u, "$1% on Cloudflare");
}

export function describeStep(step: CheckoutStep) {
	switch (step.kind) {
		case "decision":
			return describeDecision(step);
		case "route":
			return step.cloudflarePercent === 0
				? "HoBo sent all traffic back to AWS."
				: `HoBo sent ${step.cloudflarePercent}% of traffic to Cloudflare.`;
		case "health":
			return step.healthy
				? `${step.host} passed its health check.`
				: `${step.host} failed its health check.`;
		case "fault":
			return "We killed the Cloudflare process.";
		case "refusal":
			return `We lowered the limit to ${dollars(step.capMicros)}. HoBo refused ${step.refused} requests before sending them, the last at ${seconds(step.untilMs)}.`;
	}
}

function timeline(run: EvidenceRun) {
	const end = Math.max(
		...run.requests.map(({ atMs, ms }) => atMs + ms),
		...run.refusals.map(({ atMs }) => atMs),
	);
	const place = (atMs: number) => (100 * atMs) / end;
	const marks = (host: Host | null) =>
		run.requests
			.filter((request) => request.host === host)
			.map(({ atMs, ms }) => ({
				at: place(atMs),
				label: `${seconds(atMs)}, ${ms} ms`,
			}));
	const lanes = [
		{ name: "AWS", marks: marks("AWS") },
		{ name: "Cloudflare", marks: marks("Cloudflare") },
		{ name: "Failed", marks: marks(null) },
		{
			name: "Refused",
			marks: run.refusals.map(({ atMs }) => ({
				at: place(atMs),
				label: seconds(atMs),
			})),
		},
	].filter((lane) => lane.marks.length > 0);
	const changes = [{ atMs: 0, cloudflarePercent: 0 }, ...run.routes];
	const shares = changes.map(({ atMs, cloudflarePercent }, index) => ({
		percent: cloudflarePercent,
		width: place(changes[index + 1]?.atMs ?? end) - place(atMs),
	}));
	return { end: seconds(end), lanes, shares };
}

export function readCheckoutEvidence(files: Readonly<Record<string, string>>) {
	const text = files["../../evidence/checkout.json"];
	if (!text) return;
	let replay: CheckoutReplay;
	try {
		replay = replayCheckoutEvidence(text);
	} catch {
		return;
	}
	const { budget, recovery }: CheckoutEvidence = JSON.parse(text);
	const sha256 = createHash("sha256").update(text).digest("hex");
	return {
		replay,
		sha256,
		approved: files["../../evidence/checkout.ref"]?.trim() === sha256,
		timelines: {
			budget: timeline(budget),
			recovery: timeline(recovery.run),
		},
	};
}

export const checkoutEvidence = readCheckoutEvidence(
	import.meta.glob<string>("../../evidence/checkout.{ref,json}", {
		eager: true,
		query: "?raw",
		import: "default",
	}),
);
