import { assessBindingFinancialInventory } from "../src/index.js";

const result = assessBindingFinancialInventory(["worker"], [], [], () => true);
if (result.status === "coverage-complete") {
	const subjects: readonly { readonly resourceId: string }[] = result.subjects;
	const coverage: readonly { readonly ownerId: string }[] = result.coverage;
	void subjects;
	void coverage;
}

// @ts-expect-error
assessBindingFinancialInventory(["worker"], [], [], async () => true);
