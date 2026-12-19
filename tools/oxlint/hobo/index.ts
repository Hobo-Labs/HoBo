import { eslintCompatPlugin } from "@oxlint/plugins";

import { noInputDefaultCoercionRule } from "./rules/no-input-default-coercion.ts";
import { noUncheckedMapEntriesRule } from "./rules/no-unchecked-map-entries.ts";

const hoboPlugin = eslintCompatPlugin({
	meta: { name: "hobo" },
	rules: {
		"no-input-default-coercion": noInputDefaultCoercionRule,
		"no-unchecked-map-entries": noUncheckedMapEntriesRule,
	},
});

export default hoboPlugin;
