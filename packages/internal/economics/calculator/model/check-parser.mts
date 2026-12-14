import { verifyParser } from "./parser.mts";

verifyParser(new URL("../dist/_generated/cue/", import.meta.url), [
	"CommercialRequest",
	"ComparisonRequest",
	"Amount",
]);
