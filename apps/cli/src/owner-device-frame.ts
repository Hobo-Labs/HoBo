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
.hobo-recovery{margin:1rem 0}
.hobo-recovery a{display:flex;justify-content:space-between;align-items:center;gap:.5rem;padding:.7rem .9rem;border:2px solid var(--ink);border-radius:.25rem;box-shadow:3px 3px 0 var(--ink);background:var(--cream);color:var(--ink);font-weight:650;text-decoration:none;margin-bottom:.8rem}
.hobo-recovery a:hover{text-decoration:underline}
.hobo-recovery a::after{content:'';width:.8em;height:.8em;flex:none;background:var(--spark);clip-path:polygon(20% 0,100% 0,100% 80%,84% 80%,84% 28%,12% 100%,0 88%,72% 16%,20% 16%)}
.hobo-recovery small{display:block}
.hobo-recovery output{letter-spacing:.08em}
.hobo-recovery .hobo-actions{margin:.25rem 0}
.hobo-setting{margin-top:.8rem;border-top:1px solid var(--mute);padding-top:.65rem}
.hobo-setting b{font-size:.95rem}
.hobo-setting button{width:auto;margin-left:auto;padding:.4rem .75rem;font-size:.9rem;min-height:44px}
.hobo-setting code{display:block;font-size:.89rem;overflow-wrap:anywhere;user-select:all}
.hobo-setting [data-copied=true]{color:var(--go)}
.hobo-setting+small{margin-top:.9rem}
input[type=file]::file-selector-button{font:inherit;font-weight:650;cursor:pointer;background:var(--cream);border:1px solid var(--ink);border-radius:.25rem;color:inherit;padding:.35rem .55rem}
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
			`<p>${prefill ? "Start pairing to fill in your one-time code on this desktop. Select Pair browser within 10 minutes to review the deployment." : "Start when you can access your private HoBo invitation. You’ll have 10 minutes to enter the code from HoBo."}</p>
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

export const OWNER_RECOVERY_VIEW = String.raw`
let returnCheck;
function clearActions(){
 returnCheck?.abort();returnCheck=undefined;
 fields.replaceChildren();
}
function allowedRecoveryLink(href,code){
 if(typeof href!=='string'||href.length>300)return false;
 if(href==='https://vercel.com/oauth/device')return typeof code==='string'&&/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u.test(code);
 if(!href.startsWith('https://github.com/'))return false;
 const path=href.slice('https://github.com'.length);
 return ['/settings/apps','/settings/installations','/settings/apps/authorizations','/settings/applications','/login/device'].includes(path)
  ||/^\/apps\/[a-zA-Z0-9_-]{1,100}\/installations\/new$/u.test(path)
  ||/^(?:\/organizations\/[a-zA-Z0-9-]{1,39})?\/settings\/apps\/[a-zA-Z0-9_-]{1,100}$/u.test(path)
  ||/^\/organizations\/[a-zA-Z0-9-]{1,39}\/settings\/installations$/u.test(path)
  ||/^\/settings\/connections\/applications\/[a-zA-Z0-9_.-]{1,100}$/u.test(path)&&!['.','..'].includes(path.split('/').pop())
}
function copyValue(copy,value,status,kind){
 copy.type='button';status.setAttribute('role','status');
 copy.onclick=async()=>{
  if(!copy.isConnected||!value.isConnected||stopped)return;
  const text=value.textContent;
  let copied=false;
  try{await navigator.clipboard.writeText(text);copied=true}catch{
   if(!copy.isConnected||!value.isConnected||stopped)return;
   const selection=window.getSelection();
   selection?.selectAllChildren(value);
   if(selection?.toString()===text)try{copied=document.execCommand('copy')}catch{}
   if(copied)selection?.removeAllRanges()
  }
  status.dataset.copied=String(copied);
  status.textContent=copied?kind+' copied':'Select the '+(kind==='URL'?kind:'code')+' and copy it manually.'
 }
}
function showDeviceCode(panel,code){
 const row=document.createElement('div'),value=document.createElement('output'),copy=document.createElement('button'),status=document.createElement('small');
 row.className='hobo-actions';value.textContent=code;value.setAttribute('aria-label','Device code');
 copy.textContent='Copy code';copyValue(copy,value,status,'Code');
 row.append(value,copy);panel.append(row,status)
}
function showAppUrls(panel,urls){
 if(typeof urls?.homepage!=='string')return;
 function parse(href){try{return new URL(href)}catch{return null}}
 const base=parse(urls.homepage);
 if(base?.protocol!=='https:'||base.origin!==urls.homepage)return;
 function setting(label,href){
  if(typeof href!=='string')return;
  const url=parse(href);
  if(url?.origin!==base.origin||url.username||url.password||url.search||url.hash||(url.href!==href&&href!==base.origin))return;
  const section=document.createElement('div'),row=document.createElement('div'),name=document.createElement('b'),value=document.createElement('code'),copy=document.createElement('button'),status=document.createElement('small');
  section.className='hobo-setting';row.className='hobo-actions';name.textContent=label;value.textContent=href;
  copy.textContent='Copy';copy.setAttribute('aria-label','Copy '+label);copyValue(copy,value,status,'URL');
  row.append(name,copy);section.append(row,value,status);panel.append(section)
 }
 setting('Homepage URL',urls.homepage);
 setting('Webhook URL',urls.webhook);
 setting('Setup URL',urls.setup);
 if(Array.isArray(urls.callbacks))urls.callbacks.forEach((url,i)=>setting('Callback URL '+(i+1),url));
 const note=document.createElement('small');
 note.textContent='HoBo checks the homepage, webhook, permissions and events. Confirm the setup and callback URLs in GitHub.';
 panel.append(note)
}
function showRecovery(params,allowCheck=false){
 const action=params.recovery;
 if(!action)return;
 if(typeof action.heading==='string'&&action.heading.trim())$('heading').textContent=action.heading;
 if(typeof action.submit==='string'&&action.submit.trim())submit.textContent=action.submit;
 const panel=document.createElement('section');
 panel.className='hobo-recovery';panel.setAttribute('aria-label','Recovery actions');
 if(typeof action.code==='string'&&/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u.test(action.code))showDeviceCode(panel,action.code);
 const links=Array.isArray(action.links)?action.links:[];
 for(const link of links){
  if(!allowedRecoveryLink(link?.href,action.code)||typeof link.label!=='string'||!link.label.trim())continue;
  const a=document.createElement('a');
  a.href=link.href;
  if(link.href==='https://vercel.com/oauth/device')a.search='?user_code='+encodeURIComponent(action.code);
  a.target='_blank';a.rel='noopener noreferrer';a.textContent=link.label;
  a.setAttribute('aria-label',link.label+' (opens in a new tab)');
  if(allowCheck&&action.autocheck===true)a.onclick=()=>{
   returnCheck?.abort();returnCheck=new AbortController();
   const options={once:true,signal:returnCheck.signal};
   window.addEventListener('blur',()=>window.addEventListener('focus',()=>{
    if(a.isConnected&&!stopped&&!submit.disabled&&!submit.hidden)submit.click()
   },options),options)
  };
  panel.append(a)
 }
 if(panel.querySelector('a')){
  const hint=document.createElement('small');
  hint.textContent='Keep this tab open. Return here to check your progress.';
  panel.append(hint)
 }
 if(params.ownerApp===true&&action.appUrls)showAppUrls(panel,action.appUrls);
 const alternatives=new Map([['device','I enabled Device Flow · Get code'],['signed','Use a signing key'],['recheck','Recheck saved access'],['options','Back to access options']]);
 if(params.ownerApp===true&&alternatives.has(action.alternative)){
  const choice=document.createElement('button'),ticket=id;
  choice.type='button';choice.className='secondary';
  choice.textContent=alternatives.get(action.alternative);
  choice.onclick=()=>{
   if(!choice.isConnected||ticket!==id||!key||stopped||submit.disabled||submit.hidden)return;
   submit.disabled=true;submit.hidden=true;back.hidden=true;
   outgoing={answer:{id,action:'accept',content:{ownerAccessMethod:action.alternative}}};
   clearActions();$('message').textContent='Checking the selected method…';cycle()
  };
  panel.append(choice)
 }
 if(panel.childElementCount)fields.append(panel)
}
const pemValues=new WeakMap();
function attachKeyPicker(input){
 const label=document.createElement('label'),picker=document.createElement('input'),status=document.createElement('small');
 picker.type='file';picker.accept='.pem';label.textContent='Choose a PEM file instead';
 status.setAttribute('role','status');label.append(picker,status);fields.append(label);
 let revision=0;
 function reset(){
  revision++;pemValues.delete(input);status.textContent='';picker.value='';submit.disabled=false
 }
 function load(value){
  const pem=value.replace(/\r\n?/g,'\n').trim();
  input.value='';
  if(!pem||pem.length>input.maxLength||!/^-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(pem)){
   status.textContent='Choose a GitHub App private key in PEM format or paste it above.';return
  }
  pemValues.set(input,pem+'\n');input.value='••••••••';status.textContent='Private key ready for verification.'
 }
 input.oninput=()=>{if(pemValues.has(input))input.value=input.value.replaceAll('•','');reset()};
 input.onpaste=event=>{
  const value=event.clipboardData?.getData('text/plain');
  if(value){event.preventDefault();reset();load(value)}
 };
 picker.onchange=async()=>{
  const file=picker.files?.[0];if(!file)return;
  reset();input.value='';
  if(file.size>input.maxLength){status.textContent='This file is too large. Choose a PEM key or paste it above.';return}
  const current=revision;submit.disabled=true;
  try{
   const value=await file.text();
   if(input.isConnected&&revision===current)load(value)
  }catch{
   if(input.isConnected&&revision===current)status.textContent='Cannot read that file. Try again or paste the key above.'
  }finally{
   if(input.isConnected&&revision===current)submit.disabled=false
  }
 }
}
`;
