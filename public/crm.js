import { auth, db, authReady } from './firebase.js';
import { onAuthStateChanged, signOut } from 'https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js';
import {
 collection, doc, getDoc, getDocs, addDoc, setDoc, updateDoc, deleteDoc,
 query, where, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/12.6.0/firebase-firestore.js';

const API_URL='https://noddsk-gst-payment-api.onrender.com';
const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const today=()=>new Date().toISOString().slice(0,10);
const money=v=>'₹'+Number(v||0).toLocaleString('en-IN',{maximumFractionDigits:2});
const modules={
 leads:{title:'Leads',collection:'leads',fields:[
 ['name','Lead name','text',true],['phone','Phone','tel'],['email','Email','email'],['source','Source','select',['Manual','Website','Facebook Ads','Instagram','Google Ads','Referral','Walk-in','WhatsApp','Other']],['category','Category','text'],['status','Status','select',['New','Interested','Follow-up','Converted','Not Interested','Not Attending','After Service']],['assignedTo','Assigned to','text'],['notes','Notes','textarea']]},
 customers:{title:'Customers',collection:'customers',fields:[
 ['name','Customer name','text',true],['phone','Phone','tel'],['email','Email','email'],['gstin','GSTIN','text'],['address','Address','textarea'],['type','Type','select',['Individual','Business']]]},
 tasks:{title:'Follow-ups / Tasks',collection:'tasks',fields:[
 ['title','Task title','text',true],['relatedTo','Related lead/customer','text'],['dueDate','Due date','date'],['priority','Priority','select',['Low','Medium','High']],['status','Status','select',['Open','In Progress','Completed','Cancelled']],['assignedTo','Assigned to','text'],['notes','Notes','textarea']]},
 campaigns:{title:'Campaigns',collection:'campaigns',fields:[
 ['name','Campaign name','text',true],['channel','Channel','select',['Meta Ads','Google Ads','WhatsApp','Email','Referral','Other']],['budget','Budget (₹)','number'],['startDate','Start date','date'],['endDate','End date','date'],['status','Status','select',['Draft','Active','Paused','Completed','Cancelled']],['leadsTarget','Lead target','number'],['notes','Notes','textarea']]},
 forms:{title:'Forms',collection:'forms',fields:[
 ['name','Form name','text',true],['purpose','Purpose','text'],['publicUrl','Public URL','url'],['status','Status','select',['Draft','Published','Archived']],['thankYouMessage','Thank-you message','textarea']]},
 categories:{title:'Lead Categories',collection:'categories',fields:[['name','Category name','text',true],['description','Description','textarea'],['status','Status','select',['Active','Inactive']]]},
 users:{title:'Users / Team Directory',collection:'team',fields:[
 ['displayName','Employee name','text',true],['email','Email','email'],['phone','Phone','tel'],['department','Department','text'],['role','Employee role','select',['Manager','Sales Executive','Telecaller','Accountant']],['status','Status','select',['Active','Inactive']]]},
 departments:{title:'Departments',collection:'departments',fields:[['name','Department name','text',true],['manager','Department manager','text'],['description','Description','textarea'],['status','Status','select',['Active','Inactive']]]},
 payments:{title:'Payments',collection:'payments',fields:[
 ['customer','Customer','text',true],['reference','Payment reference / invoice no.','text'],['amount','Amount (₹)','number',true],['paymentDate','Payment date','date'],['mode','Payment mode','select',['Cash','UPI','Bank Transfer','Card','Razorpay','Other']],['status','Status','select',['Paid','Pending','Refunded']],['notes','Notes','textarea']]},
 compensation:{title:'Compensation',collection:'compensation',fields:[
 ['employee','Employee','text',true],['baseSalary','Base salary (₹)','number'],['incentive','Incentive (₹)','number'],['period','Period (e.g. Dec 2026)','text'],['status','Status','select',['Draft','Review','Approved','Paid']],['notes','Notes','textarea']]},
 attendance:{title:'Attendance',collection:'attendance',fields:[
 ['employee','Employee','text',true],['date','Date','date',true],['attendanceStatus','Attendance status','select',['Present','Absent','Half Day','Leave']],['checkIn','Check-in time','time'],['checkOut','Check-out time','time'],['notes','Notes','textarea']]}
};

let currentUser=null,shopId=null,records={},activeView='overview',editing=null,activeModule=null;
let currentRole='member',staff=[],staffLoaded=false;
const ROLE_LABELS={owner:'Owner',admin:'Admin',manager:'Manager',sales_executive:'Sales Executive',telecaller:'Telecaller',accountant:'Accountant',member:'Member'};
const roleKey=v=>String(v||'member').toLowerCase().replace(/[\s-]+/g,'_');
const canManageStaff=()=>['owner','admin'].includes(currentRole);
const canAssignLeads=()=>['owner','admin','manager'].includes(currentRole);
const canSeeAllLeads=()=>['owner','admin','manager'].includes(currentRole);
async function crmApi(path, options={}){
 const token=await currentUser.getIdToken();
 const response=await fetch(`${API_URL}${path}`,{...options,headers:{'Content-Type':'application/json','Authorization':`Bearer ${token}`,...(options.headers||{})}});
 const data=await response.json().catch(()=>({}));
 if(!response.ok)throw new Error(data.error||`CRM API error ${response.status}`);
 return data;
}
function roleLabel(role){return ROLE_LABELS[roleKey(role)]||String(role||'Member');}
function roleFromMember(data){return roleKey(data?.role||data?.workspaceRole||'member');}
async function loadStaff(){
 if(!['owner','admin','manager'].includes(currentRole)){staff=[];staffLoaded=true;return;}
 const result=await crmApi('/api/crm/staff');
 staff=(result.staff||[]).map(x=>({...x,role:roleKey(x.role)}));staffLoaded=true;
}
function activeSalesStaff(){return staff.filter(x=>x.status==='active'&&['sales_executive','telecaller'].includes(roleKey(x.role)));}
function employeeSelectHtml(value=''){
 const options=activeSalesStaff().map(x=>`<option value="${esc(x.uid)}" ${value===x.uid?'selected':''}>${esc(x.displayName||x.email||x.uid)}</option>`).join('');
 return `<label>Assign to<select class="field" name="assignedTo"><option value="">Unassigned</option>${options}</select></label>`;
}
function taskAssigneeHtml(value=''){
 if(!canAssignLeads()){const uid=value||currentUser.uid;const person=staff.find(x=>x.uid===uid);return `<label>Assigned to<input class="field" value="${esc(person?.displayName|| (uid===currentUser.uid?"You":uid))}" disabled><input type="hidden" name="assignedTo" value="${esc(uid)}"></label>`;}
 const active=staff.filter(x=>String(x.status||'').toLowerCase()==='active');
 const options=active.map(x=>`<option value="${esc(x.uid)}" ${value===x.uid?'selected':''}>${esc(x.displayName||x.email||x.uid)} · ${esc(roleLabel(x.role))}</option>`).join('');
 return `<label>Assigned to<select class="field" name="assignedTo"><option value="">Unassigned</option>${options}</select></label>`;
}

async function metaApi(path, options={}){
 const token=await currentUser.getIdToken();
 const response=await fetch(`${API_URL}${path}`,{...options,headers:{'Content-Type':'application/json','Authorization':`Bearer ${token}`,...(options.headers||{})}});
 const data=await response.json().catch(()=>({}));
 if(!response.ok)throw new Error(data.error||`Meta API error ${response.status}`);
 return data;
}
function metaNotice(message,type=''){
 const el=$('#metaNotice');if(!el)return;el.textContent=message;el.className='notice'+(type?' '+type:'');el.classList.toggle('hidden',!message);
}
async function loadMetaStatus(){
 const status=await metaApi('/api/meta/status');
 $('#metaStatusText').textContent=status.connected?'Meta account connected':'Meta account not connected';
 const pages=$('#metaPages');
 pages.innerHTML=status.pages.length?status.pages.map(p=>`<label class="panel" style="display:flex;gap:10px;align-items:center"><input type="checkbox" class="metaPageCheck" value="${esc(p.id)}" ${p.selected?'checked':''}><span><strong>${esc(p.name)}</strong><br><small class="muted">Page ID: ${esc(p.id)}${p.instagram?` · Instagram: @${esc(p.instagram.username||p.instagram.id)}`:''}</small></span></label>`).join(''):'<p class="muted">No connected Pages found. Click Connect Meta.</p>';
 const picker=$('#metaFormPicker');
 if(status.pages.length){
  const selected=status.pages.filter(p=>p.selected);
  picker.innerHTML=selected.length?selected.map(p=>`<label class="full"><strong>${esc(p.name)} — Lead Forms</strong><select class="field metaFormSelect" data-page="${esc(p.id)}" multiple size="5" style="width:100%;margin-top:6px"><option>Loading forms…</option></select></label>`).join(''):'<p class="muted">Select at least one Page above, then refresh to load its forms.</p>';
  for(const page of selected){try{const result=await metaApi(`/api/meta/forms?pageId=${encodeURIComponent(page.id)}`);const select=picker.querySelector(`[data-page="${CSS.escape(page.id)}"]`);if(select)select.innerHTML=result.forms.map(f=>`<option value="${esc(f.id)}" ${status.selectedForms.includes(f.id)?'selected':''}>${esc(f.name)} (${esc(f.status||'')})</option>`).join('')||'<option disabled>No lead forms found</option>';}catch(e){metaNotice(`Could not load forms for ${page.name}: ${e.message}`,'error');}}
 }else picker.innerHTML='<p class="muted">Connect Meta to load your Pages and forms.</p>';
 $('#saveMetaSelectionBtn').disabled=!status.pages.length;
}
async function connectMeta(){try{const result=await metaApi('/api/meta/connect');location.href=result.authUrl;}catch(e){metaNotice(e.message,'error');}}
async function saveMetaSelection(){try{const pageIds=$$('.metaPageCheck:checked').map(x=>x.value);const formIds=$$('.metaFormSelect').flatMap(x=>[...x.selectedOptions].map(o=>o.value));if(!pageIds.length)throw new Error('Select at least one Facebook Page');if(!formIds.length)throw new Error('Select at least one Lead Form');const result=await metaApi('/api/meta/select',{method:'POST',body:JSON.stringify({pageIds,formIds})});metaNotice(result.message,'success');await loadMetaStatus();}catch(e){metaNotice(e.message,'error');}}


function notice(message,type=''){
 const el=$('#notice');el.textContent=message;el.className='notice'+(type?' '+type:'');el.classList.toggle('hidden',!message);
}
function shopCollection(name){if(!shopId)throw new Error('Workspace is not ready');return collection(db,'shops',shopId,name);}
function sortNewest(items){return items.sort((a,b)=>{const da=a.createdAt?.toDate?.()||new Date(a.createdAt||0),dbb=b.createdAt?.toDate?.()||new Date(b.createdAt||0);return dbb-da;});}
function renderDate(v){if(!v)return '—';if(v?.toDate)return v.toDate().toLocaleDateString('en-IN');return esc(v);}
function fieldDisplay(item,f){const v=item[f[0]];if(v===undefined||v===null||v==='')return '—';if(['budget','amount','baseSalary','incentive'].includes(f[0]))return money(v);if(['date','dueDate','paymentDate','startDate','endDate'].includes(f[0]))return renderDate(v);return esc(v);}
function buildModule(key){
 const cfg=modules[key];let section=$('#view-'+key);
 if(!section){section=document.createElement('section');section.id='view-'+key;section.className='view';$('#moduleViews').append(section);}
 section.innerHTML=`<div class="head"><div><h1>${esc(cfg.title)}</h1><p class="muted">Manage ${esc(cfg.title.toLowerCase())} for this business workspace.</p></div><button class="btn primary" data-add="${key}">＋ Add record</button></div>
 <div class="toolbar"><input class="field search" id="search-${key}" placeholder="Search ${esc(cfg.title.toLowerCase())}…"><button class="btn" id="refresh-${key}">Refresh</button>${key==='customers'||key==='leads'?`<button class="btn" id="export-${key}">Export CSV</button>`:''}${key==='leads'&&canAssignLeads()?`<select class="field" id="bulkAssignTo"><option value="">Choose employee…</option></select><button class="btn" id="bulkAssignBtn">Assign selected</button><button class="btn" id="autoAssignBtn">Round-robin unassigned</button>`:''}</div>
 <div class="tablewrap"><table><thead><tr>${key==='leads'&&canAssignLeads()?'<th>Select</th>':''}${cfg.fields.map(f=>`<th>${esc(f[1])}</th>`).join('')}<th>Actions</th></tr></thead><tbody id="rows-${key}"><tr><td class="empty" colspan="${cfg.fields.length+(key==='leads'&&canAssignLeads()?2:1)}">Loading…</td></tr></tbody></table></div>`;
 section.querySelector('[data-add]').addEventListener('click',()=>openForm(key));
 $('#refresh-'+key).addEventListener('click',()=>loadModule(key));
 $('#search-'+key).addEventListener('input',()=>paintModule(key));
 $('#export-'+key)?.addEventListener('click',()=>exportCsv(key));
 if(key==='leads'&&canAssignLeads()){
  const picker=$('#bulkAssignTo');
  if(picker)picker.innerHTML='<option value="">Choose employee…</option>'+activeSalesStaff().map(x=>`<option value="${esc(x.uid)}">${esc(x.displayName||x.email)}</option>`).join('');
  $('#bulkAssignBtn')?.addEventListener('click',()=>bulkAssign(false));
  $('#autoAssignBtn')?.addEventListener('click',()=>bulkAssign(true));
 }
}
function paintModule(key){
 const cfg=modules[key],body=$('#rows-'+key);if(!body)return;
 const q=($('#search-'+key)?.value||'').trim().toLowerCase();
 const list=(records[key]||[]).filter(x=>!q||JSON.stringify(x).toLowerCase().includes(q));
 if(!list.length){body.innerHTML=`<tr><td class="empty" colspan="${cfg.fields.length+(key==='leads'&&canAssignLeads()?2:1)}">No records found. Use “Add record” to create one.</td></tr>`;return;}
 body.innerHTML=list.map(item=>`<tr>${key==='leads'&&canAssignLeads()?`<td><input type="checkbox" class="leadSelect" value="${esc(item.id)}" aria-label="Select ${esc(item.name||'lead')}"></td>`:''}${cfg.fields.map(f=>`<td>${f[0]==='assignedTo'&&(key==='leads'||key==='tasks')?esc(item.assignedToName||staff.find(s=>s.uid===item.assignedTo)?.displayName||item.assignedTo||'—'):fieldDisplay(item,f)}</td>`).join('')}<td class="actions"><button class="btn" data-edit="${esc(item.id)}" data-module="${key}">Edit</button>${key==='users'&&canManageStaff()&&item.status==='Active'?`<button class="btn danger" data-deactivate="${esc(item.id)}">Deactivate</button>`:key==='users'?'':`<button class="btn danger" data-delete="${esc(item.id)}" data-module="${key}">Delete</button>`}</td></tr>`).join('');
}
async function loadModule(key){
 if(key==='users'){
  if(!['owner','admin','manager'].includes(currentRole)){records.users=[];paintModule(key);return;}
  await loadStaff();
  records.users=staff.map(x=>({id:x.uid,...x,status:String(x.status||'active').toLowerCase()==='active'?'Active':'Inactive',role:roleLabel(x.role)}));
 }else{
  const base=shopCollection(modules[key].collection);
  let rows=[];
  // Firestore rules evaluate each query itself. Restricted roles must query
  // only documents they are allowed to read; never fetch the whole collection
  // and filter it in the browser.
  if(key==='tasks'&&!canSeeAllLeads()){
   const [assignedSnap,createdSnap]=await Promise.all([
    getDocs(query(base,where('assignedTo','==',currentUser.uid))),
    getDocs(query(base,where('createdBy','==',currentUser.uid)))
   ]);
   // Merge both permitted result sets by document ID to avoid duplicates.
   const unique=new Map();
   for(const d of assignedSnap.docs)unique.set(d.id,{id:d.id,...d.data()});
   for(const d of createdSnap.docs)unique.set(d.id,{id:d.id,...d.data()});
   rows=[...unique.values()];
  }else{
   let snap;
   if(key==='leads'&&!canSeeAllLeads()){
    snap=await getDocs(query(base,where('assignedTo','==',currentUser.uid)));
   }else if(key==='customers'&&!canSeeAllLeads()){
    snap=await getDocs(query(base,where('createdBy','==',currentUser.uid)));
   }else{
    snap=await getDocs(base);
   }
   rows=snap.docs.map(d=>({id:d.id,...d.data()}));
  }
  records[key]=sortNewest(rows);
 }
 paintModule(key);
}
function inputHtml(f,value){
 const [name,label,type]=f;
 // Field definitions use index 3 for either `true` (required) OR an array of select options.
 const required=f[3]===true;
 const opts=Array.isArray(f[3])?f[3]:[];
 const val=value??'';
 if(name==='assignedTo'&&activeModule==='leads'){
  if(canAssignLeads())return employeeSelectHtml(val);
  return '';
 }
 if(name==='assignedTo'&&activeModule==='tasks')return taskAssigneeHtml(val);
 if(type==='textarea')return `<label class="${type==='textarea'?'full':''}">${esc(label)}<textarea class="field" name="${esc(name)}" rows="3" ${required?'required':''}>${esc(val)}</textarea></label>`;
 if(type==='select')return `<label>${esc(label)}<select class="field" name="${esc(name)}" ${required?'required':''}>${opts.map(o=>`<option value="${esc(o)}" ${String(val)===String(o)?'selected':''}>${esc(o)}</option>`).join('')}</select></label>`;
 return `<label>${esc(label)}<input class="field" name="${esc(name)}" type="${type}" value="${esc(val)}" ${required?'required':''} ${type==='number'?'min="0" step="0.01"':''}></label>`;
}
function openForm(key,item=null){
 if(key==='users'&&!canManageStaff()){notice('Only Owner/Admin can create or change employee accounts.','error');return;}
 activeModule=key;editing=item?{key,id:item.id}:null;const cfg=modules[key];
 $('#modalTitle').textContent=(item?'Edit ':'Add ')+cfg.title;
 $('#formFields').innerHTML=cfg.fields.map(f=>inputHtml(f,item?.[f[0]]??(f[0]==='status'?(f[3]?.[0]||''):(f[0]==='date'?today():'')))).join('');
 if(key==='users'){
  $('#formFields').insertAdjacentHTML('beforeend',`
   <label class="full">${item?'New password (leave blank to keep current password)':'Initial password'}
    <input class="field" name="employeePassword" type="password" minlength="8" maxlength="128" autocomplete="new-password" ${item?'':'required'} placeholder="${item?'Optional password reset':'At least 8 characters'}">
   </label>`);
 }
 $('#modal').classList.add('open');
}
function closeForm(){$('#modal').classList.remove('open');$('#recordForm').reset();editing=null;activeModule=null;}
$('#closeModal').addEventListener('click',closeForm);$('#cancelModal').addEventListener('click',closeForm);
$('#recordForm').addEventListener('submit',async e=>{
 e.preventDefault();if(!activeModule)return;const key=activeModule,cfg=modules[key],data={};
 for(const f of cfg.fields){const el=e.target.elements.namedItem(f[0]);if(!el)continue;let v=el.value.trim();if(f[2]==='number')v=v===''?0:Number(v);data[f[0]]=v;}
 if(!data.name&&cfg.fields.some(f=>f[0]==='name')){notice('Name is required.','error');return;}
 const btn=$('#saveRecord');btn.disabled=true;
 try{
  if(key==='users'){
   const password=e.target.elements.namedItem('employeePassword')?.value||'';
   if(!editing&&!password)throw new Error('Initial password is required.');
   if(password&&(password.length<8||password.length>128))throw new Error('Password must be between 8 and 128 characters.');
   if(editing){
    const payload={uid:editing.id,displayName:data.displayName,phone:data.phone,department:data.department,role:roleKey(data.role)};
    if(password)payload.password=password;
    await crmApi('/api/crm/staff/update',{method:'POST',body:JSON.stringify(payload)});
   }else{
    await crmApi('/api/crm/staff/create',{method:'POST',body:JSON.stringify({displayName:data.displayName,email:data.email,phone:data.phone,department:data.department,role:roleKey(data.role),password})});
   }
  }else if(editing){
   if((key==='leads'||key==='tasks')&&data.assignedTo){const person=staff.find(x=>x.uid===data.assignedTo);data.assignedToName=person?.displayName||person?.email||'';}
   data.updatedAt=serverTimestamp();await updateDoc(doc(db,'shops',shopId,cfg.collection,editing.id),data);
  }else{
   data.createdBy=currentUser.uid;data.createdAt=serverTimestamp();data.updatedAt=serverTimestamp();
   if((key==='leads'||key==='tasks')&&data.assignedTo){const person=staff.find(x=>x.uid===data.assignedTo);data.assignedToName=person?.displayName||person?.email||'';}
   await addDoc(shopCollection(cfg.collection),data);
  }
  closeForm();await loadModule(key);await refreshDashboard();notice('Record saved successfully.','success');
 }catch(err){console.error(err);notice('Save failed: '+err.message,'error');}
 finally{btn.disabled=false;}
});
$('#moduleViews').addEventListener('click',async e=>{
 const edit=e.target.closest('[data-edit]'),del=e.target.closest('[data-delete]'),deactivate=e.target.closest('[data-deactivate]');
 if(deactivate){await deactivateEmployee(deactivate.dataset.deactivate);return;}
 if(edit){const key=edit.dataset.module;const item=(records[key]||[]).find(x=>x.id===edit.dataset.edit);if(item)openForm(key,item);}
 if(del){const key=del.dataset.module;if(key==='users'){notice('Employee accounts must be deactivated, not deleted.','error');return;}if(!confirm('Delete this record permanently?'))return;try{await deleteDoc(doc(db,'shops',shopId,modules[key].collection,del.dataset.delete));await loadModule(key);await refreshDashboard();notice('Record deleted.','success');}catch(err){notice('Delete failed: '+err.message,'error');}}
});
async function bulkAssign(roundRobin){
 try{
  const ids=$$('.leadSelect:checked').map(x=>x.value);
  if(!ids.length)throw new Error('Select at least one lead first.');
  const payload=roundRobin?{leadIds:ids,method:'round_robin'}:{leadIds:ids,assignedTo:$('#bulkAssignTo')?.value};
  if(!roundRobin&&!payload.assignedTo)throw new Error('Choose an employee to assign the selected leads.');
  const result=await crmApi('/api/crm/leads/assign',{method:'POST',body:JSON.stringify(payload)});
  notice(`${result.assignedCount||0} lead(s) assigned successfully.`,'success');
  await loadModule('leads');await refreshDashboard();
 }catch(e){notice('Lead assignment failed: '+e.message,'error');}
}
async function deactivateEmployee(uid){
 if(!canManageStaff())return;
 if(!confirm('Deactivate this employee login and redistribute their pending leads?'))return;
 try{const result=await crmApi('/api/crm/staff/deactivate',{method:'POST',body:JSON.stringify({uid})});notice(result.message||`Employee deactivated. ${result.reassigned||0} lead(s) reassigned.`,'success');await loadModule('users');await loadModule('leads');}
 catch(e){notice('Employee deactivation failed: '+e.message,'error');}
}

function chartRows(container,rows){
 const max=Math.max(1,...rows.map(x=>x.count));
 container.innerHTML=rows.length?rows.map(x=>`<div class="barrow"><span>${esc(x.label)}</span><div class="track"><div class="fill" style="width:${Math.max(0,x.count/max*100)}%"></div></div><b>${x.count}</b></div>`).join(''):'<p class="muted">No data available yet.</p>';
}
async function refreshDashboard(){
 const leads=records.leads||[],customers=records.customers||[],tasks=records.tasks||[],payments=records.payments||[];
 $('#statLeads').textContent=leads.length;$('#statCustomers').textContent=customers.length;
 $('#statRevenue').textContent=money(payments.filter(x=>x.status==='Paid').reduce((n,x)=>n+Number(x.amount||0),0));
 $('#statOverdue').textContent=tasks.filter(x=>!['Completed','Cancelled'].includes(x.status)&&x.dueDate&&x.dueDate<today()).length;
 const statuses=['New','Interested','Follow-up','Converted','Not Interested','Not Attending','After Service'];
 chartRows($('#statusChart'),statuses.map(label=>({label,count:leads.filter(x=>x.status===label).length})).filter(x=>x.count));
 const sources={};leads.forEach(x=>{const k=x.source||'Unspecified';sources[k]=(sources[k]||0)+1;});
 chartRows($('#sourceChart'),Object.entries(sources).map(([label,count])=>({label,count})).sort((a,b)=>b.count-a.count).slice(0,8));
 const recent=leads.slice(0,6);
 $('#recentLeads').innerHTML=recent.length?`<div class="tablewrap"><table><thead><tr><th>Name</th><th>Phone</th><th>Source</th><th>Status</th></tr></thead><tbody>${recent.map(x=>`<tr><td>${esc(x.name)}</td><td>${esc(x.phone||'—')}</td><td>${esc(x.source||'—')}</td><td>${esc(x.status||'New')}</td></tr>`).join('')}</tbody></table></div>`:'<p class="muted">No leads created yet.</p>';
}
function renderReports(){
 const leads=records.leads||[],tasks=records.tasks||[],payments=records.payments||[],campaigns=records.campaigns||[];
 const paid=payments.filter(x=>x.status==='Paid').reduce((s,x)=>s+Number(x.amount||0),0),converted=leads.filter(x=>x.status==='Converted').length;
 $('#reportContent').innerHTML=`<div class="stats"><div class="card stat"><span class="muted">Lead conversion</span><strong>${leads.length?(converted/leads.length*100).toFixed(1):'0.0'}%</strong><small>${converted} converted / ${leads.length} leads</small></div><div class="card stat"><span class="muted">Open tasks</span><strong>${tasks.filter(x=>!['Completed','Cancelled'].includes(x.status)).length}</strong></div><div class="card stat"><span class="muted">Paid CRM payments</span><strong>${money(paid)}</strong></div><div class="card stat"><span class="muted">Active campaigns</span><strong>${campaigns.filter(x=>x.status==='Active').length}</strong></div></div>
 <div class="panel"><h2>Lead source summary</h2><div id="reportSources" class="bars"></div></div>`;
 const src={};leads.forEach(x=>{const k=x.source||'Unspecified';src[k]=(src[k]||0)+1;});chartRows($('#reportSources'),Object.entries(src).map(([label,count])=>({label,count})));
}
function renderManagement(){
 const teams=records.users||[],deps=records.departments||[];
 $('#managementContent').innerHTML=`<div class="stats"><div class="card stat"><span class="muted">Team directory</span><strong>${teams.length}</strong></div><div class="card stat"><span class="muted">Active team members</span><strong>${teams.filter(x=>x.status==='Active').length}</strong></div><div class="card stat"><span class="muted">Departments</span><strong>${deps.length}</strong></div><div class="card stat"><span class="muted">Workspace</span><strong style="font-size:16px">${esc(shopId)}</strong></div></div><p class="muted">Users here are CRM team-directory records. Inviting Firebase Authentication accounts and changing actual membership roles must be performed through a trusted admin workflow; this screen does not grant login access.</p>`;
}
async function renderSettings(){
 const ref=doc(db,'shops',shopId,'settings','crm');const snap=await getDoc(ref);const d=snap.exists()?snap.data():{};
 $('#settingsContent').innerHTML=`<div class="panel"><form id="settingsForm" class="formgrid"><label>Workspace name<input class="field" name="workspaceName" value="${esc(d.workspaceName||'')}"></label><label>Currency<select class="field" name="currency"><option ${d.currency==='INR'||!d.currency?'selected':''}>INR</option></select></label><label>Date format<select class="field" name="dateFormat"><option ${!d.dateFormat||d.dateFormat==='DD MMM YYYY'?'selected':''}>DD MMM YYYY</option><option ${d.dateFormat==='DD/MM/YYYY'?'selected':''}>DD/MM/YYYY</option></select></label><label>Default lead owner<input class="field" name="defaultLeadOwner" value="${esc(d.defaultLeadOwner||'')}"></label><div class="full"><button class="btn primary">Save preferences</button></div></form></div>`;
 $('#settingsForm').addEventListener('submit',async e=>{e.preventDefault();const f=new FormData(e.target);try{await setDoc(ref,{workspaceName:f.get('workspaceName'),currency:f.get('currency'),dateFormat:f.get('dateFormat'),defaultLeadOwner:f.get('defaultLeadOwner'),updatedBy:currentUser.uid,updatedAt:serverTimestamp()},{merge:true});notice('Settings saved.','success');}catch(err){notice('Settings save failed: '+err.message,'error');}});
}
function exportCsv(key){
 const cfg=modules[key],list=records[key]||[],cols=cfg.fields.map(f=>f[0]);
 const csv=[cols.join(','),...list.map(x=>cols.map(k=>'"'+String(x[k]??'').replace(/"/g,'""')+'"').join(','))].join('\r\n');
 const a=document.createElement('a'),url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));a.href=url;a.download=`qkbill-${key}.csv`;a.click();URL.revokeObjectURL(url);
}
$('#exportReport').addEventListener('click',()=>exportCsv('leads'));
function switchView(key){
 activeView=key;$$('.view').forEach(v=>v.classList.toggle('active',v.id==='view-'+key));$$('.nav').forEach(b=>b.classList.toggle('active',b.dataset.view===key));
 if(modules[key]&&!$('#view-'+key))buildModule(key);
 if(modules[key])paintModule(key);
 if(key==='reports')renderReports();if(key==='management')renderManagement();if(key==='settings')renderSettings().catch(e=>notice(e.message,'error'));if(key==='meta')loadMetaStatus().catch(e=>metaNotice(e.message,'error'));
}
$$('[data-view]').forEach(b=>b.addEventListener('click',()=>switchView(b.dataset.view)));
$$('[data-add]').forEach(b=>b.addEventListener('click',()=>openForm(b.dataset.add)));
$('#refreshBtn').addEventListener('click',()=>loadAll().catch(e=>notice(e.message,'error')));
$('#connectMetaBtn')?.addEventListener('click',connectMeta);$('#refreshMetaBtn')?.addEventListener('click',()=>loadMetaStatus().catch(e=>metaNotice(e.message,'error')));$('#saveMetaSelectionBtn')?.addEventListener('click',saveMetaSelection);
$('#globalSearch').addEventListener('keydown',e=>{if(e.key==='Enter'){const q=e.target.value.toLowerCase();const key=['leads','customers'].find(k=>(records[k]||[]).some(x=>JSON.stringify(x).toLowerCase().includes(q)))||'leads';switchView(key);$('#search-'+key).value=e.target.value;paintModule(key);}});
$('#logoutBtn').addEventListener('click',async()=>{const b=$('#logoutBtn');b.disabled=true;try{await signOut(auth);location.replace('login.html');}catch(e){notice('Logout failed: '+e.message,'error');b.disabled=false;}});
async function loadAll(){
 const restricted={accountant:['leads','tasks','campaigns','forms','categories','users','departments','compensation','attendance'],sales_executive:['payments','compensation','attendance','campaigns','forms','categories','users','departments'],telecaller:['payments','compensation','attendance','campaigns','forms','categories','users','departments'],manager:['payments','compensation']};
 const hidden=new Set(restricted[currentRole]||[]);
 for(const key of Object.keys(modules)){
  if(hidden.has(key))continue;
  if(!$('#view-'+key))buildModule(key);
  await loadModule(key);
 }
 await refreshDashboard();renderReports();renderManagement();
}
async function ensureProfile(u){
 const ref=doc(db,'users',u.uid),snap=await getDoc(ref);
 if(!snap.exists())await setDoc(ref,{name:u.displayName||u.email?.split('@')[0]||'User',email:u.email||'',role:'user',createdAt:serverTimestamp()});
}
async function setupWorkspace(u){
 const profile=await getDoc(doc(db,'users',u.uid));shopId=profile.exists()?profile.data().shopId:null;
 if(shopId){
  const memberSnap=await getDoc(doc(db,'shops',shopId,'members',u.uid));
  if(memberSnap.exists()&&memberSnap.data().status==='active')currentRole=roleFromMember(memberSnap.data());
  else if(profile.exists()&&profile.data().role==='admin')currentRole='admin';
  else throw new Error('Your account is not an active member of this workspace. Contact the workspace owner.');
 }
 if(!shopId){
  const main=$('.content');main.innerHTML=`<div class="panel" style="max-width:560px;margin:50px auto"><h1>Create your business workspace</h1><p class="muted">CRM data will be isolated for your business.</p><form id="shopForm"><label>Business name<input class="field" id="shopName" required minlength="2" maxlength="80"></label><p><button class="btn primary">Create workspace</button></p></form><div id="workspaceError" class="notice hidden"></div></div>`;
  $('#shopForm').addEventListener('submit',async e=>{e.preventDefault();const b=e.target.querySelector('button');b.disabled=true;try{const token=await u.getIdToken(true);const r=await fetch(`${API_URL}/api/shops/create`,{method:'POST',headers:{'Content-Type':'application/json','Authorization':`Bearer ${token}`},body:JSON.stringify({shopName:$('#shopName').value.trim()})});const data=await r.json();if(!r.ok&&!(r.status===409&&data.shopId))throw new Error(data.error||`Workspace API returned ${r.status}`);location.reload();}catch(err){$('#workspaceError').textContent=err.message;$('#workspaceError').classList.remove('hidden');b.disabled=false;}});
  return false;
 }
 return true;
}
async function boot(){
 await authReady;
 onAuthStateChanged(auth,async u=>{
  if(!u){location.replace('login.html');return;}currentUser=u;$('#userEmail').textContent=u.email||'Signed in';$('#welcomeName').textContent=u.displayName||u.email?.split('@')[0]||'there';
  try{await ensureProfile(u);const ready=await setupWorkspace(u);if(!ready)return;$('#welcomeName').textContent=(u.displayName||u.email?.split('@')[0]||'there')+` · ${roleLabel(currentRole)}`;
   const restricted={accountant:['leads','tasks','campaigns','forms','categories','users','departments','compensation','attendance'],sales_executive:['payments','compensation','attendance','campaigns','forms','categories','users','departments'],telecaller:['payments','compensation','attendance','campaigns','forms','categories','users','departments'],manager:['payments','compensation']};
   (restricted[currentRole]||[]).forEach(k=>{const nav=$(`[data-view="${k}"]`);if(nav)nav.style.display='none';});
   if(!canManageStaff()){const addUsers=$('[data-add="users"]');if(addUsers)addUsers.style.display='none';}
   if(canAssignLeads())await loadStaff();
   await loadAll();notice('Connected to Firestore workspace.','success');const params=new URLSearchParams(location.search);if(params.get('meta')==='connected'){switchView('meta');metaNotice('Meta connected. Select your Pages and lead forms to enable automatic sync.','success');history.replaceState({},'',location.pathname);}else if(params.get('meta')){switchView('meta');metaNotice('Meta connection did not complete. Check Meta app settings and try again.','error');history.replaceState({},'',location.pathname);}}
  catch(err){console.error(err);notice('CRM initialization failed: '+err.message,'error');}
 });
}
boot();