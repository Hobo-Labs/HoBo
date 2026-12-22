import { collectUnique } from "#hobo/core/collect-unique";
import { cueParser } from "#hobo/core/cue";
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
