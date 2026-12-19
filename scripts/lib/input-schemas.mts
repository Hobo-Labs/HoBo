import type {
	InputText,
	NonNegativeInteger,
	PositiveInteger,
} from "../../packages/internal/core/kernel/src/_generated/cue/data_models/types.ts";
import {
	InputText as validateInputText,
	NonNegativeInteger as validateNonNegativeInteger,
	PositiveInteger as validatePositiveInteger,
} from "../../packages/internal/core/kernel/src/_generated/cue/data_models/validate.ts";
import { collectUnique } from "../../packages/internal/core/kernel/src/collect-unique.ts";
import { cueParser } from "../../packages/internal/core/kernel/src/cue.ts";

export { DuplicateKeyConflict } from "../../packages/internal/core/kernel/src/collect-unique.ts";
export {
	InvalidInputError,
	inputOrDefault,
	readEnvironment,
	readInput,
	requireInput,
} from "../../packages/internal/core/kernel/src/input.ts";

export const checkInputText = cueParser<"InputText", InputText>(
	"InputText",
	validateInputText,
).check;

export const checkPositiveInteger = cueParser<
	"PositiveInteger",
	PositiveInteger
>("PositiveInteger", validatePositiveInteger).check;

export const checkNonNegativeInteger = cueParser<
	"NonNegativeInteger",
	NonNegativeInteger
>("NonNegativeInteger", validateNonNegativeInteger).check;

export function uniqueEntries<Item, Key>(
	items: Iterable<Item>,
	key: (item: Item) => Key,
	equivalent: (first: Item, second: Item) => boolean,
): Map<Key, Item> {
	const collected = collectUnique(items, key, equivalent);
	if (collected.kind === "conflict") throw collected.error;
	return new Map(collected.entries);
}
