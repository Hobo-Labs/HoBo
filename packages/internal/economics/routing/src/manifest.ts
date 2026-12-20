import { withJsonArrays } from "@hobo/economics-calculator";
import { parseNetwork as network } from "./_generated/cue/data_models/parse.js";

export const parseNetwork = withJsonArrays(network);
