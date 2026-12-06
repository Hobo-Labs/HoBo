import { localWebFunctionRequest } from "./aws-local.js";
import { awsCheckout } from "./aws-yard.js";

export const checkoutLocalTransports = new Map([
	[awsCheckout, localWebFunctionRequest],
]);
