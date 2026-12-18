import {
	compareInstants,
	compareSequences,
	type Ordering,
	parseInstant,
	sequence,
} from "@hobo/core/order";

export type JournalPosition = Readonly<{ at: string; seq: number }>;

export function compareJournalPositions(
	left: JournalPosition,
	right: JournalPosition,
): Ordering {
	return (
		compareInstants(parseInstant(left.at), parseInstant(right.at)) ||
		compareSequences(sequence(left.seq), sequence(right.seq))
	);
}
