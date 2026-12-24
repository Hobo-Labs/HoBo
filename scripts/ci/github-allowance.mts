import type { GithubAllowance } from "#hobo/ci-core/stranded-sweep";

export const ALLOWANCE_TITLE = "hobo-ci-github-allowance";
export const THROTTLED_TITLE = "hobo-ci-recovery-throttled";

export function allowanceNotice(
	reader: string,
	{ limit, remaining, resetAtMs }: GithubAllowance,
): string {
	return `::notice title=${ALLOWANCE_TITLE}::${JSON.stringify({ v: 1, reader, limit, remaining, resetAt: new Date(resetAtMs).toISOString() })}`;
}
