import { deviceFrame } from "./owner-device-frame.js";

export function phonePage(nonce: string, revision: string) {
	return (
		deviceFrame(
			nonce,
			"Connect this phone",
			`<p>Review the HoBo CI release for <strong style="font:inherit">hobo-ci.vercel.app</strong>.</p>
<p><small>Hobo-Labs/HoBo · main · ${revision.slice(0, 12)}<br>Vercel preview → production</small></p>
<p id="message" role="status">Request access, then confirm this browser in your original conversation.</p>
<output id="name" aria-live="polite"></output>
<div class="hobo-actions"><button id="connect" disabled>Connect this phone</button></div>`,
			"Only approve the device name shown here. Keep this tab open. Connecting the browser does not approve a deployment.",
		) +
		`<script nonce="${nonce}">
const button=document.getElementById("connect"),message=document.getElementById("message"),label=document.getElementById("name");
let timer,phase="idle";
async function read(path){
 const res=await fetch(path,{method:path==="/state"?"GET":"POST",cache:"no-store",redirect:"error",headers:{"content-type":"application/json"}});
 if(!res.ok)throw Error();
 return res.json();
}
async function check(path="/state"){
 if(phase!=="idle")return;
 clearTimeout(timer);phase="checking";button.disabled=true;
 try{
  const current=await read(path);
  label.textContent=current.name||"";
  if(current.stage==="approved"){
   button.hidden=true;message.textContent="Phone confirmed. Opening the private review…";
   if(document.hidden)return;
   phase="opening";
   const {target}=await read("/open");
   if(!/^[/][A-Za-z0-9_-]{87}#code=[A-F0-9]{10}$/.test(target))throw Error();
   location.replace(target);
  }else if(current.stage==="waiting"){
   message.textContent="Confirm this device name in the original chat. Return to this tab afterwards. Do not send any codes or credentials.";
   button.textContent="Waiting for approval";timer=setTimeout(()=>check(),2500);
  }else if(current.stage==="new"){
   button.textContent="Connect this phone";button.disabled=false;
   if(path==="/request")message.textContent="Allow this site’s cookies and try again.";
  }else{
   button.hidden=true;message.textContent="This request has closed or is already open. Keep the original HoBo tab for the result.";
  }
 }catch{
  if(phase==="opening"){message.textContent="The private review could not open. HoBo did not repeat the request.";return}
  message.textContent="The connection was interrupted. Checking the current step without repeating your request.";
  timer=setTimeout(()=>check(),5000);
 }finally{if(phase==="checking")phase="idle"}
}
button.onclick=()=>check("/request");
document.addEventListener("visibilitychange",()=>{if(!document.hidden)check()});
check();
</script></html>`
	);
}
