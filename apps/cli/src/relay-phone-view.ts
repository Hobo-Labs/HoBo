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
let timer,action,busy=false;
async function check(path="/state"){
 if(busy)return;
 clearTimeout(timer);busy=true;button.disabled=true;
 try{
  const res=await fetch(path,{method:path==="/state"?"GET":"POST",cache:"no-store",redirect:"error",headers:{"content-type":"application/json"}});
  if(!res.ok)throw Error();
  const current=await res.json();
  if(current.target){location.replace(current.target);return}
  label.textContent=current.name||"";
  if(current.stage==="approved"){
   action="/open";message.textContent="Phone confirmed. Open HoBo to review the release and connect your store.";
   button.textContent="Open HoBo";button.disabled=false;
  }else if(current.stage==="waiting"){
   message.textContent="Confirm this device name in the original chat. Return to this tab afterwards. Do not send any codes or credentials.";
   button.textContent="Waiting for approval";timer=setTimeout(()=>check(),2500);
  }else if(current.stage==="new"){
   action="/request";button.textContent="Connect this phone";button.disabled=false;
   if(path==="/request")message.textContent="Allow this site’s cookies and try again.";
  }else{
   button.hidden=true;message.textContent="This request has closed or is already open. Keep the original HoBo tab for the result.";
  }
 }catch{
  message.textContent="The connection was interrupted. Checking the current step without repeating your request.";
  timer=setTimeout(()=>check(),5000);
 }finally{busy=false}
}
button.onclick=()=>check(action);
document.addEventListener("visibilitychange",()=>{if(!document.hidden)check()});
check();
</script></html>`
	);
}
