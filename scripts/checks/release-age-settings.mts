const SETTING = /^(minimumReleaseAge\w*|trustLockfile)\s*:\s*(.*?)\s*$/gmu;
const REQUIRED = [
	["minimumReleaseAge", "10080"],
	["minimumReleaseAgeStrict", "false"],
	["trustLockfile", "true"],
] as const;

export function releaseAgeSettingFindings(workspace: string): string[] {
	const settings = new Map(
		Array.from(workspace.matchAll(SETTING), ([, name = "", value = ""]) => [
			name,
			value,
		]),
	);
	const findings = REQUIRED.filter(
		([name, value]) => settings.get(name) !== value,
	).map(([name, value]) => `${name} must be ${value}`);
	if (settings.has("minimumReleaseAgeExclude"))
		findings.push(
			"minimumReleaseAgeExclude lets packages skip the wait; pnpm adds it when it keeps a young version, so delete it",
		);
	return findings;
}
