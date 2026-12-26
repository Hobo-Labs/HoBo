export const deliveryCss = `
.delivery{list-style:none;padding:0;margin:.85rem 0 0}.delivery+.stages{margin-top:1.2rem}
.delivery li{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:.4rem 1.2rem;padding:.55rem 0;border-top:1px solid var(--line)}
.delivery li>div{flex:1 1 18rem;min-width:0}.delivery p{margin:.2rem 0 0;color:var(--quiet)}
.actions{display:flex;flex-wrap:wrap;gap:.5rem}
.actions button{background:var(--paper);color:var(--ink)}.actions button:hover{background:var(--ink);color:var(--paper)}
#decide{flex:1 1 100%;padding:.8rem 0}#decide[hidden],#decide label[hidden]{display:none}#decide p{flex:1 1 100%;margin:0;color:var(--ink);font-weight:700}
#cancel{background:var(--paper);color:var(--ink)}
#outcome{border-inline-start:4px solid var(--accent);padding:.5rem 1rem;margin:1.2rem 0 0}#outcome:empty{display:none}
button:disabled{cursor:wait}
`;

export const deliveryForm =
	'<p id="outcome" role="status" aria-live="polite" tabindex="-1"></p><form id="decide" hidden autocomplete="off" aria-labelledby="ask"><p id="ask"></p><label id="why">Reason<input id="reason" aria-describedby="ask" maxlength="1024" autocomplete="off"></label><button id="apply" type="submit" aria-describedby="ask">Confirm</button><button id="cancel" type="button">Cancel</button></form>';

export const deliveryScript = `
const find=id=>document.getElementById(id);
const form=find('decide'),reason=find('reason'),outcome=find('outcome'),apply=find('apply'),cancel=find('cancel');
const NOTE='cd-delivery-outcome';
const attemptOf=key=>'cd-delivery-attempt:'+key;
const show=text=>{sessionStorage.setItem(NOTE,text);location.reload()};
let opener,action,busy=false;
const say=text=>{outcome.textContent=text;outcome.focus()};
const saved=sessionStorage.getItem(NOTE);
if(saved){sessionStorage.removeItem(NOTE);say(saved)}
const close=()=>{form.hidden=true;reason.value='';action=undefined;if(opener)opener.focus()};
document.addEventListener('click',event=>{
 const button=event.target.closest('button[data-action]');
 if(!button||busy)return;
 opener=button;action=JSON.parse(button.dataset.action);
 const explains=button.dataset.reason!==undefined;
 find('ask').textContent=button.dataset.ask;
 find('why').hidden=!explains;reason.required=explains;reason.value='';
 apply.textContent=button.textContent;
 outcome.textContent='';
 button.closest('li').append(form);form.hidden=false;
 (explains?reason:apply).focus();
});
cancel.addEventListener('click',()=>{if(!busy)close()});
form.addEventListener('keydown',event=>{if(event.key==='Escape'&&!busy)close()});
form.addEventListener('submit',async event=>{
 event.preventDefault();
 if(busy||!action)return;
 const command={...action};
 if(reason.required){
  if(!reason.value.trim()){reason.focus();return}
  command.reason=reason.value.trim();
 }
 const key=action.idempotencyKey,attempt=key?Number(sessionStorage.getItem(attemptOf(key))):0;
 if(attempt)command.idempotencyKey=key+'-'+attempt;
 busy=true;apply.disabled=true;cancel.disabled=true;
 const options={credentials:'same-origin',cache:'no-store',redirect:'error'};
 let sent=false;
 try{
  const session=await fetch('/v1/cd/dashboard/review/choices',{...options,headers:{'x-requested-with':'HoBo-CD'},signal:AbortSignal.timeout(10000)});
  if(session.status===401){say('Sign in as an operator to do this. Nothing was sent.');return}
  if(!session.ok)throw new Error();
  const {csrf}=await session.json();
  sent=true;
  const response=await fetch('/v1/cd/actions/delivery',{...options,method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(command),signal:AbortSignal.timeout(20000)});
  const result=await response.json();
  if(result.ok===true&&['applied','proposed','rejected'].includes(result.status)){
   show(result.status==='proposed'?'Recorded as proposal '+result.id+'. A person with the grant decides it.':opener.dataset.done+' · '+result.id);
   return;
  }
  const cause=Array.isArray(result.reasons)&&result.reasons[0];
  if(cause){
   if(key)sessionStorage.setItem(attemptOf(key),String(attempt+1));
   (response.status===409?show:say)('Refused · '+cause.message+'. '+cause.remediation);
  }else if(response.status>=500||result.decision==='uncertain')throw new Error();
  else say('Refused · '+(result.remediation||'Check your operator session.'));
 }catch{say(sent?'No answer was confirmed, so this may have taken effect. Refresh to see the current state before you try again.':'The operator session could not be checked. Nothing was sent.')}
 finally{busy=false;apply.disabled=false;cancel.disabled=false}
});
`;
