export function ownerDeviceView(nonce: string) {
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>HoBo · Owner session</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{background:#f1f5f4;color:#122c29;margin:0;font:16px/1.55 system-ui}main{max-width:35rem;margin:6vh auto;padding:2rem;background:white;border:1px solid #ceded9;border-radius:14px}strong{color:#006250}h1{line-height:1.2;font-size:1.6rem}p,label,small{display:block;overflow-wrap:anywhere;white-space:pre-wrap}small{color:#47645f}label{margin:1em 0}input,select,button{padding:.8rem;border:1px solid #829994;border-radius:6px;font:inherit;max-width:100%}input:not([type=checkbox]),select{display:block;width:100%;margin-top:.4rem}button{background:#006250;color:white;cursor:pointer;font-weight:600;margin:.4rem .5rem 0 0}button[type=button]{background:white;color:#163c36}a{color:#005c59}button:disabled{opacity:.6}
</style>
<main><strong>HoBo / Owner session</strong><h1 id="heading">Pair this browser</h1>
<p id="scope">Enter the one-time code from your HoBo session. Continue only if you requested this operation.</p>
<small>Private MCP forms are encrypted to the waiting HoBo process. Bitwarden setup may grant machine access and issue a one-day token that outlasts pairing. Cancel prevents the next target. An active deployment may finish. Never enter your master password, recovery phrase or MFA code here.</small>
<p id="message" role="status"></p><form autocomplete="off"><div id="fields"><label>Pairing code<input required autofocus name="pin" maxlength="12" spellcheck="false" autocapitalize="characters"></label></div><button>Pair browser</button><button type="button">Cancel</button></form></main>
<script nonce="${nonce}">
const $=id=>document.getElementById(id),form=document.querySelector('form'),submit=form.querySelector('button'),cancel=form.querySelector('[type=button]'),fields=$('fields');
const fingerprint=location.pathname.slice(1);

const bytes=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0)), enc=b=>btoa(String.fromCharCode(...new Uint8Array(b)));
let seq=0,key,pub,id,waiting=false,stopped=false,outgoing;
const iv=dir=>{const b=new Uint8Array(12);new DataView(b.buffer).setUint32(8,seq*2+dir);return {name:'AES-GCM',iv:b}};
async function start(){
 const params={name:'ECDH',namedCurve:'P-256'},sub=crypto.subtle;
 const server=await sub.importKey('raw',bytes(fingerprint.replaceAll('-','+').replaceAll('_','/')),params,false,[]);
 const client=await sub.generateKey(params,false,['deriveKey']);
 key=await sub.deriveKey({name:'ECDH',public:server},client.privateKey,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
 pub=enc(await sub.exportKey('raw',client.publicKey));
}
function end(text){
 stopped=true;key=null;outgoing=null;fields.replaceChildren();form.hidden=true;$('heading').textContent='Owner session';$('message').textContent=text;
}
function render(prompt,stage){
 if(id&&id===prompt?.id)return;
 fields.replaceChildren();id=prompt?.id;submit.hidden=!prompt;
 $('message').textContent=prompt?prompt.params.message:stage;
 if(!prompt)return;
 $('heading').textContent='Confirm in HoBo';
 const schema=prompt.params.requestedSchema;
 for(const [name,spec] of Object.entries(schema.properties)){
  const label=document.createElement('label');label.textContent=spec.title||name;fields.append(label);
  if(name==='link'){
   const url=new URL(spec.default);
   if(url.protocol!=='https:'||url.username||url.password)throw Error();
   const a=document.createElement('a');a.href=url.href;a.target='_blank';a.rel='noopener noreferrer';a.textContent=' · Open '+url.host;label.append(a);continue;
  }
  const input=document.createElement(spec.oneOf?'select':'input');input.name=name;
  if(spec.oneOf){
   input.add(new Option('Select…',''));
   for(const choice of spec.oneOf)input.add(new Option(choice.title,choice.const));
   input.value=spec.default||'';
  }else if(spec.type==='boolean'){input.type='checkbox'}
  else{input.type='password';input.autocomplete='off';input.spellcheck=false;input.maxLength=spec.maxLength||16384;input.minLength=spec.minLength||0}
  input.required=schema.required?.includes(name)||input.type==='checkbox';
  if(spec.description){const note=document.createElement('small');note.textContent=spec.description;label.append(note)}
  label.append(input);
 }
 submit.textContent='Continue';submit.disabled=false;
}
async function send(data){
 const body=enc(await crypto.subtle.encrypt(iv(0),key,new TextEncoder().encode(JSON.stringify(data))));
 const res=await fetch('/exchange',{method:'POST',redirect:'error',cache:'no-store',headers:{'content-type':'application/json'},body:JSON.stringify({seq,key:pub,body})});
 if(!res.ok)throw Error();
 const plain=await crypto.subtle.decrypt(iv(1),key,bytes(await res.text()));seq++;
 return JSON.parse(new TextDecoder().decode(plain));
}
async function cycle(){
 if(waiting||stopped)return;
 waiting=true;
 try{
  const message=outgoing||{};outgoing=null;
  const reply=await send(message);
  if(stopped)return;
  if(outgoing){setTimeout(cycle,0);return}
  $('scope').textContent=reply.scope;
  render(reply.prompt,reply.stage);
  if(reply.stage==='Completed'||reply.stage==='Stopped')return end(reply.stage);
  setTimeout(cycle,850);
 }catch{if(!stopped&&seq===0){form.hidden=false;fields.replaceChildren();$('message').textContent='Code refused or session expired. Reload to correct a typing error.';submit.hidden=true;cancel.hidden=true}else if(!stopped)end('Session closed. Check the result in HoBo.')}
 finally{waiting=false}
}
cancel.onclick=()=>{if(!key)return end('Cancelled');outgoing={cancel:true};fields.replaceChildren();form.hidden=true;$('message').textContent='Cancelling…';cycle()};
form.onsubmit=async event=>{
 event.preventDefault();submit.disabled=true;
 if(!key){
  const code=form.elements.pin.value.trim().toUpperCase().replaceAll('-','');
  try{await start()}catch{return end('Open the complete secure link in a supported browser.')}
  outgoing={code};$('heading').textContent='Connecting';
 }else{
  const content=Object.create(null);
  for(const input of fields.querySelectorAll('input,select'))if(input.value)content[input.name]=input.type==='checkbox'?input.checked:input.value;
  outgoing={answer:{id,action:'accept',content}};
 }
 fields.replaceChildren();submit.hidden=true;cycle()
};
if(!fingerprint||!isSecureContext)end('Use the complete private link from HoBo.');
</script></html>`;
}
