import {
	type EventEnvelope,
	type PositionedEvent,
	parseEventPosition,
} from "@hobo/core";

export function positioned(log: readonly EventEnvelope[]): PositionedEvent[] {
	return log.map((event, index) => ({
		event,
		position: parseEventPosition(index + 1),
	}));
}
