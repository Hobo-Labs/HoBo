const styles = `
:root{--ink:#101010;--paper:#ffffff;--cream:#f2f1ec;--mute:#4a4a46;--spark:#c5301c;--go:#14672c;color-scheme:light}
@media(prefers-color-scheme:dark){:root{--ink:#f2f1ec;--paper:#0a0a0a;--cream:#1c1c1a;--mute:#c4c3bc;--spark:#ff7a63;--go:#57c777;color-scheme:dark}}
*{box-sizing:border-box}
[hidden],p:empty{display:none!important}
body{background:var(--paper);color:var(--ink);margin:0;padding:clamp(2rem,10vh,7rem) 1.25rem;font:1rem/1.55 system-ui,sans-serif}
.hobo-card{max-width:34rem;margin:auto;padding:clamp(1.125rem,5vw,2rem);border:3px solid var(--ink);border-radius:.5rem;box-shadow:6px 6px 0 var(--ink);overflow-wrap:anywhere}
header,.hobo-actions{display:flex;align-items:center;gap:.85rem;flex-wrap:wrap}
header{justify-content:space-between;border-bottom:2px solid var(--ink);padding-bottom:1rem;margin-bottom:1.5rem}
strong{font-size:1.45rem;letter-spacing:-.04em;font-weight:900;line-height:1}
strong span{color:var(--spark)}
header small,time{font:600 .8rem/1.4 ui-monospace,monospace}
h1{letter-spacing:-.035em;line-height:1.15;margin:0;font-size:clamp(1.65rem,5vw,2.125rem);text-wrap:balance}
p{margin:.75rem 0;white-space:pre-wrap}
small,aside,#scope{color:var(--mute)}
aside{font-size:.875rem;margin-top:1.6rem;border-top:1px solid var(--mute);padding-top:1rem}
label{font-weight:650;display:block;margin-top:1rem}
label small{font-weight:400;display:block}
input,select,button{border-radius:.25rem;border:2px solid var(--ink);font:inherit;background:var(--paper);color:inherit;max-width:100%}
input:not([type=checkbox]),select{padding:.65rem .8rem;width:100%;margin-top:.4rem;display:block;font-weight:400}
output{display:block;margin:.4rem 0;font:700 1.5rem/1.4 ui-monospace,monospace;letter-spacing:.12em}
.hobo-actions a{display:inline-block;background:var(--ink);color:var(--paper);font-weight:700;text-decoration:none;border-radius:.25rem;padding:.75rem 1rem}
input[name=pin]{font:600 clamp(1.15rem,5vw,1.45rem)/1.4 ui-monospace,monospace;letter-spacing:.14em;text-transform:uppercase}
input[type=checkbox]{width:1.2rem;height:1.2rem;accent-color:var(--ink);margin:0 .6rem 0 0;vertical-align:middle}
.hobo-actions{margin-top:1.4rem}
button{box-shadow:3px 3px 0 var(--ink);padding:.65rem 1rem;background:var(--ink);color:var(--paper);font-weight:650;cursor:pointer}
button[type=button]{background:var(--cream);color:var(--ink)}
button:enabled:hover{transform:translate(-1px,-1px);box-shadow:4px 4px 0 var(--ink)}
button:active{transform:translate(2px,2px)}
button:disabled{opacity:.65;cursor:wait}
:focus-visible{outline:3px solid var(--spark);outline-offset:3px}
a,#error{color:var(--spark)}
#scope{background:var(--cream);padding:1rem;font: .85rem/1.6 ui-monospace,monospace}
time{display:block;margin-top:.65rem;color:var(--mute)}
[data-tone=success]{border-color:var(--go);box-shadow:6px 6px 0 var(--go)}
[data-tone=error]{border-color:var(--spark);box-shadow:6px 6px 0 var(--spark)}
@media(max-width:26rem){body{padding:1rem}button{width:100%}}
`;

export function deviceFrame(
	nonce: string,
	title: string,
	content: string,
	notice: string,
) {
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · HoBo</title><style nonce="${nonce}">${styles}</style>
<main class="hobo-card"><header><strong>HoBo<span>.</span></strong><small>Owner session</small></header>
<h1 id="heading" tabindex="-1">${title}</h1>${content}<aside>${notice}</aside></main>`;
}

export function ownerDeviceStartView(nonce: string, prefill = false) {
	return (
		deviceFrame(
			nonce,
			"Connect your browser",
			`<p>${prefill ? "Start pairing to fill in your one-time code on this desktop. Select Pair browser within 10 minutes to review the deployment." : "Start when you have this tab and your HoBo conversation open. You’ll have 10 minutes to enter the code sent in chat."}</p>
<form method="post"><div class="hobo-actions"><button>Start pairing</button></div></form>`,
			"Pairing connects this browser only. You’ll review the deployment before signing in.",
		) +
		`<script nonce="${nonce}">document.querySelector('form').onsubmit=()=>{const button=document.querySelector('button');button.disabled=true;button.textContent='Starting…'}</script></html>`
	);
}

export function ownerDevicePreview(
	nonce: string,
	fingerprintDigest: string,
	expires: number,
) {
	return (
		deviceFrame(
			nonce,
			"Open your private session",
			`<p id="hint">Open the complete private preview link from HoBo.</p>
<section hidden><label for="pair-code">Pairing code</label><output id="pair-code"></output><time></time>
<div class="hobo-actions"><a target="_blank" rel="noopener noreferrer">Open in browser</a><button type="button">Copy code</button></div><p role="status" id="copy-status"></p></section>`,
			"Keep this link and code private. Pair only a session you requested. Review deployment and store access in the new tab.",
		) +
		`<script nonce="${nonce}">
const fragment=location.hash;
history.replaceState(null,'',location.pathname);
const match=/^#([A-Za-z0-9_-]{87})[.]([A-F0-9]{10})$/.exec(fragment);
if(match&&isSecureContext)crypto.subtle.digest('SHA-256',new TextEncoder().encode(match[1])).then(buffer=>{
 const digest=Array.from(new Uint8Array(buffer),byte=>byte.toString(16).padStart(2,'0')).join('');
 if(digest!==${JSON.stringify(fingerprintDigest)})return;
 const panel=document.querySelector('section'),hint=document.getElementById('hint'),code=document.querySelector('output'),link=document.querySelector('a');
 code.textContent=match[2];
 const button=panel.querySelector('button'),status=document.getElementById('copy-status');
 const alive=()=>Date.now()<${expires};
 button.onclick=async()=>{
  if(!alive())return;
  let copied=false;
  try{await navigator.clipboard.writeText(code.textContent);copied=true}
  catch{
   if(!alive())return;
   const selection=window.getSelection();
   selection?.selectAllChildren(code);
   try{copied=document.execCommand('copy')}catch{}
   if(copied)selection?.removeAllRanges()
  }
  status.textContent=copied?'Copied':'Select the code and copy it manually.'
 };
 link.href='/'+match[1]+'#code='+match[2];
 let channel;
 try{
  const handle=crypto.randomUUID();
  channel=new BroadcastChannel('hobo.owner.'+match[1]+'.'+handle);
  channel.onmessage=event=>{
   if(event.data==='ready'&&alive()){channel.postMessage(match[2]);channel.close()}
  };
  link.search='?prefill='+handle;
  window.addEventListener('pagehide',()=>channel.close(),{once:true})
 }catch{}
 link.onclick=event=>{if(!alive())event.preventDefault()};
 hint.textContent='Your code will be filled in. Select Pair browser in the new tab to continue.';
 panel.hidden=false;
 function tick(){
  const left=Math.ceil((${expires}-Date.now())/1000);
  if(left<=0){channel?.close();panel.remove();hint.textContent='Pairing expired. Request a fresh link from HoBo.';return}
  document.querySelector('time').textContent='Expires in '+Math.floor(left/60)+':'+String(left%60).padStart(2,'0');
  setTimeout(tick,1000)
 }
 tick()
})
</script></html>`
	);
}
