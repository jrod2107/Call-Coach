/* jobstatus.js: the one copy of what the job statuses are called and how they look, shared by To book and Jobs.

   The database works the status out (function job_statuses, see supabase/migrations/20261229000000_job_statuses.sql).
   This file only shows it, and saves what the office sets. Who may see or change a status is decided by the
   database, never here. Nothing here writes to Housecall Pro.
     await JobStatus.list(SB)            every job that needs the office now, plus visits in the next days
     await JobStatus.list(SB,ids)        the status of these jobs; both return {data,error}
     await JobStatus.reasons(SB)         the reasons the office can pick (managers edit them in Settings)
     JobStatus.pills(s), .detail(s)      HTML for one status row
     JobStatus.form(s,reasons,saving)    HTML for the "status and reason" form (form class "jsform")
     await JobStatus.save(SB,formEl), await JobStatus.answer(SB,jobId,startAt,answer) */
(function(){
  if(window.JobStatus)return;
  const TZ='America/Chicago';
  const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const NAMES={follow_up:['Follow up with customer','warn'],waiting:['Booked, waiting to schedule','warn'],scheduled:['Scheduled','info'],confirmed:['Confirmed appointment','good'],
    in_progress:['In progress','good'],reschedule:['Needs a reschedule','bad'],done_unpaid:['Work done, not paid','warn'],paid:['Paid and closed','good'],
    cancelled:['Cancelled',''],lost:['Cancelled / lost',''],no_update:['No update','bad']};
  const ANSWERS={asked_to_move:['Customer asked to move it','bad'],needs_look:['Reply needs a look','warn']};
  /* What the office may set by hand. The rest comes from the calendar, the reports and Housecall Pro. */
  const HAND=['reschedule','waiting','follow_up'];
  const pill=(l,t)=>`<span class="pill ${t||''}">${esc(l)}</span>`;
  const ctDay=d=>new Date(d).toLocaleDateString('en-CA',{timeZone:TZ});
  const days=d=>d?Math.max(0,Math.round((new Date(ctDay(Date.now())+'T12:00:00Z')-new Date(ctDay(d)+'T12:00:00Z'))/864e5)):null;
  const when=d=>new Date(d).toLocaleString('en-US',{timeZone:TZ,weekday:'short',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
  const short=d=>new Date(d+'T12:00:00Z').toLocaleDateString('en-US',{timeZone:'UTC',month:'short',day:'numeric'});
  const name=k=>(NAMES[k]||[k])[0];
  const needsWork=s=>['follow_up','waiting','reschedule','no_update'].includes(s.status);

  function pills(s){
    const n=NAMES[s.status]||[s.status,''],a=ANSWERS[s.visit_answer];
    return pill(n[0],n[1])+(a?' '+pill(a[0],a[1]):'')+(s.possible_callback?' '+pill('Possible callback','warn'):'');
  }
  function parts(s){
    if(!s.parts_total||!needsWork(s))return '';
    if(s.parts_ready)return pill(s.parts_here===s.parts_total?(s.parts_total===1?'Part is here, call to book':'All '+s.parts_total+' parts are here, call to book'):s.parts_here+' of '+s.parts_total+' parts here, OK to go','good');
    return pill('Parts: '+s.parts_here+' of '+s.parts_total+' here','warn')+(s.parts_eta?` <span class="muted">next one due ${esc(short(s.parts_eta))}</span>`:'');
  }
  /* The reason, how long it has been, and the note. */
  function detail(s){
    const n=days(s.since),out=[];
    if(s.reason)out.push(`<b>${esc(s.reason)}</b>`);
    else if(s.status==='waiting')out.push('<b>No reason given yet</b>');
    if(s.status==='no_update')out.push("We don't know yet what happened at the last visit");
    if(needsWork(s)&&n!=null)out.push(n===0?'since today':n===1?'for 1 day':'for '+n+' days');
    if(s.status==='confirmed'&&s.answer_by)out.push('confirmed with '+esc(s.answer_by));
    const by=s.source==='report'?'from the End of day report':s.source==='parts'?'a part was asked for after the visit':s.set_by_name?'set by '+esc(s.set_by_name.split(/[ @]/)[0]):'';
    return `${out.join(', ')}${by?` <span class="muted">(${by})</span>`:''}${s.note?` “${esc(s.note)}”`:''}`;
  }
  function form(s,reasons,saving){
    const cur=s.source==='office'?s.status+'|'+(s.reason_id||''):s.reason_id?s.status+'|'+s.reason_id:'';
    const opt=(v,l)=>`<option value="${esc(v)}"${v===cur?' selected':''}>${esc(l)}</option>`;
    return `<form class="jsform" data-job="${esc(s.job_id)}" style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;flex-basis:100%;background:var(--sunk);border-radius:var(--r);padding:10px 12px">
      <label class="fld" style="flex:1 1 240px"><span>Status and reason</span><select name="pick" required style="min-height:44px;width:100%"><option value="">Pick one</option>
       ${HAND.map(k=>`<optgroup label="${esc(name(k))}">${(reasons||[]).filter(r=>r.status===k&&(r.active||k+'|'+r.id===cur)).map(r=>opt(k+'|'+r.id,r.label)).join('')}</optgroup>`).join('')}
       <optgroup label="No longer happening">${opt('lost|','Cancelled / lost (say why in the note)')}</optgroup></select></label>
      <label class="fld" style="flex:1 1 220px"><span>Note</span><input name="note" maxlength="300" value="${esc(s.note||'')}" style="min-height:44px;width:100%"></label>
      <button class="btn primary" type="submit" style="min-height:44px"${saving?' disabled':''}>${saving?'Saving…':'Save status'}</button>
      ${s.source==='office'?'<button type="button" data-a="jsclear" style="min-height:44px">Take off what we set</button>':''}
      <button type="button" data-a="jscancel" style="min-height:44px">Cancel</button><span class="muted" role="status" data-msg style="flex-basis:100%"></span></form>`;
  }
  async function list(sb,ids){
    if(!ids)return sb.rpc('job_statuses',{});
    const u=[...new Set(ids)],out=[];
    for(let i=0;i<u.length;i+=500){const r=await sb.rpc('job_statuses',{p_jobs:u.slice(i,i+500)});if(r.error)return r;out.push(...(r.data||[]))}
    return {data:out,error:null};
  }
  const reasons=async sb=>(await sb.from('job_status_reasons').select('id,status,label,active,sort').order('sort').order('label').limit(300)).data||[];
  const put=(sb,row)=>sb.from('job_status_marks').upsert(row,{onConflict:'job_id'});
  async function save(sb,f){
    const [status,reason]=f.pick.value.split('|'),note=f.note.value.trim(),msg=f.querySelector('[data-msg]');
    if(!status){msg.textContent='Pick a status and reason.';f.pick.focus();return {skip:true}}
    if(status==='lost'&&!note){msg.textContent='Say why in the note.';f.note.focus();return {skip:true}}
    return put(sb,{job_id:f.dataset.job,status,reason_id:reason||null,note:note||null});
  }
  const clear=(sb,job)=>put(sb,{job_id:job,status:'cleared',reason_id:null,note:null});
  const answer=(sb,job,start,a)=>sb.from('visit_confirmations').upsert({job_id:job,start_at:start,answer:a},{onConflict:'job_id,start_at'});
  window.JobStatus={NAMES,HAND,name,pills,parts,detail,form,list,reasons,save,clear,answer,days,when,ctDay,needsWork};
})();
