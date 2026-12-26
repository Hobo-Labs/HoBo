import type { JsonValue } from "@hobo/core/json";
import { z } from "zod";

export function parsedBy<T>(parse: (value: JsonValue) => T) {
	return z.json().transform((value, context): T => {
		try {
			return parse(value);
		} catch (error) {
			context.addIssue({
				code: "custom",
				message: error instanceof Error ? error.message : "invalid document",
			});
			return z.NEVER;
		}
	});
}
