/* Office end of day: each CSR confirms the jobs they booked today.

   "My bookings" lists the jobs the signed-in CSR booked today through the intake guide (intakes saved today with
   outcome "job"). Intakes saved before the Hub recorded who was signed in are matched by the name picked in the guide.
   For each job the CSR picks New, Reschedule or Callback and answers "Any further details needed?". A job booked
   outside the guide can be added by job number. It saves as you go. Send report locks it and posts a summary to
   Customer Watch (the office-eod-send server function does that, not this page).

   "Office reports" (managers and admins) shows every CSR's report for the day.

   This file shares the End of day page's state (S), database client (SB) and helpers. Who may see and change what is
   decided by the database (see the office_eod_reports migration), never by this page. */
(function(){
const KINDS=[['new','New job'],['reschedule','Reschedule'],['callback','Callback']];
const KIND=Object.fromEntries(KINDS);
const KIND_HELP={
  new:'A new repair for this customer.',
  reschedule:'Good return. The customer needed to move their appointment, or we are going back to install a part.',
  callback:'Bad return. The customer has the same problem again within 30 days of our visit, so we need to find out why.'};
const O={rows:[],rep:null,ent:{},recent:{},add:{q:'',found:null,msg:''},sum:{reps:[],ents:[],jobs:{},intakes:{},booked:[]},busy:false};
const fmtDay=iso=>iso?new Date(iso).toLocaleDateString('en-US',{timeZone:TZ,weekday:'short',month:'short',day:'numeric'}):'';
const visit=j=>j&&j.scheduled_start?fmtDay(j.scheduled_start)+', '+fmtTime(j.scheduled_start):'Not scheduled yet';
const nameOf=(j,i)=>(j&&j.customer_name)||(i&&i.customer?[i.customer.first,i.customer.last].filter(Boolean).join(' '):'')||'Customer';
const applOf=i=>i&&Array.isArray(i.units)?i.units.map(u=>u&&u.app).filter(Boolean).join(', '):'';
const minus=(d,n)=>{const t=new Date(d+'T12:00:00Z');t.setUTCDate(t.getUTCDate()-n);return t.toISOString().slice(0,10)};
const locked=()=>!!O.rep&&O.rep.status==='sent';
const JOB_COLS='id,hcp_job_id,job_number,customer_name,customer_hcp_id,city,job_type,scheduled_start,work_status';

/* ---------- loading ---------- */
async function jobsByHcp(ids){
  ids=[...new Set(ids.filter(Boolean))];if(!ids.length)return [];
  const {data,error}=await SB.from('jobs').select(JOB_COLS).in('hcp_job_id',ids);if(error)throw error;return data||[];
}
async function jobsById(ids){
  ids=[...new Set(ids.filter(Boolean))];if(!ids.length)return [];
  const {data,error}=await SB.from('jobs').select(JOB_COLS).in('id',ids);if(error)throw error;return data||[];
}
/* Earlier visits for the same customer in the 30 days before the day, so a likely callback is flagged. */
async function loadRecent(){
  O.recent={};
  const cust=[...new Set(O.rows.map(r=>r.job&&r.job.customer_hcp_id).filter(Boolean))];if(!cust.length)return;
  const {data,error}=await SB.from('jobs').select('id,job_number,customer_hcp_id,scheduled_start,job_type').in('customer_hcp_id',cust)
    .is('deleted_at',null).is('canceled_at',null).gte('scheduled_start',dayStart(minus(S.date,30))).lt('scheduled_start',dayStart(S.date)).order('scheduled_start',{ascending:false});
  if(error)throw error;
  for(const r of O.rows){if(!r.job)continue;const prev=(data||[]).filter(x=>x.customer_hcp_id===r.job.customer_hcp_id&&x.id!==r.job.id);if(prev.length)O.recent[r.key]=prev}
}
async function loadMine(){
  const me=S.me,name=String(me.display_name||'').replace(/[",()]/g,'');
  let q=SB.from('intakes').select('id,created_at,csr,outcome,customer,units,hcp_job_id,booked_by').eq('outcome','job')
    .gte('created_at',dayStart(S.date)).lt('created_at',dayStart(nextDay(S.date))).order('created_at');
  q=name?q.or(`booked_by.eq.${me.id},and(booked_by.is.null,csr.eq."${name}")`):q.eq('booked_by',me.id);
  const r1=await q.limit(300);if(r1.error)throw r1.error;const intakes=r1.data||[];
  const r2=await SB.from('office_eod_reports').select('*').eq('user_id',me.id).eq('work_date',S.date).maybeSingle();
  if(r2.error)throw r2.error;O.rep=r2.data||null;
  let ents=[];if(O.rep){const e=await SB.from('office_eod_entries').select('*').eq('report_id',O.rep.id);if(e.error)throw e.error;ents=e.data||[]}
  const jobs=[...await jobsByHcp(intakes.map(i=>i.hcp_job_id)),...await jobsById(ents.map(e=>e.job_id))];
  const jb=Object.fromEntries(jobs.map(j=>[j.id,j])),jh=Object.fromEntries(jobs.map(j=>[j.hcp_job_id,j]));
  O.ent={};O.rows=intakes.map(i=>({key:'i:'+i.id,intake:i,job:jh[i.hcp_job_id]||null}));
  for(const e of ents){
    if(e.intake_id){O.ent['i:'+e.intake_id]=e;if(!O.rows.some(r=>r.key==='i:'+e.intake_id))O.rows.push({key:'i:'+e.intake_id,intake:null,job:jb[e.job_id]||null})}
    else{O.ent['j:'+e.job_id]=e;O.rows.push({key:'j:'+e.job_id,intake:null,job:jb[e.job_id]||null,byHand:true})}
  }
  await loadRecent();
}
async function loadSum(){
  const r=await SB.from('office_eod_reports').select('*').eq('work_date',S.date).order('user_name');if(r.error)throw r.error;
  const reps=r.data||[],ids=reps.map(x=>x.id);
  let ents=[];if(ids.length){const e=await SB.from('office_eod_entries').select('*').in('report_id',ids);if(e.error)throw e.error;ents=e.data||[]}
  const b=await SB.from('intakes').select('id,csr,booked_by,customer,units,hcp_job_id').eq('outcome','job')
    .gte('created_at',dayStart(S.date)).lt('created_at',dayStart(nextDay(S.date))).limit(1000);if(b.error)throw b.error;
  const booked=b.data||[];
  const jobs=[...await jobsByHcp(booked.map(i=>i.hcp_job_id)),...await jobsById(ents.map(e=>e.job_id))];
  O.sum={reps,ents,booked,jobs:Object.fromEntries(jobs.map(j=>[j.id,j])),byHcp:Object.fromEntries(jobs.map(j=>[j.hcp_job_id,j])),intakes:Object.fromEntries(booked.map(i=>[i.id,i]))};
}

/* ---------- saving (as you go) ---------- */
async function ensureReport(){
  if(O.rep)return O.rep;
  if(DEMO){O.rep={id:'demo-o',status:'draft',work_date:S.date,day_note:''};return O.rep}
  const {data,error}=await SB.from('office_eod_reports').insert({work_date:S.date,user_name:S.me.display_name||S.me.email}).select().single();
  if(error)throw error;O.rep=data;return data;
}
async function saveEntry(key,patch){
  if(locked())return;
  const row=O.rows.find(r=>r.key===key);if(!row)return;
  const cur=O.ent[key]||{kind:null,details_needed:null,details:''};Object.assign(cur,patch);O.ent[key]=cur;
  try{
    const rep=await ensureReport();
    if(DEMO){cur.id=cur.id||'demo-'+key;return}
    const vals={kind:cur.kind,details_needed:cur.details_needed,details:cur.details||''};
    if(cur.id){const {error}=await SB.from('office_eod_entries').update(vals).eq('id',cur.id);if(error)throw error}
    else{const ins={report_id:rep.id,...vals,intake_id:row.intake?row.intake.id:null,job_id:row.job?row.job.id:null,added_by_hand:!!row.byHand};
      const {data,error}=await SB.from('office_eod_entries').insert(ins).select().single();if(error)throw error;Object.assign(cur,data)}
  }catch(e){toast('Not saved: '+(e.message||e),true)}
}
async function saveNote(v){
  if(locked())return;
  try{const rep=await ensureReport();rep.day_note=v;if(DEMO)return;
    const {error}=await SB.from('office_eod_reports').update({day_note:v}).eq('id',rep.id);if(error)throw error}
  catch(e){toast('Not saved: '+(e.message||e),true)}
}
async function findJob(){
  const n=String(O.add.q||'').trim().replace(/^#/,'');O.add.found=null;O.add.msg='';
  if(!/^\d{1,9}$/.test(n)){O.add.msg='Type the job number from Housecall Pro.';return}
  if(DEMO){O.add.found={id:'jx'+n,job_number:n,customer_name:'Sample Customer X',job_type:'Washer',scheduled_start:new Date().toISOString()};return}
  const {data,error}=await SB.from('jobs').select(JOB_COLS).eq('job_number',n).is('deleted_at',null).limit(1);
  if(error){O.add.msg=error.message;return}
  if(!data||!data.length){O.add.msg=`No job #${n} in the Hub yet. New jobs show up within 10 minutes of being made in Housecall Pro.`;return}
  O.add.found=data[0];
}
async function addFound(){
  const j=O.add.found;if(!j||locked())return;
  if(O.rows.some(r=>r.job&&r.job.id===j.id)){toast(`Job #${j.job_number} is already on your report.`,true);return}
  try{
    const rep=await ensureReport();let ent={kind:null,details_needed:null,details:''};
    if(!DEMO){const {data,error}=await SB.from('office_eod_entries').insert({report_id:rep.id,job_id:j.id,added_by_hand:true}).select().single();if(error)throw error;ent=data}
    else ent.id='demo-j'+j.id;
    O.rows.push({key:'j:'+j.id,intake:null,job:j,byHand:true});O.ent['j:'+j.id]=ent;O.add={q:'',found:null,msg:''};
    if(!DEMO)await loadRecent();
    toast(`Added job #${j.job_number}. Now pick what kind it is.`);
  }catch(e){toast('Not added: '+(e.message||e),true)}
}
async function removeRow(key){
  const e=O.ent[key];if(locked())return;
  try{if(!DEMO&&e&&e.id){const {error}=await SB.from('office_eod_entries').delete().eq('id',e.id);if(error)throw error}
    O.rows=O.rows.filter(r=>r.key!==key);delete O.ent[key];toast('Removed from your report.')}
  catch(err){toast('Not removed: '+(err.message||err),true)}
}
const answered=k=>{const e=O.ent[k];return !!(e&&e.kind&&e.details_needed!==null&&e.details_needed!==undefined&&(!e.details_needed||String(e.details||'').trim()))};
async function send(){
  const missing=O.rows.filter(r=>!answered(r.key));
  if(missing.length){toast(`Answer both questions on every job first. ${missing.length} still to do.`,true);
    const el=document.querySelector(`[data-okey="${missing[0].key}"]`);if(el)el.scrollIntoView({behavior:'smooth',block:'center'});return}
  O.busy=true;render();
  try{
    await ensureReport();
    if(DEMO){await new Promise(r=>setTimeout(r,400));O.rep.status='sent';O.rep.sent_at=new Date().toISOString();O.rep.watch_posted_at=O.rep.sent_at}
    else{
      for(const el of document.querySelectorAll('textarea[data-of]')){const b=el.closest('[data-okey]');if(b)await saveEntry(b.dataset.okey,{details:el.value})}
      const n=$('oDayNote');if(n)await saveNote(n.value);
      const {data,error}=await SB.functions.invoke('office-eod-send',{body:{report_id:O.rep.id}});
      if(error){let m=error.message;try{m=(await error.context.json()).error||m}catch(_){}throw new Error(m)}
      await loadMine();
      toast(data&&data.ok?'Report sent. Thanks.':'Report sent, but Customer Watch did not get it. Press Try again.',!(data&&data.ok));
    }
  }catch(e){toast('Not sent: '+(e.message||e),true)}
  O.busy=false;render();
}

/* ---------- views ---------- */
function vRow(r){
  const e=O.ent[r.key]||{},ro=locked(),i=r.intake,j=r.job,prev=O.recent[r.key]||[];
  const btn=(f,v,l,on)=>`<button type="button" data-a="o-pick" data-f="${f}" data-v="${v}" aria-pressed="${on}" ${ro?'disabled':''}>${esc(l)}</button>`;
  const state=answered(r.key)?pill(KIND[e.kind]+(e.details_needed?', details needed':''),e.kind==='callback'||e.details_needed?'warn':'good'):pill('Not filled in','warn');
  return `<section class="job" data-okey="${esc(r.key)}">
    <div class="name">${j&&j.job_number?'#'+esc(j.job_number)+' ':''}${esc(nameOf(j,i))} <span class="muted">${esc((j&&j.city)||(i&&i.customer&&i.customer.cityTxt)||'')}</span>
      ${state} ${r.byHand?pill('Added by hand','info'):''}</div>
    <div class="muted">${esc([applOf(i)||(j&&j.job_type)||'','Visit: '+visit(j),i?'Booked '+fmtTime(i.created_at):''].filter(Boolean).join(' · '))}
      ${!j&&i&&i.hcp_job_id?' · The job copy has not caught up yet (it refreshes every 10 minutes).':''}</div>
    ${prev.length?`<div class="notice">Possible callback: we were at this customer's home ${prev.map(p=>esc(fmtDay(p.scheduled_start))+(p.job_number?' (job #'+esc(p.job_number)+(p.job_type?', '+esc(p.job_type):'')+')':'')).join(' and ')}. If it is the same problem, pick Callback.</div>`:''}
    <div class="fld"><span class="lbl">What kind of booking is this?</span>
      <div class="choices">${KINDS.map(([v,l])=>btn('kind',v,l,e.kind===v)).join('')}</div>
      ${e.kind?`<div class="muted">${esc(KIND_HELP[e.kind])}</div>`:''}</div>
    <div class="fld"><span class="lbl">Any further details needed?</span>
      <div class="choices">${btn('details_needed','no','No, all set',e.details_needed===false)}${btn('details_needed','yes','Yes',e.details_needed===true)}</div></div>
    ${e.details_needed?`<label class="fld"><span>What is still needed?</span><textarea data-of="details" maxlength="1000" ${ro?'disabled':''}>${esc(e.details||'')}</textarea></label>`:''}
    ${r.byHand&&!ro?`<div><button type="button" data-a="o-remove">Remove from my report</button></div>`:''}
  </section>`;
}
function vAdd(){
  if(locked())return '';
  const f=O.add.found;
  return `<div class="partsbox" style="margin-top:16px">
    <div class="lbl">Booked a job without the intake guide? Add it by job number.</div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end">
      <label class="fld" style="max-width:200px"><span>Job number</span><input id="oJobNo" inputmode="numeric" autocomplete="off" value="${esc(O.add.q)}"></label>
      <button type="button" data-a="o-find">Find job</button></div>
    ${O.add.msg?`<div class="muted">${esc(O.add.msg)}</div>`:''}
    ${f?`<div>#${esc(f.job_number)} ${esc(f.customer_name||'')} <span class="muted">${esc([f.job_type,'Visit: '+visit(f)].filter(Boolean).join(' · '))}</span>
      <div style="margin-top:6px"><button type="button" class="primary" data-a="o-add">Add job #${esc(f.job_number)} to my report</button></div></div>`:''}
  </div>`;
}
function vMine(){
  const ro=locked(),done=O.rows.filter(r=>answered(r.key)).length,n=k=>O.rows.filter(r=>(O.ent[r.key]||{}).kind===k).length;
  const stat=(v,l)=>`<div class="stat"><b>${v}</b>${esc(l)}</div>`;
  const top=ro?`<div class="notice ${O.rep.watch_error?'bad':'good'}">Sent at ${esc(fmtTime(O.rep.sent_at))}. ${O.rep.watch_posted_at?'The summary is in Customer Watch.':O.rep.watch_error?'Customer Watch: '+esc(O.rep.watch_error):''}</div>`:'';
  return `${top}
    <div class="stats">${stat(O.rows.length,'jobs booked')}${stat(n('new'),'new')}${stat(n('reschedule'),'reschedules')}${stat(n('callback'),'callbacks')}</div>
    ${O.rows.length?O.rows.map(vRow).join(''):`<div class="notice">No jobs booked through the intake guide under your name for ${esc(dayLabel(S.date))}. If you booked one another way, add it below.</div>`}
    ${vAdd()}
    <label class="fld" style="margin-top:16px"><span>Anything else about the day (optional)</span>
      <textarea id="oDayNote" maxlength="2000" ${ro?'disabled':''}>${esc((O.rep&&O.rep.day_note)||'')}</textarea></label>
    <div class="sendbar">
      <div class="grow muted">${ro?'This report is sent and locked.':`${done} of ${O.rows.length} jobs filled in. Saved as you go.`}</div>
      ${ro?(O.rep.watch_error?'<button class="primary" data-a="o-send">Try again</button>':'')
        :`<button class="primary" data-a="o-send" ${O.busy?'disabled':''}>${O.busy?'Sending…':'Send report'}</button>`}
    </div>`;
}
function vSum(){
  const {reps,ents,booked,jobs,byHcp,intakes}=O.sum;
  const stat=(v,l)=>`<div class="stat"><b>${v}</b>${esc(l)}</div>`,n=k=>ents.filter(e=>e.kind===k).length;
  /* Who booked today: by account where the intake knows it, else by the name picked in the guide. */
  const repByUser=Object.fromEntries(reps.map(r=>[r.user_id,r]));
  const people={};
  for(const i of booked){const r=i.booked_by&&repByUser[i.booked_by];const who=r?r.user_name:(i.csr||'Unknown');people[who]=(people[who]||0)+1}
  for(const r of reps)if(!(r.user_name in people))people[r.user_name]=0;
  const repOf=name=>reps.find(r=>r.user_name===name);
  const line=e=>{const i=intakes[e.intake_id],j=jobs[e.job_id]||(i&&byHcp[i.hcp_job_id]);
    return `<div class="line"><div class="main">
      <div>${j&&j.job_number?'<b>#'+esc(j.job_number)+'</b> ':''}${esc(nameOf(j,i))} <span class="muted">${esc([applOf(i)||(j&&j.job_type)||'','Visit: '+visit(j)].filter(Boolean).join(' · '))}</span></div>
      <div>${e.kind?pill(KIND[e.kind],e.kind==='callback'?'bad':e.kind==='reschedule'?'info':'good'):pill('Not picked','warn')}
        ${e.details_needed?pill('Details needed','warn'):''} ${e.added_by_hand?pill('Added by hand',''):''}</div>
      ${e.details_needed&&e.details?`<div class="txt"><b>Still needed:</b> ${esc(e.details)}</div>`:''}
    </div></div>`};
  const block=([name,count])=>{const r=repOf(name),es=r?ents.filter(e=>e.report_id===r.id):[];
    const state=!r?pill('No report yet','warn'):r.status==='sent'?pill('Report sent '+fmtTime(r.sent_at),'good'):pill('Started, not sent','warn');
    return `<div class="tech"><header><h2>${esc(name)}</h2>${state}<span class="muted">${count} booked through the guide</span></header>
      ${es.map(line).join('')}
      ${r&&r.day_note?`<div class="line"><div class="main"><span class="muted">About the day</span><div class="txt">${esc(r.day_note)}</div></div></div>`:''}</div>`};
  return `<div class="stats">${stat(booked.length,'jobs booked through the guide')}${stat(n('reschedule'),'reschedules')}${stat(n('callback'),'callbacks')}${stat(ents.filter(e=>e.details_needed).length,'need more details')}</div>
    ${Object.entries(people).sort().map(block).join('')||`<div class="notice">No office bookings or reports for ${esc(dayLabel(S.date))}.</div>`}`;
}

/* ---------- events ---------- */
async function click(el,a){
  const box=el.closest('[data-okey]'),key=box&&box.dataset.okey;
  if(a==='o-pick'){const f=el.dataset.f,v=el.dataset.v;
    await saveEntry(key,f==='kind'?{kind:v}:{details_needed:v==='yes',...(v==='no'?{details:''}:{})});keepRender();
    if(f==='details_needed'&&v==='yes'){const t=document.querySelector(`[data-okey="${key}"] textarea`);if(t)t.focus()}}
  if(a==='o-remove')await removeRow(key),keepRender();
  if(a==='o-find'){O.add.q=($('oJobNo')||{}).value||'';await findJob();keepRender()}
  if(a==='o-add'){await addFound();keepRender()}
  if(a==='o-send')send();
}
function change(e){
  if(e.target.id==='oDayNote'){saveNote(e.target.value);return true}
  if(e.target.id==='oJobNo'){O.add.q=e.target.value;return true}
  const f=e.target.dataset&&e.target.dataset.of,b=e.target.closest&&e.target.closest('[data-okey]');
  if(f&&b){saveEntry(b.dataset.okey,{details:e.target.value});return true}
  return false;
}

/* ---------- stand-in data, local preview only ---------- */
function demo(){
  const at=h=>{const t=new Date(dayStart(S.date));t.setUTCHours(t.getUTCHours()+h);return t.toISOString()};
  const day=n=>{const t=new Date(dayStart(S.date));t.setUTCDate(t.getUTCDate()+n);t.setUTCHours(t.getUTCHours()+15);return t.toISOString()};
  const I=(n,h,first,last,app)=>({id:'in'+n,created_at:at(h),csr:'Demo CSR',outcome:'job',customer:{first,last,cityTxt:'Kyle'},units:[{app}],hcp_job_id:'h'+n});
  const J=(n,name,city,type,when,cust)=>({id:'j'+n,hcp_job_id:'h'+n,job_number:String(7800+n),customer_name:name,customer_hcp_id:cust||'c'+n,city,job_type:type,scheduled_start:when});
  const ins=[I(1,9.2,'Sample','Customer A','Refrigerator'),I(2,10.5,'Sample','Customer B','Dryer'),I(3,13.1,'Sample','Customer C','Dishwasher'),I(4,15.8,'Sample','Customer D','Washer')];
  const jobs=[J(1,'Sample Customer A','Kyle','Refrigerator',day(1)),J(2,'Sample Customer B','Buda','Dryer',day(1)),J(3,'Sample Customer C','San Marcos','Dishwasher',day(2)),J(4,'Sample Customer D','Wimberley','Washer',null)];
  O.rows=ins.map((i,k)=>({key:'i:'+i.id,intake:i,job:jobs[k]}));
  O.rep={id:'demo-o',status:'draft',work_date:S.date,day_note:''};
  O.ent={'i:in1':{id:'e1',kind:'new',details_needed:false,details:''},'i:in2':{id:'e2',kind:'reschedule',details_needed:true,details:'Customer will text the model number tonight.'}};
  O.recent={'i:in3':[{id:'old',job_number:'7655',scheduled_start:day(-12),job_type:'Dishwasher'}]};
  O.sum={reps:[{id:'r1',user_id:'u1',user_name:'Demo CSR',status:'sent',sent_at:at(17.4),day_note:'Phones were busy after lunch.'},{id:'r2',user_id:'u2',user_name:'Second CSR',status:'draft'}],
    ents:[{report_id:'r1',intake_id:'in1',kind:'new',details_needed:false},{report_id:'r1',intake_id:'in2',kind:'reschedule',details_needed:true,details:'Customer will text the model number tonight.'},
      {report_id:'r1',intake_id:'in3',kind:'callback',details_needed:false},{report_id:'r2',intake_id:'in4',kind:'new',details_needed:false}],
    booked:ins.map((i,k)=>({...i,booked_by:k<3?'u1':'u2'})),jobs:{},byHcp:Object.fromEntries(jobs.map(j=>[j.hcp_job_id,j])),intakes:Object.fromEntries(ins.map(i=>[i.id,i]))};
}
window.Office={loadMine,loadSum,vMine,vSum,click,change,demo,state:O};
})();
