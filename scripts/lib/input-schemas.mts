import type {
	InputText,
	NonNegativeInteger,
	PositiveInteger,
} from "#hobo/core/_generated/cue/data_models/types";
import {
	InputText as validateInputText,
	NonNegativeInteger as validateNonNegativeInteger,
	PositiveInteger as validatePositiveInteger,
} from "#hobo/core/_generated/cue/data_models/validate";
import { collectUnique } from "#hobo/core/collect-unique";
import { cueParser } from "#hobo/core/cue";

export { DuplicateKeyConflict } from "#hobo/core/collect-unique";
export {
	InvalidInputError,
	inputOrDefault,
	readEnvironment,
	readInput,
	requireInput,
} from "#hobo/core/input";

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
