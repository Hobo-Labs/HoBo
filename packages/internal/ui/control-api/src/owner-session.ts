import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isJsonObject, isJsonString, type JsonValue } from "@hobo/core/json";

const header = "x-hobo-operations-session";
const stored = "hobo-operations-session";
export const signInFormat = "^[A-Za-z0-9_-]{43,128}$";
export const signInPrompt =
	"Open the sign-in link that HoBo printed in your terminal.";
export const sessionClient = `
const session=()=>{
 const value=document.body.dataset.signIn!==undefined&&localStorage.getItem("${stored}")
 return value?{"${header}":value}:{}
}
`;

export function operationSession(req: IncomingMessage): string | undefined {
	const value = req.headers[header];
	return isJsonString(value) ? value : undefined;
}

export function signInCode(body: JsonValue | undefined): string | undefined {
	if (!isJsonObject(body) || Object.keys(body).length !== 1) return undefined;
	const { code } = body;
	return isJsonString(code) && new RegExp(signInFormat, "u").test(code)
		? code
		: undefined;
}

const client = `
const message=document.getElementById("message")
async function signIn(){
 const code=location.hash.slice(1)
 if(!code)return
 history.replaceState(null,"",location.pathname)
 message.textContent="Signing in…"
 const reply=await fetch("/operations/sign-in",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify({code})}).catch(()=>undefined)
 if(reply?.ok){
  localStorage.setItem("${stored}",(await reply.json()).session)
  return location.replace("/operations")
 }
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

export function signInPage(res: ServerResponse) {
	const nonce = randomBytes(24).toString("base64");
	res.writeHead(200, {
		"content-type": "text/html; charset=utf-8",
		"content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
	});
	res.end(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in · HoBo</title><style nonce="${nonce}">${style}</style></head><body><main><h1>Sign in to HoBo</h1><p id="message" role="status">${signInPrompt}</p></main><script nonce="${nonce}">${client}</script></body></html>`,
	);
}
