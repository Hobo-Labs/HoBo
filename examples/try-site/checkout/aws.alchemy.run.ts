import { checkoutStack } from "../checkout-deployment.js";
import { awsCheckout } from "./aws-yard.js";

export default checkoutStack(awsCheckout);
