import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";
import { obligations } from "../proof/obligations.mts";

await checkProofs(obligations, { logic: "QF_LIA" });
