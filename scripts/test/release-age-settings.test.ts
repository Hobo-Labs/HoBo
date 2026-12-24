import assert from "node:assert/strict";
import { it } from "node:test";
import { releaseAgeSettingFindings } from "../checks/release-age-settings.mts";

const SETTINGS = `packages:
  - "apps/*"
minimumReleaseAge: 10080
minimumReleaseAgeStrict: false
trustLockfile: true
`;

it("accepts the seven-day wait", () => {
	assert.deepEqual(releaseAgeSettingFindings(SETTINGS), []);
});

it("refuses a missing or changed setting", () => {
	assert.deepEqual(
		releaseAgeSettingFindings(
			SETTINGS.replace("10080", "1440").replace("trustLockfile: true\n", ""),
		),
		["minimumReleaseAge must be 10080", "trustLockfile must be true"],
	);
});

it("refuses the exclusions pnpm writes by itself", () => {
	const [finding, ...rest] = releaseAgeSettingFindings(
		`${SETTINGS}minimumReleaseAgeExclude:\n  - vite@8.4.5\n`,
	);
	assert.match(finding ?? "", /^minimumReleaseAgeExclude /u);
	assert.deepEqual(rest, []);
});
