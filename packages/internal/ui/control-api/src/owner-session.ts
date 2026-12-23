import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isJsonObject, isJsonString, type JsonValue } from "@hobo/core/json";

const cookieName = (port: number | undefined) => `hobo_operations_${port}`;

export function operationSession(req: IncomingMessage): string | undefined {
	const prefix = `${cookieName(req.socket.localPort)}=`;
	const found = (req.headers.cookie ?? "")
		.split(/;\s*/u)
		.filter((part) => part.startsWith(prefix));
	return found.length === 1 ? found[0]?.slice(prefix.length) : undefined;
}

export function signInCode(body: JsonValue | undefined): string | undefined {
	if (!isJsonObject(body) || Object.keys(body).length !== 1) return undefined;
	const { code } = body;
	return isJsonString(code) && /^[\w-]{43,128}$/u.test(code) ? code : undefined;
}

export function setOperationSession(
	req: IncomingMessage,
	res: ServerResponse,
	session: string,
	secure: boolean,
) {
	const cookie = `${cookieName(req.socket.localPort)}=${session}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
	res.setHeader(
		"set-cookie",
		["/operations", "/v1/operations"].map((path) => `${cookie}; Path=${path}`),
	);
}

const client = `
const message=document.getElementById("message")
async function signIn(){
 const code=location.hash.slice(1)
 if(!code)return
 history.replaceState(null,"",location.pathname)
 message.textContent="Signing in…"
 const reply=await fetch("/operations/sign-in",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify({code})}).catch(()=>undefined)
 if(reply?.ok)return location.replace("/operations")
 message.textContent=reply?"This sign-in link has expired or was already used. Restart the HoBo command that printed it to get a new one.":"HoBo did not answer. Check that its command is still running, then open the link again."
}
signIn()
addEventListener("hashchange",signIn)
`;

const style = `
:root{color-scheme:light dark;font:1rem/1.5 system-ui,sans-serif}
main{max-width:34rem;margin:15vh auto 0;padding:1.5rem}
h1{font-size:2rem;line-height:1.15;margin:0 0 1rem}
`;

export function signInPage(res: ServerResponse, status: number) {
	const nonce = randomBytes(24).toString("base64");
	res.writeHead(status, {
		"content-type": "text/html; charset=utf-8",
		"content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
	});
	res.end(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in · HoBo</title><style nonce="${nonce}">${style}</style></head><body><main><h1>Sign in to HoBo</h1><p id="message" role="status">Open the sign-in link that HoBo printed in your terminal.</p></main><script nonce="${nonce}">${client}</script></body></html>`,
	);
}
