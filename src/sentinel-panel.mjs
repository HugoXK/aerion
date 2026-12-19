// Sentinel watches and self-hosted Web Push settings panel. Loaded on demand
// from the settings route so the first-visit bundle stays under its budget.
//
// The node generates its own VAPID key pair and posts notifications directly
// to the browser push endpoint; the browser never talks to a third-party push
// service and never stores a notification history here.
import {api} from './workspace-api.mjs';
import {formatDateTime} from './i18n.mjs';

const $=id=>document.getElementById(id);
const node=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e};
const WATCH_TYPE_LABELS={aircraft_type:'机型观测',new_carrier:'新增承运人',offer:'可用报价'};
const MODE_LABELS={immediate:'即时',digest:'每日摘要',ignore:'仅记录'};
let sentinelWired=false;

function setStatus(text){const status=$('sentinel-status');if(status)status.textContent=text}
function filterLabel(filter={}){
 if(filter.airport)return '机场 '+filter.airport;
 if(filter.origin&&filter.destination)return filter.origin+'→'+filter.destination;
 if(filter.origin)return '从 '+filter.origin+' 出发';
 if(filter.destination)return '抵达 '+filter.destination;
 return '航线';
}
function base64UrlBytes(text){
 const padded=String(text||'').replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((String(text||'').length+3)%4);
 return Uint8Array.from(atob(padded),c=>c.charCodeAt(0));
}
function buildPanel(){
 const panel=node('section',undefined,'sheet-block');panel.id='sentinel-panel';
 const head=node('div',undefined,'section-head'),title=node('div');
 title.append(node('p','Sentinel','kicker'),node('h2','关注与推送'));
 const count=node('span','—','badge');count.id='sentinel-watch-count';head.append(title,count);panel.append(head);
 panel.append(node('p','长期关注保存在本节点；发现实质变化时通过自托管 Web Push 提醒本设备。节点自行生成 VAPID 密钥，不经过第三方推送服务，也不发送邮件。','muted'));
 const status=node('p',undefined,'muted');status.id='sentinel-status';status.setAttribute('role','status');status.setAttribute('aria-live','polite');panel.append(status);
 const tools=node('div',undefined,'tools');
 const enable=node('button','启用 Web Push 通知');enable.type='button';enable.id='sentinel-push-enable';
 const refresh=node('button','刷新','secondary');refresh.type='button';refresh.id='sentinel-push-refresh';
 tools.append(enable,refresh);panel.append(tools);
 panel.append(node('p','关注','eyebrow'));
 const watches=node('div','memory-list');watches.id='sentinel-watch-list';watches.setAttribute('aria-label','关注列表');panel.append(watches);
 panel.append(node('p','Web Push 设备','eyebrow'));
 const subs=node('div','memory-list');subs.id='sentinel-push-list';subs.setAttribute('aria-label','Web Push 订阅');panel.append(subs);
 panel.append(node('p','订阅只保存推送端点与元数据（创建、最近成功、最近失败、失败次数），不保存通知历史；端点失效时立即移除，90 天无成功投递自动清理，也可随时在此移除。','muted'));
 return panel;
}
function renderWatches(watches){
 const box=$('sentinel-watch-list');if(!box)return;
 const count=$('sentinel-watch-count');if(count)count.textContent=watches.length+' 项关注';
 box.replaceChildren();
 if(!watches.length){box.append(node('p','尚未创建关注；后续切片会在这里提供新建表单。','muted'));return}
 const list=node('ul');
 for(const watch of watches){
  const li=node('li'),main=node('div',undefined,'memory-main');
  main.append(node('strong',(WATCH_TYPE_LABELS[watch.type]||watch.type)+' · '+filterLabel(watch.filter)));
  const bits=[(MODE_LABELS[watch.mode]||watch.mode),watch.enabled?'已启用':'已暂停',
   '检查频率 '+Math.round(watch.frequencySeconds/3600)+' 小时'];
  if(watch.lastStatus)bits.push('最近状态 '+watch.lastStatus);
  if(watch.lastRunAt)bits.push('最近运行 '+formatDateTime(new Date(watch.lastRunAt)));
  main.append(node('small',bits.join(' · ')));
  const actions=node('div',undefined,'memory-actions');
  const run=node('button','立即检查','secondary');run.type='button';
  run.onclick=async()=>{run.disabled=true;try{const result=await api('sentinel/watches/'+encodeURIComponent(watch.id)+'/run',{});setStatus('检查完成：'+result.outcome+'，新增通知 '+result.notifications.length+' 条。');await loadSentinelPanel()}catch(e){setStatus('检查失败：'+e.message)}finally{run.disabled=false}};
  const del=node('button','删除','secondary');del.type='button';
  del.onclick=async()=>{if(!confirm('删除这项关注及其通知记录？'))return;try{await api('sentinel/watches/'+encodeURIComponent(watch.id)+'/delete',{});setStatus('关注已删除。');await loadSentinelPanel()}catch(e){setStatus('删除失败：'+e.message)}};
  actions.append(run,del);li.append(main,actions);list.append(li);
 }
 box.append(list);
}
function renderSubscriptions(subscriptions){
 const box=$('sentinel-push-list');if(!box)return;
 box.replaceChildren();
 if(!subscriptions.length){box.append(node('p','尚未注册 Web Push 设备。','muted'));return}
 const list=node('ul');
 for(const sub of subscriptions){
  const li=node('li'),main=node('div',undefined,'memory-main');
  const bits=['创建于 '+formatDateTime(new Date(sub.created)),
   '最近成功 '+(sub.lastSuccessAt?formatDateTime(new Date(sub.lastSuccessAt)):'无'),
   '最近失败 '+(sub.lastFailureAt?formatDateTime(new Date(sub.lastFailureAt)):'无'),
   '失败 '+sub.failureCount+' 次'];
  main.append(node('strong','Web Push 设备'),node('small',bits.join(' · ')));
  const actions=node('div',undefined,'memory-actions');
  const remove=node('button','移除','secondary');remove.type='button';
  remove.onclick=async()=>{if(!confirm('移除此设备的 Web Push 订阅？'))return;try{await api('sentinel/push/subscriptions/'+encodeURIComponent(sub.id)+'/delete',{});setStatus('已移除该设备的 Web Push 订阅。');await loadSentinelPanel()}catch(e){setStatus('移除失败：'+e.message)}};
  actions.append(remove);li.append(main,actions);list.append(li);
 }
 box.append(list);
}
async function enablePush(){
 setStatus('正在启用 Web Push…');
 if(!('serviceWorker' in navigator)||!('PushManager' in window)||!('Notification' in window))
  throw Error('此浏览器不支持 Web Push 通知。');
 if(Notification.permission==='denied')throw Error('通知权限已被浏览器拒绝，请在站点设置中允许后重试。');
 if(Notification.permission==='default'){
  const permission=await Notification.requestPermission();
  if(permission!=='granted')throw Error('未授予通知权限，未创建推送订阅。');
 }
 const registration=await navigator.serviceWorker.ready;
 const key=await api('sentinel/push/key');
 const subscription=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:base64UrlBytes(key.publicKey)});
 await api('sentinel/push/subscriptions',subscription.toJSON());
 setStatus('已在本设备注册 Web Push 订阅；通知由本节点直接推送。');
 await loadSentinelPanel();
}
async function loadSentinelPanel(){
 const panel=$('sentinel-panel');if(!panel)return;
 const enable=$('sentinel-push-enable');
 if(!window.aerionService){
  if(enable)enable.hidden=true;
  renderWatches([]);renderSubscriptions([]);
  $('sentinel-watch-count').textContent='—';
  setStatus('关注与推送需要连接本地节点；当前为静态界面，无法读取关注或注册 Web Push。');
  return;
 }
 if(enable)enable.hidden=false;
 try{
  const [watchData,subData]=await Promise.all([api('sentinel/watches'),api('sentinel/push/subscriptions')]);
  renderWatches(watchData.watches||[]);
  renderSubscriptions(subData.subscriptions||[]);
 }catch(error){setStatus('关注与推送读取失败：'+error.message)}
}
function wireSentinelPanel(){
 if(sentinelWired)return;sentinelWired=true;
 $('sentinel-push-enable').onclick=async event=>{
  const button=event.currentTarget;button.disabled=true;
  try{await enablePush()}catch(error){setStatus('启用失败：'+error.message)}finally{button.disabled=false}
 };
 $('sentinel-push-refresh').onclick=async()=>{
  try{await loadSentinelPanel();setStatus('已刷新关注与 Web Push 状态。')}catch(error){setStatus('刷新失败：'+error.message)}
 };
}
export function mountSentinelPanel(){
 let panel=$('sentinel-panel');
 if(!panel){
  panel=buildPanel();
  const page=document.querySelector('[data-page="settings"]');
  if(!page)return;
  page.append(panel);
 }
 wireSentinelPanel();
 loadSentinelPanel();
}
