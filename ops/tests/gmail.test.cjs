const g=require('./gmail.cjs'),crypto=require('crypto');let pass=0,fail=0;
const ok=(n,c)=>{c?pass++:(fail++,console.log('FAIL',n))};
const b=s=>Buffer.from(s).toString('base64url');
(async()=>{
// sender
const H=(o)=>Object.entries(o).map(([name,value])=>({name,value}));
ok('plain from',g.realSender(H({From:'Rentvine <no-reply@mail.rentvine.com>'}),'mycityappliance.com').address==='no-reply@mail.rentvine.com');
let r=g.realSender(H({From:"'3Z Management' via Service <service@mycityappliance.com>",'X-Original-From':'3Z Management <wo@3zmanagement.com>'}),'mycityappliance.com');
ok('group rewrite x-original-from',r.address==='wo@3zmanagement.com'&&r.name==='3Z Management');
r=g.realSender(H({From:"'Buildium' via Service <service@mycityappliance.com>",'Reply-To':'notify@managebuilding.com'}),'mycityappliance.com');
ok('group rewrite reply-to',r.address==='notify@managebuilding.com'&&r.name==='Buildium');
ok('reply-to ignored when From is outside',g.realSender(H({From:'a@equips.com','Reply-To':'spoof@rentvine.com'}),'mycityappliance.com').address==='a@equips.com');
ok('own staff stays own',g.realSender(H({From:'Office <office@mycityappliance.com>'}),'mycityappliance.com').address==='office@mycityappliance.com');
// unpack
const payload={mimeType:'multipart/mixed',headers:H({Subject:'WO 1'}),parts:[{mimeType:'multipart/alternative',parts:[{mimeType:'text/plain',body:{data:b('Dryer not heating at 100 Test St')}},{mimeType:'text/html',body:{data:b('<p>ignored</p>')}}]},
 {mimeType:'application/pdf',filename:'wo.pdf',body:{attachmentId:'A1',size:5000}},{mimeType:'image/png',filename:'logo.png',headers:H({'Content-Disposition':'inline; filename=logo.png'}),body:{attachmentId:'A2',size:10}},{mimeType:'application/zip',filename:'x.zip',body:{attachmentId:'A3',size:10}}]};
let u=g.unpack(payload,['application/pdf','image/png']);
ok('plain text preferred',u.text==='Dryer not heating at 100 Test St');ok('only readable, non-inline files',u.wanted.length===1&&u.wanted[0].name==='wo.pdf');
u=g.unpack({mimeType:'text/html',body:{data:b('<style>x{}</style><div>Line 1</div><p>Tom &amp; Co</p>')}},[]);ok('html to text',u.text==='Line 1\nTom & Co');
ok('b64 convert',g.toStdB64('ab-_')==='ab+/'&&g.toStdB64('YQ')==='YQ==');
// signing
const {privateKey,publicKey}=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
const pem=privateKey.export({type:'pkcs8',format:'pem'}).replace(/\n/g,'\\n');
const jwt=await g.signedRequest('sa@proj.iam.gserviceaccount.com',pem,'person@example.com',1700000000);
const [h,c,sg]=jwt.split('.');const claim=JSON.parse(Buffer.from(c,'base64url'));
ok('signature verifies',crypto.verify('RSA-SHA256',Buffer.from(h+'.'+c),publicKey,Buffer.from(sg,'base64url')));
ok('claim read-only scope, right mailbox',claim.scope==='https://www.googleapis.com/auth/gmail.readonly'&&claim.sub==='person@example.com'&&claim.exp-claim.iat===3600);
// list + read with a pretend Gmail
const box={m1:{internalDate:'1766000000000',payload:{headers:H({From:'a@mail.rentvine.com',Subject:'Second','Message-ID':'<2@x>'})}},m2:{internalDate:'1765990000000',payload:{headers:H({From:"'R' via Service <service@mycityappliance.com>",'X-Original-From':'b@mail.rentvine.com',Subject:'First','Message-ID':'<1@x>'})}}};
const calls=[];global.fetch=async(url,init)=>{calls.push(String(url));const u=new URL(url);let j;
 if(u.pathname.endsWith('/messages'))j=u.searchParams.get('pageToken')?{messages:[{id:'m2'}]}:{messages:[{id:'m1'}],nextPageToken:'p2'};
 else if(u.pathname.includes('/attachments/'))j={data:'ab-_'};
 else if(u.searchParams.get('format')==='full')j={internalDate:'1765990000000',payload};
 else j=box[u.pathname.split('/').pop()];
 return {ok:true,status:200,json:async()=>j}};
const L=await g.listSince('tok','hub@mycityappliance.com','2026-12-15T20:04:38Z','mycityappliance.com');
ok('two pages walked, oldest first',L.msgs.length===2&&L.msgs[0].subject==='First'&&L.msgs[0].from==='b@mail.rentvine.com'&&L.msgs[0].messageId==='<1@x>');
ok('query is after: epoch, skips sent',decodeURIComponent(calls[0]).includes('after:'+Math.floor(Date.parse('2026-12-15T20:04:38Z')/1000)+' -in:sent'));
const F=await g.readFull('tok','hub@mycityappliance.com','m2',['application/pdf','image/png']);
ok('full read: text + 1 pdf in standard base64',F.text.startsWith('Dryer')&&F.files.length===1&&F.files[0].data==='ab+/'&&F.subject==='WO 1');
ok('only GET requests to Gmail',calls.every(c=>c.startsWith('https://gmail.googleapis.com/gmail/v1/users/')));
console.log(fail?`FAILED ${fail}`:`${pass} of ${pass} checks pass`)})();
