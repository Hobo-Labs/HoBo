import { verifyParser } from "./parser.mts";
import { verifySchemas } from "./schema.mts";

verifyParser(new URL("../dist/_generated/cue/", import.meta.url), [
	"CommercialRequest",
	"ComparisonRequest",
	"Amount",
]);
verifySchemas(
	new URL("../dist/_generated/cue/", import.meta.url),
	"calculator.cue",
);
