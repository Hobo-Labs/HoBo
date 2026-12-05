import { checkoutStack } from "../checkout-deployment.js";
import { cloudflareCheckout } from "./cloudflare-yard.js";

export default checkoutStack(cloudflareCheckout);
