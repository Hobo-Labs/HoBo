export type LedgerFindings = Readonly<{
	refused: readonly string[];
	leftover: readonly string[];
}>;

export function reportLeftovers(
	ledger: string,
	leftover: readonly string[],
	inActions = process.env.GITHUB_ACTIONS === "true",
	write: (line: string) => void = console.warn,
): void {
	for (const entry of leftover)
		write(
			`${inActions ? "::warning title=Leftover exception::" : "warning: "}${ledger}: ${entry}`,
		);
}
