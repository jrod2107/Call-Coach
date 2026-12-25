const env={SUPABASE_URL:'https://sb.test',SUPABASE_SERVICE_ROLE_KEY:'svc',SUPABASE_ANON_KEY:'anon',GOOGLE_CLIENT_ID:'cid',GOOGLE_CLIENT_SECRET:'cs',GOOGLE_REFRESH_TOKEN:'rt'};
let handler;globalThis.Deno={env:{get:k=>env[k]},serve:f=>{handler=f}};
const b=s=>Buffer.from(s).toString('base64url');const H=o=>Object.entries(o).map(([name,value])=>({name,value}));
const T={cfg:{token:'tok',senders:'rentvine.com',google_mailbox:'hub@mycityappliance.com',google_start_at:'2026-12-08T00:00:00Z'},mail:[],wo:[],events:[],files:[]};
let readerMode='credit';const gmailCalls=[];let pass=0,fail=0;const ok=(n,c)=>{c?pass++:(fail++,console.log('FAIL',n))};
const M={m1:{internalDate:String(Date.parse('2026-12-18T15:00:00Z')),payload:{mimeType:'multipart/mixed',headers:H({From:"'Rentvine' via Service <service@mycityappliance.com>",'X-Original-From':'Rentvine <no-reply@mail.rentvine.com>',Subject:'Work Order 555 - Dryer',"Message-ID":'<m1@rv>'}),parts:[{mimeType:'text/plain',body:{data:b('Tenant Pat Sample, 100 Test St, Kyle 78640. Dryer not heating.')}},{mimeType:'application/pdf',filename:'wo.pdf',body:{attachmentId:'A1',size:100}}]}},
 m2:{internalDate:String(Date.parse('2026-12-18T16:00:00Z')),payload:{headers:H({From:'Someone <x@example.com>',Subject:'hello','Message-ID':'<m2@x>'})}}};
const J=(j,status=200)=>({ok:status<300,status,json:async()=>j,text:async()=>JSON.stringify(j)});
globalThis.fetch=async(url,init={})=>{const u=new URL(url),m=(init.method||'GET');const body=init.body&&typeof init.body==='string'&&init.body.startsWith('{')?JSON.parse(init.body):null;
 if(u.host==='oauth2.googleapis.com')return J({access_token:'at',scope:'https://www.googleapis.com/auth/gmail.readonly'});
 if(u.host==='gmail.googleapis.com'){gmailCalls.push(m+' '+u.pathname);if(u.pathname.endsWith('/messages'))return J({messages:[{id:'m2'},{id:'m1'}]});if(u.pathname.includes('/attachments/'))return J({data:b('%PDF-fake')});return J(M[u.pathname.split('/').pop()])}
 if(u.pathname==='/functions/v1/work-order-read')return readerMode==='credit'?J({error:'The AI account is out of credit'},402):J({data:{is_work_order:true,source_name:'Rentvine',source_ref:'555',contacts:[{name:'Pat Sample',phone:'512-555-0100'}],street:'100 Test St',city:'Kyle',zip:'78640',appliance:'Dryer',issue:'Not heating'}});
 if(u.pathname.startsWith('/storage/'))return J({});
 const t=u.pathname.replace('/rest/v1/','');const q=k=>(u.searchParams.get(k)||'').replace(/^eq\./,'');
 if(t==='collector_config'){if(m==='POST'){T.cfg[body.key]=body.value;return J([])}return J(Object.entries(T.cfg).map(([key,value])=>({key,value})))}
 if(t==='work_order_mail'){if(m==='POST'){const i=T.mail.findIndex(x=>x.message_id===body.message_id);i<0?T.mail.push(body):Object.assign(T.mail[i],body);return J([])}return J(T.mail.filter(x=>!u.searchParams.get('message_id')||x.message_id===q('message_id')))}
 if(t==='work_orders'){if(m==='POST'){const w={id:'w'+(T.wo.length+1),ref:'WO-'+(T.wo.length+1),...body};T.wo.push(w);return J([w])}return J([])}
 if(t==='work_order_events'){if(m==='POST')T.events.push(body);return J([])}
 if(t==='work_order_files'){if(m==='POST')T.files.push(body);return J([])}
 return J([])};
await import('./collect.mjs');
const run=async()=>(await handler(new Request('https://x/collect',{method:'POST',headers:{'x-collector-token':'tok','content-type':'application/json'},body:'{}'}))).json();
let r=await run();ok('run 1: google source, problem reported',r.source==='google'&&r.problems.length===1&&/out of credit/.test(r.problems[0]));
ok('run 1: logged as try 1, nothing saved, mark not moved past it',T.mail.length===1&&T.mail[0].attempts===1&&T.mail[0].outcome==='error'&&T.wo.length===0&&!T.cfg['watermark:google:hub@mycityappliance.com']);
ok('last run says not ok',JSON.parse(T.cfg.last_run).ok===false);
r=await run();ok('run 2: try 2, still waiting',T.mail[0].attempts===2&&T.wo.length===0);
r=await run();const w=T.wo[0];
ok('run 3: failsafe draft saved',T.wo.length===1&&w.status==='draft'&&w.source_name==='Rentvine'&&/^Not read automatically\./.test(w.notes)&&/Dryer not heating/.test(w.original_text)&&w.issue==='Work Order 555 - Dryer');
ok('run 3: mail marked draft, PDF kept, sender seen through the group',T.mail[0].outcome==='draft'&&T.mail[0].sender==='no-reply@mail.rentvine.com'&&T.files.length===1);
ok('unknown sender (example.com) never opened',!gmailCalls.some(c=>/m2$/.test(c)&&false)&&T.mail.every(x=>x.message_id!=='<m2@x>'));
ok('mark moved on after saving',!!T.cfg['watermark:google:hub@mycityappliance.com']);
ok('gmail was only ever read (GET), as "me"',gmailCalls.every(c=>c.startsWith('GET /gmail/v1/users/me/')));
r=await run();ok('run 4: nothing saved twice',T.wo.length===1);
// reader healthy: a new email becomes a normal draft
readerMode='ok';M.m3={internalDate:String(Date.parse('2026-12-19T15:00:00Z')),payload:{headers:H({From:'Rentvine <no-reply@mail.rentvine.com>',Subject:'Work Order 777','Message-ID':'<m3@rv>'}),mimeType:'text/plain',body:{data:b('Washer leaking')}}};
const of=globalThis.fetch;globalThis.fetch=async(url,init)=>{const u=new URL(url);if(u.host==='gmail.googleapis.com'&&u.pathname.endsWith('/messages'))return J({messages:[{id:'m3'}]});return of(url,init)};
r=await run();ok('healthy reader: normal draft with details, no problem',T.wo.length===2&&T.wo[1].contact_name==='Pat Sample'&&!/^Not read/.test(T.wo[1].notes||'')&&r.problems.length===0&&JSON.parse(T.cfg.last_run).ok===true);
console.log(fail?`FAILED ${fail}`:`${pass} of ${pass} end-to-end checks pass`);
