import publication from "@hobo/example-nod/src/public-release.json" with {
	type: "json",
};
import {
	evaluateDeploymentRelease,
	parseDeploymentRelease,
	type ReleaseVerdict,
} from "@hobo/policy/deployment-release";
import { testWindow } from "../test-window.ts";

const record = parseDeploymentRelease(publication.record);
export const nodBundle = record.target?.bundle;

export function offlineProof(nowMs: number, published = record) {
	const { offline } = published.evidence;
	return offline.state === "verified" &&
		offline.bundle === published.target?.bundle &&
		testWindow(offline.checkedOn, nowMs) &&
		nowMs < Date.parse(offline.expiresOn)
		? offline
		: undefined;
}

export function nodRelease(nowMs: number, published = record): ReleaseVerdict {
	return evaluateDeploymentRelease({
		record: published,
		activeInstalls: 0,
		nowMs,
	});
}

export function releaseView(verdict: ReleaseVerdict) {
	return verdict.admitted
		? {
				summary: "Deploy Nod on HoBo, or install it on your computer",
				intro: "HoBo doesn’t charge for a local install.",
				heading: "New Nod deployments are open",
				note: "HoBo checks again when you or your agent run hobo up.",
				reasons: [],
			}
		: {
				summary:
					"Managed Nod hosting isn’t available. Install Nod on your computer",
				intro:
					"HoBo has no Nod server to sell or rent, so you can’t buy one here. HoBo doesn’t charge for a local install.",
				heading: "New Nod deployments are off",
				note: "The website, hobo up and agents all give the same answer:",
				reasons: verdict.refusals.map(({ message }) => message),
			};
}
