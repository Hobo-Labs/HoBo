import { ok, strictEqual, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bind, parse } from "@hobo/economics-calculator/model/bind";
import "@hobo/economics-calculator/model/month";

const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
const expected = parse(`
import {utcBillingMonth} from "@hobo/economics-calculator";
import {BackendFleetError} from "./errors.js";
export const FLEET_USAGE_UNITS=Object.freeze(["operations","compute-hours","storage-bytes","commands","rows-read","rows-written","simple-operations","advanced-operations",]);
export const FLEET_LEVEL_UNITS=Object.freeze(["storage-bytes",]);
export function parseFleetUsageUnit(value){
const unit=FLEET_USAGE_UNITS.find((candidate)=>candidate===value);
if(unit===undefined)throw new BackendFleetError("FLEET_RECORD_INVALID","usage carries an unknown unit");
return unit;
}
export function billingPeriod(nowMs){
 if(!Number.isSafeInteger(nowMs)||nowMs<0)throw new BackendFleetError("FLEET_RECORD_INVALID","a billing period needs a non-negative instant");
 return utcBillingMonth(nowMs);
}`);
const check = (source: string) => {
	const holes = new Map();
	bind(expected, parse(source), holes);
	strictEqual(holes.size, 0);
};
const source = read("../dist/usage.js");
check(source);
for (const [from, to] of [
	["utcBillingMonth(nowMs)", "utcBillingMonth(0)"],
	["nowMs < 0", "nowMs <= 0"],
	["Number.isSafeInteger", "Number.isInteger"],
	['"storage-bytes"', '"compute-hours"'],
	["candidate === value", "candidate !== value"],
] as const) {
	ok(source.includes(from));
	throws(() => check(source.replaceAll(from, to)));
}
console.log(
	"Billing period admission preserves the calculator instant and fleet usage units",
);
