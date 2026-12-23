import { bindle, sessionReplay } from "@hobo/bindles";

export const checkoutRevision = "checkout-1";
export const checkoutRevisionHeader = "x-checkout-revision";

let deploymentLabel: string | undefined;

export function identifyCheckoutDeployment(label: string): void {
	deploymentLabel = label;
}

function checkout(request: Request, endpointLabel = deploymentLabel): Response {
	if (new URL(request.url).pathname !== "/checkout")
		return new Response(null, { status: 404 });
	if (request.method !== "GET" && request.method !== "HEAD")
		return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
	const host = endpointLabel ?? new URL(request.url).host;
	return new Response(
		request.method === "HEAD" ? null : `Hello from ${host}!`,
		{
			headers: { [checkoutRevisionHeader]: checkoutRevision },
		},
	);
}

const entrypoint = () => checkout;
const graph = bindle("checkout", (b) => ({
	web: b.web(entrypoint).with(sessionReplay({ enabled: false })),
}));

export const checkoutApplication = {
	...graph,
	entrypoint: (name: string) =>
		graph.entrypoint(name) === entrypoint ? entrypoint : undefined,
};
