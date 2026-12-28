// The personal-memory panel is loaded on demand from the settings route so
// none of this code or its domain module is part of the first-visit bundle.
import {MEMORY_KINDS,MEMORY_LABELS,addMemory,clearMemory,exportMemory,listMemory,removeMemory,updateMemory} from './domain/memory.mjs';
import {formatDateTime,formatNumber} from './i18n.mjs';

const $=id=>document.getElementById(id);
const node=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e};
const state=()=>window.aerionState?.()||{flights:[],missions:[],wishes:[]};
const memorySourceLabels={user:'用户',import:'导入',evidence:'证据',agent:'代理'};
const memorySourceText=source=>{const kind=memorySourceLabels[source?.kind]||source?.kind||'未标注';return kind+(source?.ref?'（'+source.ref+'）':'')};
let memoryEditing=null,memoryWired=false;

function download(name,data){
 const a=document.createElement('a');
 a.href=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
 a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
}
function field(text,control){const label=node('label');label.append(document.createTextNode(text),control);return label}
function buildPanel(){
 const panel=node('section');panel.className='sheet-block';panel.id='memory-panel';
 const head=node('div',undefined,'section-head'),title=node('div');
 title.append(node('p','Personal memory','kicker'),node('h2','个人航空记忆'));
 const count=node('span','0 项','badge');count.id='memory-count';head.append(title,count);panel.append(head);
 panel.append(node('p','只保存你明确留下的长期偏好和已采纳的研究结论；一次性的行程请求不会写成偏好。每项都带来源与更新时间，可编辑、导出或删除；这里的内容不参与收藏、统计、护照或分享卡。','muted'));
 const form=node('form');form.id='memory-form';form.className='inline-form';
 const select=node('select');select.id='memory-kind';select.name='kind';form.append(field('类型',select));
 const value=node('input');value.id='memory-value';value.name='value';value.maxLength=500;value.required=true;value.placeholder='例如 PVG、靠窗、5000';form.append(field('内容',value));
 const number=node('input');number.id='memory-number';number.name='number';number.type='number';number.min='0';number.max='1000000';number.step='1';number.placeholder='预算、定位范围或衔接分钟数';form.append(field('数值（可选）',number));
 const checkLabel=node('label',undefined,'memory-check'),adopted=node('input');adopted.type='checkbox';adopted.id='memory-adopted';adopted.name='adopted';checkLabel.append(adopted,document.createTextNode(' 研究结果已采纳'));form.append(checkLabel);
 const submit=node('button','保存记忆');submit.type='submit';submit.id='memory-submit';form.append(submit);
 const cancel=node('button','取消编辑','secondary');cancel.type='button';cancel.id='memory-cancel';cancel.hidden=true;form.append(cancel);
 panel.append(form);
 const status=node('p',undefined,'muted');status.id='memory-status';status.setAttribute('role','status');status.setAttribute('aria-live','polite');panel.append(status);
 const tools=node('div',undefined,'tools'),exportBtn=node('button','导出记忆 JSON','secondary'),clearBtn=node('button','删除全部记忆','secondary');
 exportBtn.type='button';exportBtn.id='memory-export';clearBtn.type='button';clearBtn.id='memory-clear';tools.append(exportBtn,clearBtn);panel.append(tools);
 const list=node('div',undefined,'memory-list');list.id='memory-list';list.setAttribute('aria-label','个人记忆');panel.append(list);
 return panel;
}
function resetMemoryForm(){memoryEditing=null;const form=$('memory-form');form?.reset();const submit=$('memory-submit'),cancel=$('memory-cancel');if(submit)submit.textContent='保存记忆';if(cancel)cancel.hidden=true}
async function saveMemory(next,message){
 if(typeof window.aerionPersist!=='function')throw Error('当前环境无法保存档案。');
 const saved=await window.aerionPersist(next);
 if(!saved)throw Error('记忆未保存；请检查只读状态或连接。');
 renderMemoryPanel();const status=$('memory-status');if(status)status.textContent=message;
 const globalStatus=$('status');if(globalStatus)globalStatus.textContent=message;
}
function renderMemoryPanel(){
 const panel=$('memory-panel');if(!panel)return;
 const items=listMemory(state());
 const count=$('memory-count');if(count)count.textContent=items.length+' 项';
 const box=$('memory-list');if(!box)return;box.replaceChildren();
 if(!items.length){box.append(node('p','尚未保存任何个人记忆。','muted'));return}
 const list=node('ul');
 for(const item of items){
  const li=node('li'),main=node('div',undefined,'memory-main');
  main.append(node('strong',(MEMORY_LABELS[item.kind]||item.kind)+' · '+item.value));
  const bits=['范围 '+(item.scope==='trip'?'单次行程':'长期'),'来源 '+memorySourceText(item.source)];
  if(item.number!==undefined)bits.push('数值 '+formatNumber(item.number));
  if(item.adopted===true)bits.push('研究结果已采纳');
  bits.push('更新于 '+formatDateTime(new Date(item.updatedAt)));
  main.append(node('small',bits.join(' · ')));
  const actions=node('div',undefined,'memory-actions');
  const edit=node('button','编辑','secondary');edit.type='button';edit.onclick=()=>{memoryEditing=item.id;$('memory-kind').value=item.kind;$('memory-value').value=item.value;$('memory-number').value=item.number??'';$('memory-adopted').checked=item.adopted===true;$('memory-submit').textContent='保存修改';$('memory-cancel').hidden=false;$('memory-status').textContent='正在编辑这项记忆。';$('memory-value').focus()};
  const del=node('button','删除','secondary');del.type='button';del.onclick=async()=>{if(!confirm('删除这项记忆？'))return;try{await saveMemory(removeMemory(state(),item.id),'记忆已删除。');if(memoryEditing===item.id)resetMemoryForm()}catch(e){$('memory-status').textContent=e.message}};
  actions.append(edit,del);li.append(main,actions);list.append(li);
 }
 box.append(list);
}
function wireMemoryPanel(){
 const select=$('memory-kind');
 if(select&&!select.options.length){for(const kind of MEMORY_KINDS)select.append(new Option(kind.label,kind.id,false,kind.id==='home_airport'))}
 if(memoryWired)return;
 memoryWired=true;
 $('memory-form').onsubmit=async event=>{
  event.preventDefault();
  const kind=$('memory-kind').value,value=$('memory-value').value,number=$('memory-number').value,adopted=$('memory-adopted').checked,now=new Date().toISOString();
  try{
   let next;
   if(memoryEditing)next=updateMemory(state(),memoryEditing,{kind,value,number:number===''?null:number,adopted,source:{kind:'user',ref:'settings:edit'}},{now});
   else next=addMemory(state(),{kind,value,number:number===''?undefined:number,...(adopted?{adopted:true}:{}),source:{kind:'user',ref:'settings'}},{now});
   await saveMemory(next,memoryEditing?'记忆已更新。':'记忆已保存。');
   resetMemoryForm();
  }catch(e){$('memory-status').textContent=e.message}
 };
 $('memory-cancel').onclick=()=>{resetMemoryForm();$('memory-status').textContent='已取消编辑。'};
 $('memory-export').onclick=()=>{const data=exportMemory(state(),{now:new Date().toISOString()});download('aerion-memory.private.json',data);$('memory-status').textContent='已导出 '+data.items.length+' 项记忆。'};
 $('memory-clear').onclick=async()=>{if(!confirm('删除全部个人记忆？此操作不会影响航段。'))return;try{await saveMemory(clearMemory(state()),'已删除全部个人记忆。');resetMemoryForm()}catch(e){$('memory-status').textContent=e.message}};
}
export function mountMemoryPanel(){
 let panel=$('memory-panel');
 if(!panel){
  panel=buildPanel();
  const page=document.querySelector('[data-page="settings"]');
  if(!page)return;
  page.insertBefore(panel,page.firstChild);
 }
 wireMemoryPanel();
 renderMemoryPanel();
}
