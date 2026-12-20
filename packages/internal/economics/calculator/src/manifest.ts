import {
	parseCommercialRequest as commercial,
	parseComparisonRequest as comparison,
	parsePlacementComparison as placement,
} from "./_generated/cue/data_models/parse.js";

export function withJsonArrays<Input, Output>(
	parser: (input: Input) => Output,
) {
	return (input: Input) => {
		const active = new Set<unknown>();
		function visit<T>(value: T): void {
			if (!value || Object(value) !== value) return;
			if (active.has(value)) throw new RangeError("cyclic manifest");
			if (Array.isArray(value)) {
				const keys = Object.keys(value);
				if (
					keys.length !== value.length ||
					keys.some((key, index) => key !== String(index))
				)
					throw new RangeError("invalid manifest array");
			}
			active.add(value);
			for (const child of Object.values(value)) visit(child);
			active.delete(value);
		}
		visit(input);
		return parser(input);
	};
}

export const parseCommercialRequest = withJsonArrays(commercial);
export const parseComparisonRequest = withJsonArrays(comparison);
export const parsePlacementComparison = withJsonArrays(placement);
