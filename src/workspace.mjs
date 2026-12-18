import {api,currentSession,leaveWorkspace,logout,rotateSession,serviceInfo,switchWorkspace} from './workspace-api.mjs';
import {icon} from './icons.mjs';
import {AgentResultError, validateAgentResult} from './agent-result.mjs';
import {collection} from './discovery.mjs';
import {collection as collect,lifecycleSentence} from './domain/collection.mjs';
import {activeAircraftRegistry,activeAirlineRegistry,airportRegistry} from './domain/registry.mjs';
import {assetFor,assetManifestState,loadAssetManifest} from './domain/assets.mjs';
import {datasetCopy} from './domain/copy.mjs';
import {libraryAddresses, libraryEntity, libraryLabel, libraryState, loadLibrary} from './domain/library.mjs';
import {airlineExperience,experienceFor,experienceIndex,isLit,shownState} from './domain/experience.mjs';
import {versionLabel} from './domain/freshness.mjs';
import {reportBlock} from './report.mjs';
import {STATE_LABELS,airlineDimension,airportStates,exhibitPlate,mountHangar,renderHangar,resolveEntity,restoreRegistrySource} from './hangar.mjs';
import {experiencedCarrier,isConfirmed,matchesEntity,experiencedEntity,equipmentChanged} from './core.mjs';
import {APP_LOCALE,formatClock,formatDateTime,formatNumber,formatPercent} from './i18n.mjs';
import {FLIGHT_STATUS_LABELS,PAGE_LABELS,resolveRoute} from './shell/worlds.mjs';
import {applyWorld,mountAccountMenu} from './shell/nav.mjs';
import {createPalette} from './shell/command-palette.mjs';
import {byId,showPage} from './shell/dom.mjs';
import {withViewTransition} from './motion.mjs';
import {addWish,applyPendingGoal,prefillResearch,renderWishlist} from './explore.mjs';
import {firstRunView} from './first-run.mjs';
import {WISH_CABIN_LABELS,WISH_KIND_LABELS,WISH_STATE_LABELS,findWish,wishState,wishStateText} from './domain/wishes.mjs';
import {MEMORY_KINDS,MEMORY_LABELS,addMemory,clearMemory,exportMemory,listMemory,removeMemory,updateMemory} from './domain/memory.mjs';
// The verification workbench is reached only when the traveller opens it, so
// its module is loaded on demand like the approval queue.
let verifyModule=null;
const loadVerify=async()=>verifyModule||(verifyModule=await import('./verify.mjs'));
const $=byId;
const node=(tag,text,cls,glyph)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;if(glyph)e.append(icon(glyph,'glyph-trail'));return e};
const link=(text,href,glyph)=>{const a=node('a',text,undefined,glyph);a.href=href;return a};
const button=(text,run)=>{const b=node('button',text,'secondary');b.type='button';b.onclick=async()=>{b.disabled=true;try{await run()}catch(e){notice(e.message)}finally{b.disabled=false}};return b};
const notice=s=>{$('status').textContent=s};
const download=(name,data)=>{const a=link('',URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'})));a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)};
const state=()=>window.aerionState?.()||{flights:[],missions:[],wishes:[]};
const todayISO=()=>{const d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')};
function matchCode(raw,map,label,{strict=false,max=0}={}){
 const value=String(raw||'').trim();if(!value)return '';
 const upper=value.toUpperCase();if(map.has(upper))return upper;
 const needle=value.toLowerCase(),hits=[...map.keys()].filter(code=>String(map.get(code)).toLowerCase().includes(needle));
 if(hits.length===1)return hits[0];
 if(hits.length>1)throw Error(label+'“'+value+'”匹配到多个代码：'+hits.slice(0,6).join('、')+'。请填写代码。');
 if(strict)throw Error('未找到'+label+'“'+value+'”，请填写代码或更完整的名称。');
 if(max&&upper.length>max)throw Error(label+'“'+value+'”不在当前分类中，请填写代码或从列表选择。');
 return upper;
}
const airportIndex=()=>new Map([...(window.aerionAirports?.values()||[])].map(a=>[a[0],a[1]]));
const typeIndex=()=>new Map(activeAircraftRegistry().entities.map(t=>[t.code,t.manufacturer+' '+t.family+' '+t.name]));
const carrierIndex=()=>new Map(activeAirlineRegistry().entities.filter(a=>a.included!==false).map(a=>[a.code,a.name]));
const flightStatus=FLIGHT_STATUS_LABELS;
const ELEGIBILITY_REASONS={
 'reported as all-cargo service':'全货运服务',
 'no seats reported':'未报告座位数',
 'non-scheduled service is not a default passenger candidate':'非定期服务，不是默认客运候选',
 'scheduled service with reported seats':'定期服务且报告了座位数',
 'service class is not in the scheduled passenger vocabulary':'服务类别不在定期客运词表中'};
const flightBadge=s=>node('span',flightStatus[s]||flightStatus.unknown,'status status-'+(flightStatus[s]?s:'unknown'));
const roleNames={owner:'所有者',editor:'编辑',viewer:'只读'};
const labels={...PAGE_LABELS};
let jobs=[],active='',routeEpoch=0,lastJob='';
const UNKNOWN_ROUTE_NOTICE='没有这个页面，已回到飞行桌面。';
// A scroll that belongs to a route change lands at once: the stylesheet scrolls smoothly, which is right for a jump inside
// a page and wrong for a new world, where the scroll would animate through the cross-fade and then show as a jump. A
// smooth scroll that is still in flight can add its last step to an instant scroll, so the target is asserted once more
// on the next frame.
const atOnce=fn=>{fn();requestAnimationFrame(fn)};
function focusFlightForm(){
 const form=$('flight-form');
 if(!form?.isConnected)return;
 form.elements.date.focus({preventScroll:true});
 atOnce(()=>$('add').scrollIntoView({block:'start',behavior:'instant'}));
}
document.querySelector('.record-button')?.addEventListener('click',()=>{
 if(location.hash==='#/add')focusFlightForm();
});
function route(){
 const {page,kind,code,known}=resolveRoute(location.hash);
 // The whole synchronous switch happens inside one view transition, so the
 // browser cross-fades the world the traveller left into the world they asked
 // for. A browser without the API, or a traveller who asked for less motion,
 // gets the same switch without the fade.
 withViewTransition(()=>{
  showPage(page);
  applyWorld(page);
  // The notice belongs to the route that produced it: it must not follow the
  // user to the page they were sent to.
  if(!known)notice(UNKNOWN_ROUTE_NOTICE);else if($('status').textContent===UNKNOWN_ROUTE_NOTICE)notice('');
  $('page-title').textContent=labels[page];document.title=labels[page]+' · Aerion';
  if(page==='detail')detail(kind,code);
  if(page==='overview')overview();
  if(page==='research'){lastJob='';loadResearch();renderWishlist();applyPendingGoal()}
  if(page==='coverage')loadCoverage();
  if(page==='profile')preview();
  if(page==='annual')window.aerionRenderAnnual?.();
  if(page==='collections')renderHangar();
  if(page==='circle')loadCirclePanel();
  if(page==='billing')loadBillingPanel();
  if(page==='settings'){loadMemoryPanel();loadWorkspacePanel();loadSyncPanel()}
  if(page==='verify')loadVerify().then(mod=>mod.mountVerify()).catch(error=>notice('无法加载核验工作台：'+error.message));
  if(page==='ledger' && ['#/add','#add'].includes(location.hash))focusFlightForm();
  else atOnce(()=>window.scrollTo({top:0,left:0,behavior:'instant'}));
 });
}
async function loadContext(){
 const root=$('workspace-context');if(!root)return;
 const mode=$('context-mode'),observation=$('context-observation'),updated=$('context-updated'),refresh=$('context-refresh');
 root.dataset.state='loading';
 if(refresh)refresh.disabled=true;
 mode.textContent='正在读取工作区…';observation.textContent='';updated.textContent='';
 if(!window.aerionService){
  root.dataset.state='static';
  mode.textContent='私人档案';
  $('privacy-mode').textContent='尚未同步 · 仅保存在此浏览器';
  observation.textContent='暂未连接云端';
  updated.textContent='';
  if(refresh)refresh.disabled=false;
  return;
 }
 const session=await serviceInfo().catch(()=>null);

 const shared=session?.mode==='workspace';
 mode.textContent=shared?session.workspace.name+' · '+(roleNames[session.role]||session.role):'个人工作区';
 root.dataset.shared=String(shared);
 const edition=$('edition-mode'),privacy=$('privacy-mode');
 if(edition)edition.textContent='AERION';
 // In a workspace the archive is visible to its members; only a single-user
 // node can call itself private.
 if(privacy)privacy.textContent=shared?'工作区共享 · 成员可见':'私人档案';
 try{
  const data=await api('temporal');
  const months=Array.isArray(data.months)?data.months:[];
  const row=data.selected||months[months.length-1];
  if(!data.latestMonth||!row)throw Error('时间判定未返回观测月');
  root.dataset.state='ready';
  observation.textContent='观测 '+data.latestMonth+' · '+(temporalLabels[row.verdict]||row.verdict);
  const lag=data.sourceLag?data.sourceLag.months:null;
  updated.textContent='数据延迟 '+(lag==null?'未知':lag+' 个月')+' · 状态更新 '+formatClock(new Date());
 }catch(error){
  root.dataset.state='unknown';
  observation.textContent='观测状态未知';
  updated.textContent=error.message;
 }
 if(refresh)refresh.disabled=false;
}
const capabilityLabels={entities:'实体身份',observed:'观测航班',scheduled:'计划航班',price:'票价'};
const coverageLabels={covered:'可用',unknown:'待确认',not_covered:'不覆盖'};
async function loadCoverage(){
 const status=$('coverage-status'),head=$('coverage-head'),body=$('coverage-body'),summary=$('coverage-summary'),gaps=$('coverage-gaps'),capabilities=$('capability-coverage'),ledger=$('dataset-ledger-body');
 status.textContent='正在读取数据覆盖…';
 summary.replaceChildren();gaps.textContent='';capabilities.replaceChildren();ledger.replaceChildren();
 try{
  const data=await api('coverage');
  const first=node('th','区域');first.scope='col';head.replaceChildren(first);
  for(const capability of data.capabilities){const th=node('th',capabilityLabels[capability]||capability);th.scope='col';head.append(th)}
  const rows=[],datasets=new Set();
  for(const region of data.regions){
   const tr=node('tr'),th=node('th',region.region);th.scope='row';tr.append(th);
   for(const capability of data.capabilities){
    const cell=region.cells[capability]||{status:'not_covered'};
    if(cell.datasetId)datasets.add(cell.datasetId);
    const td=node('td');td.dataset.status=cell.status;td.tabIndex=0;
    td.append(node('strong',coverageLabels[cell.status]||coverageLabels.not_covered));
    if(cell.datasetId){const meta=[cell.datasetId,cell.datasetVersion,cell.count!=null?numberText(cell.count)+' 条':''].filter(Boolean).join(' · ');td.append(node('small',meta))}
    td.setAttribute('aria-label',region.region+' '+capabilityLabels[capability]+'：'+(coverageLabels[cell.status]||coverageLabels.not_covered)+(cell.datasetId?'，数据集 '+cell.datasetId:''));
    tr.append(td);
   }
   rows.push(tr);
  }
  body.replaceChildren(...rows);
  const totals=data.summary||{};
  const metric=(label,value)=>{const d=node('div',undefined,'metric');d.append(node('span',label),node('strong',value));return d};
  summary.replaceChildren(
   metric('数据集',numberText(totals.datasets||datasets.size)),
   metric('区域 × 能力',numberText(totals.regions||data.regions.length)+' × '+numberText(totals.capabilities||data.capabilities.length)),
   metric('可用格',numberText(totals.covered||0)),
   metric('待确认格',numberText(totals.unknown||0)),
   metric('不覆盖格',numberText(totals.notCovered||0)),
   metric('声明可用占比',totals.cells?percent(totals.covered/totals.cells):'—')
  );
  const empty=(data.capabilityCoverage||[]).filter(row=>!row.covered).map(row=>capabilityLabels[row.capability]||row.capability);
  gaps.textContent=empty.length?'没有任何区域声明可用的能力：'+empty.join('、')+'。空白不会被推断为可用。':'每个能力都至少有一个区域声明可用。';
  if(data.capabilityCoverage?.length){
   capabilities.replaceChildren(...data.capabilityCoverage.map(row=>{
    const total=row.covered+row.unknown+row.notCovered,wrap=node('div',undefined,'capability-row');
    const head=node('div',undefined,'capability-head');
    head.append(node('strong',capabilityLabels[row.capability]||row.capability),node('small',numberText(row.covered)+' / '+numberText(total)+' 区域可用'));
    const meter=node('div',undefined,'coverage-meter');meter.setAttribute('aria-hidden','true');
    for(const [state,value] of [['covered',row.covered],['unknown',row.unknown],['notCovered',row.notCovered]]){
     const part=node('span',undefined,'coverage-meter-'+state);
     part.style.width=total?((value/total)*100)+'%':'0%';
     meter.append(part);
    }
    const counts=node('p','可用 '+numberText(row.covered)+' · 待确认 '+numberText(row.unknown)+' · 不覆盖 '+numberText(row.notCovered),'muted');
    wrap.append(head,meter,counts);return wrap;
   }));
  }
  const manifestRows=(data.datasets||[]).map(dataset=>{
   const tr=node('tr'),name=node('th');
   name.scope='row';
   if(dataset.sourceUrl){const a=link(dataset.id,dataset.sourceUrl,'arrow-up-right');a.target='_blank';a.rel='noreferrer noopener';name.append(a)}
   else name.append(node('span',dataset.id||'未知数据集'));
   const declared=(dataset.coverage||[]).length?(dataset.coverage||[]).map(entry=>entry.region+' · '+((entry.capabilities||[]).map(item=>(capabilityLabels[item.capability]||item.capability)+(item.status==='unknown'?'（待确认）':'')).join('、')||'无能力')).join('；'):'无能力声明';
   tr.append(name,node('td',dataset.version||'—'),node('td',declared),node('td',dataset.rowCount==null?'—':numberText(dataset.rowCount)),node('td',dataset.updatedAt?formatDateTime(dataset.updatedAt):'—'),node('td',dataset.licence||'—'));
   return tr;
  });
  if(!manifestRows.length){const tr=node('tr'),td=node('td','暂时无法读取数据来源。','muted');td.colSpan=6;tr.append(td);manifestRows.push(tr)}
  ledger.replaceChildren(...manifestRows);
  status.textContent='生成于 '+formatDateTime(data.generatedAt)+' · '+numberText(datasets.size)+' 个数据集支撑当前矩阵 · 可用 '+numberText(totals.covered||0)+' / '+numberText(totals.cells||0)+' 格';
 }catch(error){
  body.replaceChildren();summary.replaceChildren();gaps.textContent='';capabilities.replaceChildren();ledger.replaceChildren();status.textContent='数据覆盖不可用：'+error.message;
 }
 await Promise.all([loadEntities(),loadObservations(),loadTemporal()]);
}
const ENTITY_COLUMNS=5;
const entityStatus={mapped:'已映射',ambiguous:'有歧义',unmapped:'未映射'};
const entityTier={name:'名称',alias:'别名',designator:'短代码'};
function entityMessage(text){const tr=node('tr'),td=node('td',text,'muted');td.colSpan=ENTITY_COLUMNS;tr.append(td);return tr}
function qidLink(id){const a=link(id,'https://www.wikidata.org/wiki/'+id,'arrow-up-right');a.target='_blank';a.rel='noreferrer noopener';return a}
function qidList(ids){const wrap=node('span');(ids||[]).forEach((id,index)=>{if(index)wrap.append('、');wrap.append(qidLink(id))});return wrap}
function entityReason(row){
 if(row.status==='mapped'&&row.matchedOn)return (entityTier[row.matchedOn.kind]||row.matchedOn.kind)+'「'+row.matchedOn.value+'」';
 if(String(row.reason||'').startsWith('multiple_'))return '多个候选：'+((row.candidates||[]).join('、')||'未记录');
 if(row.reason==='family_only')return row.familyCandidates?.length?'仅匹配到上级家族：'+row.familyCandidates.join('、'):'仅匹配到上级家族';
 return '没有匹配';
}
async function loadEntities(){
 const status=$('entity-status'),summary=$('entity-summary'),coverage=$('entity-coverage'),source=$('entity-source'),body=$('entity-crosswalk-body');
 if(!status)return;
 status.textContent='正在读取实体包…';
 body.setAttribute('aria-busy','true');
 summary.replaceChildren();coverage.textContent='';source.textContent='';body.replaceChildren(entityMessage('正在读取实体包…'));
 try{
  const data=await api('entities');
  const counts=data.counts||{},summaryData=data.summary||{};
  const metric=(label,value)=>{const d=node('div',undefined,'metric');d.append(node('span',label),node('strong',String(value)));return d};
  summary.replaceChildren(
   metric('实体总数',formatNumber(counts.total||0)),
   metric('航司实体',formatNumber(counts.airlines||0)),
   metric('机型实体',formatNumber(counts.aircraft||0)),
   metric('机场实体',formatNumber(counts.airports||0)),
   metric('机型对照',(summaryData.mapped||0)+' / '+(summaryData.variants||0)+'（'+(summaryData.coverage||0)+'%）')
  );
  const labels=data.labelCoverage||{},aliases=data.aliasCoverage||{},total=counts.total||0;
  if(total)coverage.textContent='双语标签：英文 '+(labels.en||0)+' / '+total+' · 中文 '+(labels.zh||0)+' / '+total+' · 额外别名：英文 '+(aliases.en||0)+' · 中文 '+(aliases.zh||0);
  if(data.version)source.textContent='来源：'+(data.attribution||'Wikidata')+' · 抓取于 '+(data.retrievedAt||'未知');
  const rows=(data.rows||[]).map(row=>{
   const tr=node('tr');
   const code=node('th',row.icao8643);code.scope='row';
   const state=node('td');state.dataset.status=row.status;state.append(node('strong',entityStatus[row.status]||row.status));
   const reason=node('td',entityReason(row));
   if(String(row.reason||'').startsWith('multiple_')&&row.candidates?.length)reason.replaceChildren('多个候选：',qidList(row.candidates));
   if(row.reason==='family_only'&&row.familyCandidates?.length)reason.replaceChildren('仅匹配到上级家族：',qidList(row.familyCandidates));
   const identity=node('td');identity.append(row.wikidata?qidLink(row.wikidata):'—');
   tr.append(code,node('td',row.name),state,reason,identity);
   return tr;
  });
  body.replaceChildren(...(rows.length?rows:[entityMessage('当前实体包没有机型对照数据。')]));
  status.textContent=`实体包 ${data.version||'未知版本'} · 抓取于 ${data.retrievedAt||'未知'} · ${summaryData.mapped||0} 个机型有唯一身份，${summaryData.ambiguous||0} 个有歧义，${summaryData.unmapped||0} 个未映射`;
 }catch(error){
  summary.replaceChildren();coverage.textContent='';source.textContent='';body.replaceChildren(entityMessage('实体数据不可用。'));status.textContent='实体包不可用：'+error.message;
 }finally{body.setAttribute('aria-busy','false')}
}
let observationMonths=null,observationEpoch=0;
const observedColumns=10;
function observationRow(text){const tr=node('tr'),td=node('td',text,'muted');td.colSpan=observedColumns;tr.append(td);return tr}
const percent=value=>value==null?'—':formatPercent(value);
const numberText=value=>formatNumber(value||0);
function observationMetricsRow(text){const tr=node('tr'),td=node('td',text,'muted');td.colSpan=9;tr.append(td);return tr}
function renderObservationMetrics(outcome,groupBy){
 const body=$('observation-metrics-body'),note=$('observation-metrics-note');
 $('observation-metrics-key').textContent={carrier:'承运人',route:'航段',aircraft:'机型'}[groupBy]||'分组';
 if(!outcome||outcome.error){body.replaceChildren(observationMetricsRow('指标暂不可用：'+(outcome?.error||'未知错误')));note.textContent='';return}
 const metrics=outcome.value||{},totals=metrics.totals||{},groups=metrics.groups||[];
 body.replaceChildren(...(groups.length?groups.map(group=>{
  const tr=node('tr');
  const label=node('td');label.append(node('strong',group.label||group.key));
  if(group.label&&group.label!==group.key)label.append(node('small',group.key));
  if(group.originCountry&&group.destinationCountry)label.append(node('small',group.originCountry+' → '+group.destinationCountry));
  tr.append(label,node('td',numberText(group.observations)),node('td',numberText(group.departuresPerformed)),node('td',numberText(group.seats)),node('td',numberText(group.passengers)),node('td',percent(group.loadFactor)),node('td',group.seatsPerDeparture==null?'—':numberText(Math.round(group.seatsPerDeparture))),node('td',group.passengersPerDeparture==null?'—':numberText(Math.round(group.passengersPerDeparture))),node('td',percent(group.departuresShare)));
  return tr;
 }):[observationMetricsRow('该筛选条件下没有可聚合的观测航段。')]));
 const truncation=metrics.truncatedGroups?'仅展示前 '+groups.length+' 个分组（共 '+numberText(metrics.groupCount)+' 个）。':'';
 const series=(metrics.series||[]).filter(item=>item.loadFactor!=null);
 const range=series.length?'数据集 '+series.length+' 个月的载运率区间 '+percent(Math.min(...series.map(item=>item.loadFactor)))+' – '+percent(Math.max(...series.map(item=>item.loadFactor)))+'。':'';
 note.textContent='基于筛选后的 '+numberText(totals.observations)+' 条观测：载运率 = 旅客 / 座位；每班座位 = 座位 / 执行班次；份额 = 该组执行班次 / 筛选总班次。'+truncation+range+'指标是历史报告值，不是预订量、票价或当前班表。';
}
function renderObservationCoverage(outcome){
 const el=$('observation-coverage');
 if(outcome?.error){el.textContent='跨月覆盖暂不可用：'+outcome.error;return}
 const data=outcome?.value;
 if(!data){el.textContent='跨月覆盖：未设置筛选，当前可选全部 '+numberText((observationMonths||[]).length)+' 个观测月份。';return}
 const covered=data.coveredMonths||[],missing=data.missingMonths||[];
 if(!covered.length){el.textContent='跨月覆盖：当前筛选在 '+numberText(data.totalMonths)+' 个观测月份中没有匹配行。';return}
 const range=data.earliestMonth===data.latestMonth?data.earliestMonth:data.earliestMonth+' 至 '+data.latestMonth;
 const gaps=missing.length?'缺失 '+missing.length+' 个月：'+missing.join('、')+'。':'覆盖全部 '+data.totalMonths+' 个月。';
 el.textContent='跨月覆盖：该组合出现在 '+data.totalMonths+' 个月中的 '+covered.length+' 个月（'+range+'）。'+gaps+'缺失月份表示数据集没有匹配行，不代表航线未运营。'+(data.passengerFilter?.enabled?'已按客运资格过滤。':'');
}
async function loadDomain(){
 const status=$('domain-status'),summary=$('domain-summary'),table=$('domain-table'),body=$('domain-body'),caption=$('domain-caption');
 const kind=$('domain-kind').value,code=$('domain-code').value.trim().toUpperCase();
 if(!code){status.textContent='请输入代码。';return}
 status.textContent='正在查询…';summary.replaceChildren();body.replaceChildren();table.hidden=true;
 try{
  const data=await api('domain?kind='+encodeURIComponent(kind)+'&code='+encodeURIComponent(code));
  const o=data.monthObservation,identity=data.identity;
  const identityText=identity?({resolved:'已匹配 '+identity.canonicalId,ambiguous:'身份存在多个候选',unmapped:'身份未匹配（unmapped）'}[identity.status]||identity.status):'身份未查询';
  status.textContent=data.month+' · '+identityText+' · 覆盖 '+data.coveredMonths.length+' / '+data.totalMonths+' 个观测月';
  const metrics=node('div',undefined,'metrics');
  for(const [label,value] of [['观测航段',o?numberText(o.observations):'0'],['候选行',o?numberText(o.candidates):'0'],['执行班次',o?numberText(o.departuresPerformed):'0'],['座位',o?numberText(o.seats):'0'],['旅客',o?numberText(o.passengers):'0'],['载运率',o?percent(o.loadFactor):'—']]){
   const d=node('div',undefined,'metric');d.append(node('span',label),node('strong',value));metrics.append(d);
  }
  summary.append(metrics);
  const span=data.earliestMonth&&data.latestMonth?(data.earliestMonth===data.latestMonth?data.earliestMonth:data.earliestMonth+' 至 '+data.latestMonth):'无';
  summary.append(node('p','覆盖月份 '+data.coveredMonths.length+' / '+data.totalMonths+'（'+span+'）。身份：'+identityText+'。观测值不是当前班表或可订状态。','muted'));
  const byLabel=data.groups.by==='route'?'航线':data.groups.by==='carrier'?'承运人':'对端机场';
  caption.textContent='按'+byLabel+'汇总 · 仅展示前 '+data.groups.rows.length+' 项（共 '+numberText(data.groups.total)+' 项）· 指标为历史报告值';
  for(const group of data.groups.rows){
   const tr=node('tr');
   tr.append(node('td',group.label),node('td',numberText(group.observations)),node('td',numberText(group.departuresPerformed)),node('td',numberText(group.seats)),node('td',numberText(group.passengers)),node('td',percent(group.loadFactor)),node('td',percent(group.share)));
   body.append(tr);
  }
  table.hidden=!data.groups.rows.length;
 }catch(error){status.textContent='查询失败：'+error.message}
}
const temporalLabels={current:'最新记录',recent:'近期',historical:'历史',unknown:'未知'};
const temporalLagLabels={on_time:'按时',delayed:'滞后',inconsistent:'日期不一致',unknown:'未知'};
function fillTemporalPicker(select,months,placeholder){
 const previous=select.value;
 select.replaceChildren(new Option(placeholder,''),...months.slice().reverse().map(month=>new Option(month,month)));
 if(months.includes(previous))select.value=previous;
}
function temporalReason(row){
 if(row.verdict==='current')return '本固定包的最新月；current 不代表实时。';
 if(row.verdict==='recent')return row.ageMonths+' 个月前，仍在近期窗口内。';
 if(row.verdict==='historical')return row.ageMonths+' 个月前，按历史值使用。';
 if(row.ageMonths<0)return '引用月早于该观测月，无法判定。';
 return '该月不在数据包内。';
}
async function loadTemporal(){
 const status=$('temporal-status');if(!status)return;
 const params=new URLSearchParams();
 for(const [name,id] of [['month','temporal-month'],['as_of','temporal-asof']]){const value=$(id).value;if(value)params.set(name,value)}
 status.textContent='正在读取时间判定…';
 const body=$('temporal-body');
 try{
  const data=await api('temporal'+(params.toString()?'?'+params.toString():''));
  const months=data.months.map(row=>row.month);
  fillTemporalPicker($('temporal-month'),months,'全部月份');
  fillTemporalPicker($('temporal-asof'),months,'数据集最新');
  if(data.selected)$('temporal-month').value=data.selected.month;
  $('temporal-asof').value=data.reference.source==='explicit'?data.reference.month:'';
  const summary=$('temporal-summary');summary.replaceChildren();
  for(const [label,value] of [['最新观测月',data.latestMonth],['引用月份',data.reference.month+(data.reference.source==='pack_latest'?' · 包内最新':' · 指定')],['覆盖月份',data.totalMonths+' 个月'],['数据延迟',(data.sourceLag.months==null?'未知':data.sourceLag.months+' 个月')+' · '+(temporalLagLabels[data.sourceLag.status]||data.sourceLag.status)]]){
   const metric=node('div',undefined,'metric');metric.append(node('span',label),node('strong',value));summary.append(metric);
  }
  $('temporal-caption').textContent='观测月相对 '+data.reference.month+' 的时间判定；current 是包内最新，不是实时。';
  const rows=[];
  for(const row of [...data.months].reverse()){
   const tr=node('tr');
   if(data.selected&&data.selected.month===row.month)tr.dataset.selected='true';
   const verdict=node('td');verdict.dataset.status=row.verdict;verdict.append(node('strong',temporalLabels[row.verdict]||row.verdict));
   tr.append(node('td',row.month),node('td',row.ageMonths+' 个月'),verdict,node('td',numberText(row.observations)),node('td',temporalReason(row)));
   rows.push(tr);
  }
  body.replaceChildren(...rows);
  const selectedText=data.selected?' · 已选 '+data.selected.month+'（'+(temporalLabels[data.selected.verdict]||data.selected.verdict)+'）':'';
  status.textContent='引用 '+data.reference.month+'（'+(data.reference.source==='pack_latest'?'数据集最新':'指定')+'）'+selectedText+' · 数据延迟 '+(data.sourceLag.months==null?'未知':data.sourceLag.months+' 个月')+'。';
 }catch(error){
  $('temporal-summary').replaceChildren();body.replaceChildren();
  status.textContent='时间判定不可用：'+error.message;
 }
}
async function loadObservations(){
 const status=$('observation-status'),summary=$('observation-summary'),body=$('observation-body'),note=$('observation-note'),source=$('observation-source'),picker=$('observation-month');
 if(!status)return;
 const epoch=++observationEpoch;
 status.textContent='正在读取观测数据…';
 body.setAttribute('aria-busy','true');
 try{
  if(!observationMonths){
   const meta=await api('observations/months');
   if(epoch!==observationEpoch)return;
   observationMonths=meta.months||[];
   if(!observationMonths.length)throw Error('暂无历史航班数据');
   picker.replaceChildren(...observationMonths.slice().reverse().map(entry=>{const option=node('option',entry.month+' · '+numberText(entry.rows)+' 条');option.value=entry.month;return option}));
   picker.value=observationMonths.at(-1).month;
  }
  const month=picker.value||observationMonths.at(-1)?.month;
  if(!month)throw Error('没有可用的观测月份');
  const params=new URLSearchParams({month,limit:'100'});
  for(const [name,id] of [['carrier','observation-carrier'],['origin','observation-origin'],['destination','observation-destination'],['variant','observation-variant'],['class','observation-class']]){
   const value=$(id).value.trim().toUpperCase();
   if(value)params.set(name,value);
  }
  if($('observation-passenger').checked)params.set('passenger','true');
  status.textContent='正在读取 '+month+' 的观测数据…';
  const groupBy=$('observation-group').value||'carrier';
  const metricParams=new URLSearchParams(params);metricParams.set('groupBy',groupBy);metricParams.set('limit','10');
  const coverageParams=new URLSearchParams(params);coverageParams.delete('month');coverageParams.delete('limit');
  const hasFilter=$('observation-carrier').value.trim()||$('observation-origin').value.trim()||$('observation-destination').value.trim()||$('observation-variant').value.trim()||$('observation-class').value||$('observation-passenger').checked;
  const [data,metricOutcome,coverageOutcome]=await Promise.all([
   api('observations?'+params.toString()),
   api('observations/metrics?'+metricParams.toString()).then(value=>({value})).catch(error=>({error:error.message})),
   hasFilter?api('observations/coverage?'+coverageParams.toString()).then(value=>({value})).catch(error=>({error:error.message})):Promise.resolve({value:null}),
  ]);
  if(epoch!==observationEpoch)return;
  renderObservationMetrics(metricOutcome,groupBy);
  renderObservationCoverage(coverageOutcome);
  const totals=data.totals||{};
  const eligibility=totals.eligibility||{};
  const metric=(label,value)=>{const d=node('div',undefined,'metric');d.append(node('span',label),node('strong',String(value)));return d};
  summary.replaceChildren(
   metric('观测航段',numberText(totals.observations)),
   metric('合格客运',numberText(eligibility.eligible||0)),
   metric('待核实',numberText(eligibility.needs_verification||0)),
   metric('执行班次',numberText(totals.departuresPerformed)),
   metric('旅客',numberText(totals.passengers)),
   metric('载运率',percent(totals.loadFactor)),
   metric('机型识别',percent(totals.equipmentRate))
  );
  const rows=(data.rows||[]).map(row=>{
   const tr=node('tr');
   tr.append(node('td','观测于 '+row.observedMonth));
   const carrier=node('td');carrier.append(node('strong',row.carrier),node('small',row.carrierName||'名称未记录'));tr.append(carrier);
   const route=node('td');route.append(node('strong',row.origin+' → '+row.destination),node('small',row.originCountry+' → '+row.destinationCountry));tr.append(route);
   const aircraft=node('td');
   if(row.variantId)aircraft.append(node('strong',row.variantId),node('small',row.typeDescription||('BTS '+row.typeCode)));
   else aircraft.append(node('strong','机型未知','muted'),node('small','BTS '+row.typeCode+' · '+(row.typeDescription||'无描述')));
   const verdict=row.eligibility?.verdict||'needs_verification';
   const eligibilityCell=node('td');
   const verdictLabel=node('strong',{eligible:'合格',needs_verification:'待核实',ineligible:'不合格'}[verdict]||verdict);
   eligibilityCell.dataset.status=verdict;
   eligibilityCell.append(verdictLabel);
   if(row.eligibility?.reasons?.length)eligibilityCell.append(node('small',row.eligibility.reasons.map(reason=>ELEGIBILITY_REASONS[reason]||reason).join('；')));
   tr.append(aircraft,eligibilityCell,node('td',numberText(row.departuresPerformed)),node('td',numberText(row.seats)),node('td',numberText(row.passengers)),node('td',row.seats?percent(row.passengers/row.seats):'—'),node('td',numberText(row.distanceKm)+' km'));
   return tr;
  });
  body.replaceChildren(...(rows.length?rows:[observationRow('该筛选条件下没有观测航段。')]));
  const eligibilitySummary='客运资格：候选 '+numberText(totals.candidates??totals.observations)+' 条中合格 '+numberText(eligibility.eligible||0)+' 条、待核实 '+numberText(eligibility.needs_verification||0)+' 条、不合格 '+numberText(eligibility.ineligible||0)+' 条。';
  const filterSummary=data.passengerFilter?.enabled?'已排除 '+numberText(data.passengerFilter.excluded||0)+' 条非合格行。':'';
  note.textContent=(data.truncated?'筛选命中 '+numberText(totals.observations)+' 条，仅展示前 '+numberText(rows.length)+' 条；请收窄筛选条件。':'筛选命中 '+numberText(totals.observations)+' 条观测航段。')+eligibilitySummary+filterSummary+'观测是过去月份的执行记录，不是当前航班计划。';
  source.textContent='来源：'+(data.dataset?.source?.name||'BTS T-100')+' · '+(data.dataset?.source?.licence||'公有领域')+' · 数据集 '+(data.dataset?.id||'bts-t100-intl')+' 版本 '+(data.dataset?.version||month)+' · 观测月份 '+month+' · 月份文件 SHA-256 '+(data.dataset?.monthSha256||'').slice(0,12)+'… · 机型代码经版本化 crosswalk 解释，未识别时保留原始代码与描述。';
  status.textContent='观测月份 '+month+' · '+numberText(totals.carriers)+' 家承运人 · '+numberText(totals.routes)+' 条航段 · 其中 '+numberText(totals.unknown)+' 条机型未识别';
 }catch(error){
  if(epoch!==observationEpoch)return;
  summary.replaceChildren();body.replaceChildren(observationRow('观测数据不可用。'));$('observation-metrics-body').replaceChildren(observationMetricsRow('观测数据不可用。'));$('observation-metrics-note').textContent='';$('observation-coverage').textContent='';note.textContent='';source.textContent='';status.textContent='观测数据不可用：'+error.message;
 }finally{if(epoch===observationEpoch)body.setAttribute('aria-busy','false')}
}
function monthlyChart(flights, year) {
 const counts = Array(12).fill(0);
 for (const flight of flights) {
  if (flight.date?.startsWith(year + '-')) counts[Number(flight.date.slice(5,7))-1]++;
 }
 // The axis ends on a multiple of four, so every gridline is a whole number
 // of flights: a line always means the count it is labelled with, and no bar
 // is ever taller than the axis.
 const max = Math.max(4, Math.ceil(Math.max(...counts) / 4) * 4);
 $('pattern-year').textContent = year + ' 年 · ' + counts.reduce((sum,n)=>sum+n,0) + ' 次已飞';
 const scale = node('div', undefined, 'chart-scale');
 const axis = node('div');
 for (const step of [4, 3, 2, 1]) {
  const tick = node('span', String(max / 4 * step));
  tick.style.setProperty('--at', (step * 25) + '%');
  axis.append(tick);
 }
 scale.append(node('div'), axis, node('div'));
 const bars = node('div', undefined, 'chart-bars');
 bars.append(...counts.map((n,i)=>{
  const column=node('div',undefined,'month-column');
  const bar=node('meter');
  bar.min=0;bar.max=max;bar.value=n;
  bar.setAttribute('aria-label',(i+1)+' 月飞行次数');
  column.append(node('span',n||''),bar,node('small',(i+1)+'月'));
  return column;
 }));
 $('pattern-chart').replaceChildren(scale, bars);
}

let previewLoading;
function showCollection(flights) {
 const shelf=$('saved-collection');
 const picks=[];
 const seen=new Set();
 for (const flight of flights) {
  for (const [kind,code] of [['aircraft',flight.aircraftActual],['airline',experiencedCarrier(flight).code]]) {
   if(!code||seen.has(kind+code)||picks.length>=4)continue;
   seen.add(kind+code);
   const item=link(undefined,'#/detail/'+kind+'/'+encodeURIComponent(code));
   const asset=assetFor(kind,code);
   if(asset.state==='ready'){
    const image=node('img');
    image.src=asset.src;image.alt='';
    item.dataset.tone=asset.tone;
    item.append(image);
   }else item.append(node('b',code));
   item.append(node('span',(kind==='aircraft'?'机型':'航司')+'　'+code));
   picks.push(item);
  }
  if(picks.length===4)break;
 }
 shelf.replaceChildren(...picks);
 if(!picks.length)shelf.append(link('浏览机型与航司图鉴','#/hangar','arrow-right'));
 if(picks.length&&assetManifestState().state==='idle'&&!previewLoading){
  previewLoading=loadAssetManifest().then(()=>{
   if(document.documentElement.dataset.edition==='museum')overview();
  });
 }
}

function editionOverview(flights){
 const edition=document.documentElement.dataset.edition;
 const latest=flights[0];
 const year=latest?.date?.slice(0,4)||String(new Date().getFullYear());
 const text={
  journal:['FLIGHT JOURNAL',latest ? latest.from+'　'+latest.to : '我的飞行手账',latest ? [latest.date,latest.flightNumber,latest.aircraftActual].filter(Boolean).join('　·　') : '记录一段旅程，收藏你的第一张登机牌。'],
  flight:['FLIGHT OVERVIEW','飞行概览',latest?'最近飞行　'+latest.date+'　'+latest.from+' → '+latest.to:'添加航段后可查看飞行分布。'],
  museum:['PRIVATE COLLECTION','我的航空收藏',latest?'最近飞行　'+latest.from+' → '+latest.to+'　·　'+latest.date:'记录实际乘坐的航班，点亮航司，解锁机型。']
 }[edition]||['FLIGHT JOURNAL','我的飞行手账','记录一段旅程，收藏你的第一张登机牌。'];
 $('edition-kicker').textContent=edition==='journal'&&latest?'最近一次飞行':text[0];
 const title=$('edition-title');
 title.textContent=text[1];
 if(edition==='journal'&&latest){
  const plane=node('span',undefined,'journal-plane');plane.append(icon('plane','glyph-em'));
  title.replaceChildren(latest.from,plane,latest.to);
 }
 $('journey-caption').textContent=text[2];
 $('flight-pattern').hidden=edition!=='flight';
 $('exhibit-preview').hidden=edition!=='museum';
 if(edition==='flight')monthlyChart(flights,year);
 if(edition==='museum')showCollection(flights);
}
window.addEventListener('aerion-edition',()=>{if(window.aerionState)overview()});

// The first-run cards open channels that already exist; they never implement a
// flow of their own. A door that belongs to another world waits for the router
// to mount that world first, because every other page is detached until then.
const mountedIn=async selector=>{for(let i=0;i<150;i++){const found=document.querySelector(selector);if(found?.isConnected)return found;await new Promise(resolve=>setTimeout(resolve,16))}return null};
async function openFirstRunDoor(door){
 if(door==='add'){location.hash='#/add';return}
 if(!location.hash.startsWith('#/ledger'))location.hash='#/ledger';
 if(door==='ingest'){
  const details=await mountedIn('#ingest');
  if(!details){notice('无法打开粘贴面板，请前往档案页。');return}
  details.open=true;
  details.querySelector('#ingest-text')?.focus({preventScroll:true});
  atOnce(()=>details.scrollIntoView({block:'start',behavior:'instant'}));
  return;
 }
 if(door==='import'){
  const input=await mountedIn('#import');
  if(!input){notice('无法打开导入，请前往档案页。');return}
  input.click();
 }
}
function renderFirstRun(){
 const root=$('first-run');
 if(!root)return;
 const next=$('next-action');
 // Before the archive is loaded there is nothing to judge, so the section
 // stays closed rather than guessing that the archive is empty.
 if(!window.aerionState){root.hidden=true;return}
 const mode=window.aerionService?(window.aerionSession?.mode==='workspace'?'workspace':'node'):'browser';
 const view=firstRunView(state(),{mode,readOnly:window.aerionRole==='viewer'||window.aerionOffline===true});
 if(!view.visible){root.hidden=true;if(next)next.hidden=false;return}
 $('first-run-title').textContent=view.title;
 $('first-run-lead').textContent=view.lead+' '+view.storage;
 $('first-run-cards').replaceChildren(...view.cards.map(card=>{
  const item=node('article',undefined,'first-run-card');
  const door=node('button',card.action,'button');
  door.type='button';
  door.dataset.door=card.door;
  door.onclick=()=>{openFirstRunDoor(card.door).catch(error=>notice(error.message))};
  item.append(node('h3',card.title),node('p',card.body),door);
  return item;
 }));
 $('first-run-dismiss').onclick=()=>{window.aerionDismissFirstRun?.()};
 root.hidden=false;
 // The single-CTA box further down says what the cards already say.
 if(next)next.hidden=true;
}

function overview(){
 const s=state(),box=$('next-action');box.replaceChildren();
 renderFirstRun();
 // The same predicate the ledger's pending bar uses: a flight dated in the
 // future is scheduled, not waiting to be confirmed.
 const pending=s.flights.filter(f=>f.status==='unknown'&&f.date<=todayISO()).length;
 const next=pending?['还有 '+pending+' 段待确认','核对飞行状态，确认已飞后即可解锁对应收藏。','核对档案','#/ledger']:
 s.flights.length?['你的机库','看看哪些航司已亮起，还有哪些机型等你揭幕。','查看收藏','#/hangar']:
 ['点亮第一家航司','填写航司和实际机型，保存已飞记录后就能看到首批收藏。','记录飞行','#/add'];
 box.append(node('h2',next[0]),node('p',next[1]));
 const a=link(next[2],next[3],'arrow-right');a.className='button';box.append(a);
 // The three stages of the product, with what the archive already proves. The
 // last one is never checked from here: publishing is a decision the traveller
 // takes on the profile page, and this list does not read it back.
 const checklist=$('onboarding');
 if(checklist){
  checklist.replaceChildren();
  for(const [done,title,desc,url] of [[s.flights.length>0,'建立档案','导入 CSV 或逐次记录','#/ledger'],[jobs.length>0,'开始探索','定义出发地与体验目标','#/research'],[false,'展示航空身份','审核公开数据并导出','#/profile']]){
   const item=node('article',undefined,'journey-step'),mark=node('span',undefined,'step-mark');mark.append(icon(done?'check':'circle','glyph-em'));item.append(mark,node('h3',title),node('p',desc),link('前往',url,'arrow-right'));checklist.append(item)}
 }
 const flown=s.flights.filter(isConfirmed).sort((a,b)=>b.date.localeCompare(a.date));
 editionOverview(flown);
 const rec=$('recent-flights');rec.replaceChildren(...s.flights.slice().sort((a,b)=>b.date.localeCompare(a.date)).slice(0,3).map(f=>{
 const row=link(undefined,'#/ledger');row.className='mini-pass';
 const route=node('strong');route.append(f.from,icon('plane','glyph-sep'),f.to);row.append(node('small',f.date+'   /   '+(f.flightNumber||f.operatingCarrier||f.marketingCarrier||'—')),flightBadge(f.status),route,node('b',f.aircraftActual||'—'));
 return row
 }));if(!s.flights.length){
 const empty=link(undefined,'#/add');empty.className='ticket-empty';
 empty.append(node('strong','收藏第一张登机牌'),node('span','记录飞行后自动生成',undefined,'arrow-up-right'));rec.append(empty);
 }
}
async function loadDetailObserved(kind,code,root,epoch){
 root.append(node('h3','观测档案 · BTS T-100'),node('p','正在读取已报告的观测数据…','muted'));
 try{
  const data=await api('domain?kind='+encodeURIComponent(kind)+'&code='+encodeURIComponent(code));
  if(epoch!==detailEpoch)return;
  root.replaceChildren(node('h3','观测档案 · BTS T-100'));
  const month=data.monthObservation;
  if(!month){
   root.append(node('p','该代码在最近观测月 '+data.month+' 没有匹配行。覆盖月份 '+data.coveredMonths.length+' / '+data.totalMonths+'。缺失月份只是数据集缺口，不代表没有运营。','muted'));
   return;
  }
  const identity=data.identity;
  const identityText=identity?({resolved:'身份已匹配 '+identity.canonicalId,ambiguous:'身份存在多个候选',unmapped:'身份未匹配（unmapped）'}[identity.status]||identity.status):'身份未查询';
  const metrics=node('div',undefined,'metrics');
  for(const [label,value] of [['观测航段',numberText(month.observations)],['执行班次',numberText(month.departuresPerformed)],['座位',numberText(month.seats)],['旅客',numberText(month.passengers)],['载运率',percent(month.loadFactor)]]){
   const d=node('div',undefined,'metric');d.append(node('span',label),node('strong',value));metrics.append(d);
  }
  root.append(metrics);
  const span=data.earliestMonth===data.latestMonth?data.earliestMonth:data.earliestMonth+' 至 '+data.latestMonth;
  root.append(node('p',data.month+' · '+identityText+' · 覆盖 '+data.coveredMonths.length+' / '+data.totalMonths+' 个观测月（'+span+'）。观测值不是当前班表、票价或可订状态。','muted'));
  if(data.groups.rows.length){
   const byLabel=data.groups.by==='route'?'航线':data.groups.by==='carrier'?'承运人':'对端机场';
   const table=node('table'),caption=node('caption','按'+byLabel+'汇总 · 仅展示前 '+data.groups.rows.length+' 项（共 '+numberText(data.groups.total)+' 项）');
   const head=node('tr');for(const label of ['对象','观测','执行班次','载运率','份额']){const th=node('th',label);th.scope='col';head.append(th)}
   const thead=node('thead');thead.append(head);
   const body=node('tbody');
   for(const group of data.groups.rows){
    const tr=node('tr');
    tr.append(node('td',group.label),node('td',numberText(group.observations)),node('td',numberText(group.departuresPerformed)),node('td',percent(group.loadFactor)),node('td',percent(group.share)));
    body.append(tr);
   }
   table.append(caption,thead,body);
   const scroll=node('div',undefined,'table-scroll');scroll.append(table);root.append(scroll);
  }
 }catch(error){
  if(epoch!==detailEpoch)return;
  root.replaceChildren(node('h3','观测档案 · BTS T-100'),node('p','观测数据不可用：'+error.message,'muted'));
 }
}
async function loadAircraftIntelligence(code,root,epoch){
 root.append(node('h3','机型情报 · 观测与家族'),node('p','正在读取机型观测…','muted'));
 try{
  const data=await api('intelligence/aircraft?code='+encodeURIComponent(code));
  if(epoch!==detailEpoch)return;
  root.replaceChildren(node('h3','机型情报 · 观测与家族'));
  const summary=data.summary;
  if(!summary.observations){
   root.append(node('p',data.month+' 没有该机型的匹配观测行。家族中仍有其他型号被观测到。','muted'));
  }else{
   const metrics=node('div',undefined,'metrics');
   for(const [label,value] of [['可用座英里',compactNumber(summary.availableSeatMiles)],['旅客英里',compactNumber(summary.passengerMiles)],['平均航段',numberText(Math.round(summary.averageStageMiles))+' mi'],['运营人',numberText(data.operators.total)],['航线',numberText(data.routes.total)]]){
    const d=node('div',undefined,'metric');d.append(node('span',label),node('strong',value));metrics.append(d);
   }
   root.append(metrics);
  }
  const variant=data.taxonomy?.variant;
  root.append(node('p',(variant?data.code+' · '+variant.name+' · '+variant.manufacturer+' 家族 '+variant.family:data.code)+' · '+data.month+' · 覆盖 '+data.coveredMonths.length+' / '+data.totalMonths+' 个观测月。可用座英里按报告座位 × 航段英里计算，是历史报告值。','muted'));
  const tables=node('div',undefined,'two');
  const operatorTable=node('table'),operatorCaption=node('caption','运营人 · 按执行班次排序');
  const operatorHead=node('tr');for(const label of ['运营人','观测','执行班次','载运率','份额']){const th=node('th',label);th.scope='col';operatorHead.append(th)}
  const operatorThead=node('thead');operatorThead.append(operatorHead);
  const operatorBody=node('tbody');
  for(const item of data.operators.rows.slice(0,6)){
   const tr=node('tr');tr.append(node('td',item.label),node('td',numberText(item.observations)),node('td',numberText(item.departuresPerformed)),node('td',percent(item.loadFactor)),node('td',percent(item.share)));operatorBody.append(tr);
  }
  operatorTable.append(operatorCaption,operatorThead,operatorBody);
  const familyTable=node('table'),familyCaption=node('caption','同家族型号 · 本月观测');
  const familyHead=node('tr');for(const label of ['型号','观测','执行班次','载运率','份额']){const th=node('th',label);th.scope='col';familyHead.append(th)}
  const familyThead=node('thead');familyThead.append(familyHead);
  const familyBody=node('tbody');
  for(const item of data.family.rows){
   const tr=node('tr');tr.append(node('td',item.key),node('td',numberText(item.observations)),node('td',numberText(item.departuresPerformed)),node('td',percent(item.loadFactor)),node('td',percent(item.share)));familyBody.append(tr);
  }
  familyTable.append(familyCaption,familyThead,familyBody);
  const operatorScroll=node('div',undefined,'table-scroll');operatorScroll.append(operatorTable);
  const familyScroll=node('div',undefined,'table-scroll');familyScroll.append(familyTable);
  tables.append(operatorScroll,familyScroll);
  root.append(tables);
  root.append(node('p','未映射的 BTS 机型行不归入任何型号；缺失月份只是数据集缺口。机型目录是维护中的图鉴，不是实时机队登记。','muted'));
 }catch(error){
  if(epoch!==detailEpoch)return;
  root.replaceChildren(node('h3','机型情报 · 观测与家族'),node('p','机型情报暂不可用：'+error.message,'muted'));
 }
}
async function loadAirlineIntelligence(code,root,epoch){
 root.append(node('h3','航司情报 · 网络与机型'),node('p','正在读取航司观测…','muted'));
 try{
  const data=await api('intelligence/airline?code='+encodeURIComponent(code));
  if(epoch!==detailEpoch)return;
  root.replaceChildren(node('h3','航司情报 · 网络与机型'));
  const summary=data.summary;
  if(!summary.observations){
   root.append(node('p',data.month+' 没有该承运人的匹配观测行。缺失月份只是数据集缺口，不代表没有运营。','muted'));
   return;
  }
  const metrics=node('div',undefined,'metrics');
  for(const [label,value] of [['可用座英里',compactNumber(summary.availableSeatMiles)],['旅客英里',compactNumber(summary.passengerMiles)],['平均航段',numberText(Math.round(summary.averageStageMiles))+' mi'],['机场',numberText(data.airports.total)],['机型',numberText(data.types.total)]]){
   const d=node('div',undefined,'metric');d.append(node('span',label),node('strong',value));metrics.append(d);
  }
  root.append(metrics);
  const identity=data.identity,identityText=identity?({resolved:'身份已匹配 '+identity.canonicalId,ambiguous:'身份存在多个候选',unmapped:'身份未匹配（unmapped）'}[identity.status]||identity.status):'身份未查询';
  root.append(node('p',data.month+' · '+identityText+' · 覆盖 '+data.coveredMonths.length+' / '+data.totalMonths+' 个观测月。承运人代码为 BTS 报告代码，观测值不是当前航线网络、班表或票价。','muted'));
  const tables=node('div',undefined,'two');
  const typeTable=node('table'),typeCaption=node('caption','机型 · 按执行班次排序');
  const typeHead=node('tr');for(const label of ['机型','观测','执行班次','载运率','份额']){const th=node('th',label);th.scope='col';typeHead.append(th)}
  const typeThead=node('thead');typeThead.append(typeHead);
  const typeBody=node('tbody');
  for(const item of data.types.rows.slice(0,6)){
   const tr=node('tr');tr.append(node('td',item.label||item.key),node('td',numberText(item.observations)),node('td',numberText(item.departuresPerformed)),node('td',percent(item.loadFactor)),node('td',percent(item.share)));typeBody.append(tr);
  }
  typeTable.append(typeCaption,typeThead,typeBody);
  const routeTable=node('table'),routeCaption=node('caption','航线 · 按执行班次排序');
  const routeHead=node('tr');for(const label of ['航线','执行班次','载运率','份额']){const th=node('th',label);th.scope='col';routeHead.append(th)}
  const routeThead=node('thead');routeThead.append(routeHead);
  const routeBody=node('tbody');
  for(const item of data.routes.rows.slice(0,6)){
   const tr=node('tr');tr.append(node('td',item.label),node('td',numberText(item.departuresPerformed)),node('td',percent(item.loadFactor)),node('td',percent(item.share)));routeBody.append(tr);
  }
  routeTable.append(routeCaption,routeThead,routeBody);
  const typeScroll=node('div',undefined,'table-scroll');typeScroll.append(typeTable);
  const routeScroll=node('div',undefined,'table-scroll');routeScroll.append(routeTable);
  tables.append(typeScroll,routeScroll);
  root.append(tables);
  root.append(node('p','未映射的 BTS 机型保留原始代码，不并入邻近型号；航司身份与观测代码属于不同代码空间。','muted'));
 }catch(error){
  if(epoch!==detailEpoch)return;
  root.replaceChildren(node('h3','航司情报 · 网络与机型'),node('p','航司情报暂不可用：'+error.message,'muted'));
 }
}
async function loadAirportIntelligence(code,root,epoch){
 root.append(node('h3','机场情报 · 承运人与对端'),node('p','正在读取机场观测…','muted'));
 try{
  const data=await api('intelligence/airport?code='+encodeURIComponent(code));
  if(epoch!==detailEpoch)return;
  root.replaceChildren(node('h3','机场情报 · 承运人与对端'));
  const summary=data.summary;
  if(!summary.observations){
   root.append(node('p',data.month+' 没有该机场的匹配观测行。缺失月份只是数据集缺口，不代表没有国际航线。','muted'));
   return;
  }
  const metrics=node('div',undefined,'metrics');
  for(const [label,value] of [['可用座英里',compactNumber(summary.availableSeatMiles)],['旅客英里',compactNumber(summary.passengerMiles)],['平均航段',numberText(Math.round(summary.averageStageMiles))+' mi'],['承运人',numberText(data.carriers.total)],['航线',numberText(data.routes.total)]]){
   const d=node('div',undefined,'metric');d.append(node('span',label),node('strong',value));metrics.append(d);
  }
  root.append(metrics);
  const identity=data.identity,identityText=identity?({resolved:'身份已匹配 '+identity.canonicalId,ambiguous:'身份存在多个候选',unmapped:'身份未匹配（unmapped）'}[identity.status]||identity.status):'身份未查询';
  root.append(node('p',data.month+' · '+identityText+' · 覆盖 '+data.coveredMonths.length+' / '+data.totalMonths+' 个观测月。双向航段各计一次，观测值不是当前班表、航站楼或票价。','muted'));
  const tables=node('div',undefined,'two');
  const carrierTable=node('table'),carrierCaption=node('caption','承运人 · 按执行班次排序');
  const carrierHead=node('tr');for(const label of ['承运人','观测','执行班次','载运率','份额']){const th=node('th',label);th.scope='col';carrierHead.append(th)}
  const carrierThead=node('thead');carrierThead.append(carrierHead);
  const carrierBody=node('tbody');
  for(const item of data.carriers.rows.slice(0,6)){
   const tr=node('tr');tr.append(node('td',item.label),node('td',numberText(item.observations)),node('td',numberText(item.departuresPerformed)),node('td',percent(item.loadFactor)),node('td',percent(item.share)));carrierBody.append(tr);
  }
  carrierTable.append(carrierCaption,carrierThead,carrierBody);
  const destinationTable=node('table'),destinationCaption=node('caption','对端机场 · 按执行班次排序');
  const destinationHead=node('tr');for(const label of ['对端机场','观测','执行班次','载运率','份额']){const th=node('th',label);th.scope='col';destinationHead.append(th)}
  const destinationThead=node('thead');destinationThead.append(destinationHead);
  const destinationBody=node('tbody');
  for(const item of data.destinations.rows.slice(0,6)){
   const tr=node('tr');tr.append(node('td',item.label),node('td',numberText(item.observations)),node('td',numberText(item.departuresPerformed)),node('td',percent(item.loadFactor)),node('td',percent(item.share)));destinationBody.append(tr);
  }
  destinationTable.append(destinationCaption,destinationThead,destinationBody);
  const carrierScroll=node('div',undefined,'table-scroll');carrierScroll.append(carrierTable);
  const destinationScroll=node('div',undefined,'table-scroll');destinationScroll.append(destinationTable);
  tables.append(carrierScroll,destinationScroll);
  root.append(tables);
  root.append(node('p','机场统计按航段去重，每条航段只计一次；承运人与机场代码属于观测代码空间，身份匹配只作为上下文。','muted'));
 }catch(error){
  if(epoch!==detailEpoch)return;
  root.replaceChildren(node('h3','机场情报 · 承运人与对端'),node('p','机场情报暂不可用：'+error.message,'muted'));
 }
}
const compactNumber=value=>value==null?'—':new Intl.NumberFormat(APP_LOCALE,{notation:'compact',maximumFractionDigits:1}).format(value);
let detailEpoch=0;
const KIND_LABELS={airport:'AIRPORT',aircraft:'AIRCRAFT',airline:'AIRLINE'};
async function detail(kind,code){
 // A passenger-library row is addressed by its Wikidata id and by nothing else.
 if(/^Q\d+$/.test(code)){await loadLibrary();const row=libraryEntity(kind,code);if(row)return libraryDetail(kind,row)}
 const epoch=++detailEpoch;
 const back=link('返回机库','#/hangar');back.prepend(icon('arrow-left','glyph-lead'));const root=$('entity-detail');root.replaceChildren(back);
 const entity=await resolveEntity(kind,code);
 if(epoch!==detailEpoch)return;
 if(!entity){root.append(node('h2','未找到该条目'));return}
 // A deep link reaches the detail page without passing the Hangar, so the
 // artwork pack is read here too. A missing pack only changes the picture.
 if(assetManifestState().state==='idle'){await loadAssetManifest();if(epoch!==detailEpoch)return}
 const ledgerOnly=entity.tier==='ledger';
 const library=entity.tier==='catalogue'||ledgerOnly;
 root.append(node('p',KIND_LABELS[kind]||kind,'eyebrow'),node('h2',entity.name===entity.code?entity.code:entity.code+' · '+entity.name));

 const flights=state().flights;
 const index=experienceIndex(flights);
 // An airline is judged against the airline registry exactly as the Hangar
 // wall judges it: the same dimension, the same counted / reason sentence,
 // never a second rule.
 const brand=airlineDimension()==='marketing';
 const airlineStates=kind==='airline'?collect(flights,activeAirlineRegistry(airlineDimension())).states:null;
 const stateRow=kind==='aircraft'?collection(flights).states.find(row=>row.code===entity.code)
  :kind==='airline'?airlineStates.find(row=>row.code===entity.code)
  :airportStates(flights,window.aerionAirports).find(row=>row.code===entity.code);
 // One predicate decides the picture, the same one the Hangar uses: a
 // confirmed leg lights the plate. A library entry the registry does not know
 // is lit by its own experience, and an entity the registry does not count is
 // lit by the leg that carried it.
 const experience=kind==='airline'?airlineExperience(index,entity.code,airlineStates,{brand}):stateRow?null:experienceFor(index,kind,entity.code,null);
 const shown=stateRow?shownState(stateRow):null;
 const lit=stateRow?isLit(shown):isLit(experience.badge);
 // Artwork is its own concept: a missing mark never hides an entity and never
 // blocks a collection.
 const asset=assetFor(kind,entity.code);
 const artwork=node('section',undefined,'artwork');
 artwork.append(exhibitPlate(kind,entity,lit),node('p',asset.state==='ready'?'素材来源：'+asset.attribution+' · '+asset.licence:'素材待补：'+asset.reason+'。缺失素材不会隐藏条目，也不影响收藏。','muted'));
 root.append(artwork);

 // One sentence per state, with no word said twice: a flown type is a count,
 // an uncounted one carries the reason it stays out of the figure.
 const stateText=kind==='airline'?experience.text:stateRow
  ?'收藏状态：'+(stateRow.state==='excluded'
   ?(shown==='flown'?'已飞 '+stateRow.legs+' 次 · 不计入完成度':'不计入完成度')+(stateRow.reason?'：'+datasetCopy(stateRow.reason):'')
   :shown==='flown'?'已飞 '+stateRow.legs+' 次'
   :shown==='pending'?'待确认 '+stateRow.pendingLegs+' 段，确认后解锁'
   :STATE_LABELS[shown]||shown)
  :experience.badge!=='missing'?'收藏状态：'+experience.text
  :library?'收藏状态：不在当前机库范围内':'收藏状态：未知';
 // A date, never a version label: the cutoff comes from the source manifests
 // through the registry that is actually active.
 const cutoff=entity.registry?.freshness?.date||(kind==='airport'?airportRegistry(window.aerionAirports).freshness.date:'');
 root.append(node('p',stateText+(cutoff?' · 数据截止 '+cutoff:''),'muted'));

 if(kind==='airport'){
  root.append(node('p',(entity.country||'—')+' · '+entity.lat.toFixed(3)+', '+entity.lon.toFixed(3)),node('p','来源：OurAirports 数据快照。机场运营与航班信息需另行核验。'),link('查阅开放数据','https://ourairports.com/data/','arrow-up-right'));
  const intel=node('section',undefined,'observed-block');
  root.append(intel);
  loadAirportIntelligence(entity.code,intel,epoch);
 }
 if(kind==='aircraft'){
  root.append(node('p',entity.manufacturer+' / '+entity.family+(entity.maxSeats?' · 最大取证座位 '+entity.maxSeats:''),'muted'),node('h3','同家族型号'));
  const family=node('div',undefined,'tools');
  for(const other of entity.registry.entities)if(other.manufacturer===entity.manufacturer&&other.family===entity.family)family.append(link(other.name,'#/detail/aircraft/'+other.code));
  root.append(family,node('p','型号分类为人工维护目录；座位数、航程和实际执飞请核验运营方资料。','muted'));
  const intel=node('section',undefined,'observed-block');
  root.append(intel);
  loadAircraftIntelligence(entity.code,intel,epoch);
 }
 if(kind==='airline'){
  root.append(node('p',[entity.country,entity.icao?'ICAO '+entity.icao:''].filter(Boolean).join(' · '),'muted'));
  // A carrier that ceased operating stays collectable: the sentence says what
  // happened, and the basis and the sources are printed beside it.
  if(entity.lifecycle?.status==='ceased'){
   const hosts=entity.lifecycle.sources.map(url=>{try{return new URL(url).hostname}catch{return url}});
   root.append(node('p',lifecycleSentence(entity.lifecycle)+'；历史航段仍可点亮','muted'),node('p','依据：'+entity.lifecycle.basis+' · 来源：'+hosts.join('、'),'muted'));
  }
  if(library)root.append(node('p',ledgerOnly?'这个代码只出现在你的档案里：素材目录与机库都不认识它，状态以你的航段为准。':'素材目录条目：产品能够命名并展示这家航司的标志，但它不在当前机库范围内；目录不证明它当前在营，也不进入任何完成度。','muted'));
  if(!library){
   const intel=node('section',undefined,'observed-block');
   root.append(intel);
   loadAirlineIntelligence(entity.code,intel,epoch);
  }
 }
 if(entity.evidence){
  const e=entity.evidence;
  root.append(node('h3','观测证据'),node('p','数据集 '+e.datasetId+' '+e.datasetVersion+' · 执行班次 '+numberText(e.departures)+' · 座位 '+numberText(e.seats)+' · 平均每班 '+e.averageSeats+' 座 · '+e.months+' 个月（'+e.firstMonth+' 至 '+e.lastMonth+'）。观测是过去月份的执行记录，不是当前班表。','muted'));
 }
 const history=flights.filter(f=>matchesEntity(f,kind,entity.code)).sort((a,b)=>b.date.localeCompare(a.date));
 root.append(node('h3',(kind==='airline'?'相关航段':'我的经历')+' · '+history.length));
 for(const f of history){
  const line=node('p');line.append(f.date+' · '+f.from+' → '+f.to+' ',flightBadge(f.status));
  const legs=[];
  if(kind==='airline'){if(f.marketingCarrier)legs.push('营销 '+f.marketingCarrier);if(f.operatingCarrier&&f.operatingCarrier!==f.marketingCarrier)legs.push('实际承运 '+f.operatingCarrier)}
  if(f.aircraftActual)legs.push('实际 '+f.aircraftActual);
  if(equipmentChanged(f))legs.push('计划 '+f.aircraftPlanned+' → 实际 '+f.aircraftActual);
  if(f.cabin)legs.push('舱位 '+f.cabin);
  if(legs.length)line.append(' · '+legs.join(' · '));
  root.append(line);
 }
 if(!history.length)root.append(node('p','尚无相关飞行记录。将它纳入下一次探索。'));
 // The way to say that this entry is stale or wrong, with the cutoff of the
 // data the traveller was looking at. Nothing is uploaded from the page.
 root.append(reportBlock({kind,code:entity.code,name:entity.name,asOf:cutoff,tier:ledgerOnly?'仅见于档案':library?'素材目录':entity.registry?.complete?'证据包':'精选核心'}));
 if(library){
  // A library entry has no observation to load, and saying so is the point:
  // the mark is an identity, never evidence of current service.
  const block=node('section',undefined,'observed-block');
  block.append(node('h3','观测证据'),node('p',ledgerOnly?'没有观测证据：这个代码不在素材目录与机库范围内，证据包里也没有它的记录。':'没有观测证据：这家航司不在当前机库范围内，证据包里也没有它的记录。','muted'));
  root.append(block);
 }else{
  const observed=node('section',undefined,'observed-block');
  root.append(observed);
  loadDetailObserved(kind,entity.code,observed,epoch);
 }
 // One hand-off path for every surface: the goal is written into the research
 // form, and the traveller still creates the task.
 const begin=link('带着这个兴趣开始探索','#/research','arrow-right');
 begin.onclick=event=>{
  if(!['airport','aircraft','airline'].includes(kind))return;
  if(prefillResearch({kind,code:entity.code,name:entity.name}))event.preventDefault();
 };
 root.append(begin);
}
// The passenger library's page. A code is a reference here, never an address:
// 765 of the pack's 1,064 IATA codes are claimed by more than one airline, so a
// row lights only when one of its codes addresses it and nothing else.
const whyUnlit=(kind,row)=>kind==='airline'?'它的代码被多家航司共用，无法凭代码确定这一家':{ambiguous:'候选代号被多个机型共用',unverified:'候选代号未经产品目录核对',none:'库中没有它的代号'}[row.designatorState];
async function libraryDetail(kind,row){
 const epoch=++detailEpoch;
 const back=link('返回机库','#/hangar');back.prepend(icon('arrow-left','glyph-lead'));const root=$('entity-detail');root.replaceChildren(back);
 if(assetManifestState().state==='idle'){await loadAssetManifest();if(epoch!==detailEpoch)return}
 const flights=state().flights,index=experienceIndex(flights);
 const codes=libraryAddresses(kind,row);
 const code=codes.find(c=>index[kind].has(c))||codes[0];
 const experience=code?(kind==='airline'?airlineExperience(index,code,collect(flights,activeAirlineRegistry(airlineDimension())).states,{brand:airlineDimension()==='marketing'}):experienceFor(index,'aircraft',code,collection(flights).states)):null;
 const lit=experience?isLit(experience.badge):false;
 // Codes the ledger knows that this row carries but that do not address it: the
 // archive touched the code, and the library cannot say it was this row.
 const touched=(kind==='airline'?[...row.iata,...row.icao]:row.designators).filter(c=>!codes.includes(c)&&index[kind].has(c));
 const lib=libraryState(),label=libraryLabel(row);
 root.append(node('p',(KIND_LABELS[kind]||kind)+' · 客运库','eyebrow'),node('h2',label));
 const artwork=node('section',undefined,'artwork');
 if(code){
  const asset=assetFor(kind,code);
  artwork.append(exhibitPlate(kind,{code,name:label},lit),node('p',asset.state==='ready'?'素材来源：'+asset.attribution+' · '+asset.licence:'素材待补：'+asset.reason+'。缺失素材不会隐藏条目，也不影响收藏。','muted'));
 }else artwork.append(node('p','素材待补：这个条目没有可单独寻址的代码，无法对应素材。缺失素材不会隐藏条目，也不影响收藏。','muted'));
 root.append(artwork);
 const facts=kind==='aircraft'
  ?[row.makers?.length?row.makers.join('、'):'',row.designator?'代号 '+row.designator+'（产品目录已核对）':'代号未发布：'+whyUnlit(kind,row),row.aliases?.en?.length?'别名 '+row.aliases.en.join('、'):'']
  :['IATA '+row.iata.join('、')+(row.icao.length?' · ICAO '+row.icao.join('、'):''),row.countries?.length?'国家/地区 '+row.countries.map(c=>c.label).join('、'):'',row.dissolved?'已停运 '+row.dissolved:''];
 root.append(node('p',facts.filter(Boolean).join(' · '),'muted'));
 const stateText=lit?'收藏状态：'+experience.text
  :touched.length?'收藏状态：未点亮 · 你的档案里有 '+touched.join('、')+' 的航段，但客运库不能凭这个代码确定是这一条（'+whyUnlit(kind,row)+'）。'
  :experience?'收藏状态：'+experience.text:'收藏状态：未点亮 · '+whyUnlit(kind,row);
 root.append(node('p',stateText+' · 检索于 '+lib.retrievedAt,'muted'));
 root.append(node('p','客运库是身份层：它说明这个条目是什么，不进入任何完成度，也不证明它当前在营。来源：'+lib.sourceUrl+' · '+lib.licence+' · 检索于 '+lib.retrievedAt+' · 规则 '+lib.rule,'muted'));
 if(code){
  const twin=await resolveEntity(kind,code);
  if(epoch!==detailEpoch)return;
  if(twin)root.append(link('按代码查看 '+code,'#/detail/'+kind+'/'+encodeURIComponent(code),'arrow-right'));
 }
 root.append(reportBlock({kind,code:row.id,name:label,asOf:lib.retrievedAt,tier:'客运库'}));
}
const statusNames={queued:'排队中',running:'研究中',ready:'待你审核',selected:'已选候选',reviewed:'已复盘',failed:'执行失败',cancelled:'已取消',no_covered_path:'无覆盖路径',budget_exhausted:'预算耗尽'};
const runStatusNames={running:'运行中',ready:'已完成',failed:'失败',retry_wait:'等待重试',discarded:'已丢弃',cancelled:'已取消',budget_exhausted:'预算耗尽',no_covered_path:'无覆盖路径'};
const triggerNames={manual:'手动',schedule:'周期'};
const failureLabels={timeout:'执行超时',lease_expired:'租约过期',internal:'内部错误',mission:'任务定义错误',approval:'缺少审批',tool_budget:'工具预算耗尽'};
const eventNames={'run.started':'运行开始',tool:'工具调用','run.completed':'运行完成','run.failed':'运行失败','run.retry':'等待重试','run.expired':'租约过期','run.discarded':'迟到写入被拒绝','research.enqueued':'任务入队','research.cancelled':'任务取消','research.retried':'手动重试','schedule.enabled':'启用周期','schedule.disabled':'暂停周期','schedule.paused':'自动暂停'};
function intervalText(seconds){
 if(seconds===21600)return '每 6 小时';
 if(seconds===43200)return '每 12 小时';
 if(seconds===86400)return '每天';
 return seconds?'每 '+formatNumber(seconds)+' 秒':'';
}
function eventText(event){
 const data=event.payload||{};
 if(event.kind==='tool')return (data.tool||'工具')+(data.ok===false?' 失败：'+(data.error||'')+(data.outcome?' · '+data.outcome:''):' · '+(data.outcome||'完成'));
 if(event.kind==='run.started')return (triggerNames[data.trigger]||data.trigger||'运行')+' · 第 '+numberText(data.attempt||1)+' 次'+(data.resumed?' · 从检查点恢复':'');
 if(event.kind==='run.retry')return (failureLabels[data.failureKind]||data.failureKind||'失败')+' · '+numberText(data.retryInSeconds||0)+' 秒后重试';
 if(event.kind==='run.completed')return data.nextRunAt?'下次运行 '+formatDateTime(data.nextRunAt):'已完成';
 if(event.kind==='run.failed')return (failureLabels[data.failureKind]||data.failureKind||'失败')+' · '+(data.error||'');
 if(event.kind==='run.expired')return '旧运行已过期，租约可由新运行接管';
 if(event.kind==='run.discarded')return 'fence 已递增，旧写入被拒绝';
 if(event.kind.startsWith('schedule.'))return data.intervalSeconds?intervalText(data.intervalSeconds):(data.reason||'');
 return Object.keys(data).length?JSON.stringify(data):'—';
}
function renderRuntime(job,root){
 const schedule=job.schedule||{};
 const scheduleLine=node('p',['周期研究',schedule.enabled?intervalText(schedule.intervalSeconds):'未启用',schedule.nextRunAt?'下次运行 '+formatDateTime(schedule.nextRunAt):'',job.lastRunAt?'上次完成 '+formatDateTime(job.lastRunAt):''].filter(Boolean).join(' · '),'muted');
 root.append(scheduleLine);
 if(schedule.enabled)root.append(button('暂停周期',()=>mutate(job.id,{action:'schedule',enabled:false})));
 else if(['ready','failed','no_covered_path','budget_exhausted','cancelled'].includes(job.status)){
  const interval=schedule.intervalSeconds||86400;
  root.append(button('启用周期研究（' + intervalText(interval) + '）',()=>mutate(job.id,{action:'schedule',enabled:true,intervalSeconds:interval})));
 }
 if(job.failureKind)root.append(node('p','失败类型：'+(failureLabels[job.failureKind]||job.failureKind)+(job.maxAttempts?' · 尝试 '+job.attempts+' / '+job.maxAttempts:''),'muted'));
 if(job.runs?.length){
  const details=node('details'),summary=node('summary','运行历史 · '+numberText(job.runCount||job.runs.length)+' 次');
  const table=node('table'),head=node('tr');['运行','触发','尝试','状态','开始','工具','说明'].forEach(text=>head.append(node('th',text)));table.append(head);
  for(const run of job.runs){const tr=node('tr');tr.append(node('td',run.id.slice(0,8)),node('td',triggerNames[run.trigger]||run.trigger),node('td',numberText(run.attempt)),node('td',runStatusNames[run.status]||run.status),node('td',formatDateTime(run.started)),node('td',numberText(run.toolCalls)),node('td',[run.failureKind?failureLabels[run.failureKind]||run.failureKind:'',run.error||'',run.checkpointStage?'检查点 '+run.checkpointStage:''].filter(Boolean).join(' · ')||'—'));table.append(tr)}
  const scroll=node('div',undefined,'table-scroll');scroll.append(table);details.append(summary,scroll);root.append(details);
 }
 if(job.events?.length){
  const details=node('details'),summary=node('summary','执行事件 · 最近 '+numberText(Math.min(job.events.length,20))+' 条');
  const list=node('ol',undefined,'event-list');
  for(const event of job.events.slice(-20)){const item=node('li');item.append(node('span',eventNames[event.kind]||event.kind,'badge'),' ',node('span',formatDateTime(event.at),'muted'),' ',eventText(event));list.append(item)}
  details.append(summary,list);root.append(details);
 }
 if(job.approvals?.length){
  const details=node('details'),summary=node('summary','审批记录 · '+numberText(job.approvals.length)+' 条');
  const list=node('ul');for(const approval of job.approvals){list.append(node('li',(approval.approved?'已批准':'已拒绝')+' · '+approval.action+' · '+(approval.note||'无备注')+' · '+formatDateTime(approval.created)))}details.append(summary,list);root.append(details);
 }
}
async function loadResearch(){
 const epoch=++routeEpoch;
 try{
  jobs=await api('research');if(epoch!==routeEpoch)return;
  if(active&&jobs.some(j=>j.id===active)){
   const detail=await api('research/'+active);if(epoch!==routeEpoch)return;
   jobs=jobs.map(j=>j.id===active?detail:j);
  }
  $('service-state').textContent='研究任务已同步';renderJobs();overview()
 }
 catch(e){$('service-state').textContent=e.message;$('research-list').replaceChildren(node('p','重新连接后即可继续研究。','muted'))}
}
function renderJobs(){
 const root=$('research-list');root.replaceChildren(...jobs.map(j=>{
 const row=node('article',undefined,'research-card');
 row.append(node('span',statusNames[j.status]||j.status,'badge'),node('h3',j.title),node('p',j.request.origins.join(' / ')+' · '+j.request.maxKm+' km · '+formatDateTime(j.updated)));
 if(j.schedule?.enabled)row.append(node('span',['周期',intervalText(j.schedule.intervalSeconds),j.schedule.nextRunAt?'下次 '+formatDateTime(j.schedule.nextRunAt):''].filter(Boolean).join(' · '),'badge'));
 row.append(button('打开研究',async()=>{active=j.id;lastJob='';renderJob(await api('research/'+j.id))}));return row}));
 if(!jobs.length)root.append(node('p','还没有探索任务。选择出发地和体验目标，生成第一份研究底稿。'));
 if(active){const j=jobs.find(j=>j.id===active);if(j)renderJob(j)}
}
async function mutate(id,body){await api('research/'+id,body);await loadResearch()}
function renderObserved(observed,targets,root=$('research-detail')){
 if(!targets.variant&&!targets.airline)return;
 root.append(node('h3','目标运营证据 · 观测'));
 root.append(node('p','来源：BTS T-100 国际航段（美国运输统计局，公有领域）· 语义 OBSERVED · 月份 '+(observed.months.join('、')||'无')+'。观测是承运人报告的历史执行记录，不是当前班表、可订座位或机型承诺。','muted'));
 if(!observed.available){root.append(node('p','暂无历史航班数据，本任务只提供机场距离候选。','muted'));return}
 if(!observed.originsObserved)root.append(node('p','当前出发地不在观测覆盖内（BTS 只覆盖至少一端在美国的航段）；下列证据只来自美国航段，不能外推到其他出发地。','muted'));
 if(observed.adaptive&&observed.adaptive.enabled){
  const adaptive=observed.adaptive,attempts=adaptive.attempts||[],last=attempts[attempts.length-1]||{};
  const adaptiveLabels={target_evidence:adaptive.widened?'扩展窗口后命中目标证据':'近期窗口已命中目标证据',no_target_evidence:'扩大到全部月份后仍无目标证据',observation_unavailable:'观测数据集不可用',no_target:'未设置目标机型或航司'};
  root.append(node('p','自适应证据窗口：'+(adaptive.widened?'近期窗口无目标证据，已扩展到 '+numberText(last.months||0)+' 个月':'在 '+numberText(last.months||0)+' 个月窗口内完成检索')+'；停止原因：'+(adaptiveLabels[adaptive.stop]||adaptive.stop)+'。最多重试一次，不会无限扩大或逐行重试。','muted'));
 }
 if(observed.eligibility){
  const counts=observed.eligibility.counts||{},reasons=observed.eligibility.excludedReasons||{};
  root.append(node('p','客运资格过滤：合格 '+numberText(counts.eligible||0)+' 行，待核实 '+numberText(counts.needs_verification||0)+' 行，不合格 '+numberText(counts.ineligible||0)+' 行。'+((observed.eligibility.note)||''),'muted'));
  const entries=Object.entries(reasons);
  if(entries.length){const list=node('ul');entries.forEach(([reason,count])=>list.append(node('li',reason+'：'+numberText(count)+' 行')));root.append(node('p','排除原因（全货、零座位与非定期不计入默认候选）：','muted'),list)}
 }
 if(!observed.routes.length){root.append(node('p','在已覆盖的月份里没有匹配到目标机型 / 航司的观测航段。','muted'));return}
 const table=node('table'),head=node('tr');['承运人','航段','机型','观测月份','执行班次','座位','旅客'].forEach(t=>head.append(node('th',t)));table.append(head);
 for(const r of observed.routes){const tr=node('tr');tr.append(node('td',r.carrier),node('td',r.origin+' → '+r.destination),node('td',r.variantId||'未知机型'),node('td',r.months.join('、')),node('td',numberText(r.departuresPerformed)),node('td',numberText(r.seats)),node('td',numberText(r.passengers)));table.append(tr)}
 const scroll=node('div',undefined,'table-scroll');scroll.append(table);root.append(scroll);
 root.append(node('p','共 '+(observed.matchedRoutes??observed.routes.length)+' 条匹配航段，展示前 '+observed.routes.length+' 条。未识别机型保持原始代码语义，不做推断。','muted'));
}
const verdictLabels={eligible:'合格',needs_verification:'待核实',ineligible:'不合格'};
const checkLabels={satisfied:'满足',violated:'违反',unknown:'未知'};
const semanticsLabels={observed:'OBSERVED',scheduled:'SCHEDULED',announced:'ANNOUNCED',inferred:'INFERRED',unknown:'UNKNOWN'};
const planLabels={planned:'可执行',no_covered_path:'无覆盖路径',budget_exhausted:'预算耗尽'};
// Research phases are derived from the validated result — the plan the runtime
// compiled and the tool results it recorded. A step the plan never named stays
// "not planned": the tracker never invents progress, and a run that failed
// before a step shows that step as planned rather than done.
const PHASES=[
 ['plan','计划',['mission.plan']],
 ['coverage','覆盖',['coverage.read']],
 ['entity','实体与距离',['entity.resolve','airport.filter','distance.rank']],
 ['evidence','观测取证',['route.observed','route.scheduled','observation.match','observation.adapt']],
 ['rank','排序与核验',['candidate.rank','evidence.verify','ledger.read']],
];
const PHASE_STATE_LABELS={done:'已执行',planned:'已计划',skipped:'未计划'};
const WISH_STAMPS={achieved:'flown',pending:'pending',open:'missing'};
function agentPhases(agent){
 const exec=agent.executionStatus;
 const planned=new Set(exec.plan.steps.map(step=>step.tool));
 const results=new Map();
 for(const item of exec.toolResults)results.set(item.tool,item.outcome);
 return PHASES.map(([id,label,tools])=>{
  const executed=tools.filter(tool=>results.has(tool));
  const intended=tools.filter(tool=>planned.has(tool));
  const state=executed.length?'done':intended.length?'planned':'skipped';
  const detail=executed.length
   ?executed.map(tool=>tool+' · '+results.get(tool)).join('；')
   :intended.length?'计划里有这一步，这次运行没有留下结果':'这次计划没有这一步';
  return {id,label,state,detail};
 });
}
function renderPhases(agent,root){
 const section=node('section',undefined,'agent-phases');
 section.append(node('h3','研究阶段'));
 const list=node('ol',undefined,'phase-list');
 for(const phase of agentPhases(agent)){
  const item=node('li');item.dataset.state=phase.state;
  item.append(node('span',phase.label,'phase-name'),node('span',PHASE_STATE_LABELS[phase.state],'status phase-state'),node('span',phase.detail,'muted'));
  list.append(item);
 }
 section.append(list,node('p','阶段只由这次运行的计划与工具结果推导：计划里没有的步骤显示为未计划，不会补出进度。','muted'));
 root.append(section);
}
function renderBrief(agent,panel){
 panel.append(node('h3','航空简报'));
 const goalList=node('dl',undefined,'agent-facts');
 for(const [label,value] of [['研究目标',agent.brief.title],['出发地',agent.brief.origins.join(' / ')],['距离上限',agent.brief.maxKm+' km'],['目标机型',agent.brief.targetVariant||'不限'],['目标航司',agent.brief.targetAirline||'不限'],['目标舱位',WISH_CABIN_LABELS[agent.brief.cabin]||'不限']]){
  goalList.append(node('dt',label),node('dd',value));
 }
 panel.append(goalList);
 const archive=state();
 const targets=[['aircraft',agent.brief.targetVariant],['airline',agent.brief.targetAirline],['cabin',agent.brief.cabin]].filter(([,code])=>code);
 if(targets.length){
  panel.append(node('h4','目标与你的档案'));
  const list=node('ul',undefined,'brief-targets');
  for(const [kind,code] of targets){
   const derived=wishState({kind,code},archive.flights||[]);
   const item=node('li');
   item.append(node('span',(WISH_KIND_LABELS[kind]||kind)+' · '+code,'phase-name'),' ',node('span',WISH_STATE_LABELS[derived.state],'state state-'+(WISH_STAMPS[derived.state]||'missing')),' ',node('span',wishStateText(derived),'muted'));
   if(findWish(archive.wishes||[],kind,code))item.append(' ',node('span','已在心愿单','muted'));
   else item.append(' ',button('加入心愿单',()=>addWish({kind,code})));
   list.append(item);
  }
  panel.append(list);
 }
 panel.append(node('h4','这次研究不会回答什么'));
 const limits=node('ul');
 for(const text of ['当前航班、可订座位与票价：本地没有数据源，Agent 不推断。','舱位产品：观测数据不含客舱，舱位只能由你的档案确认。','观测证据是承运人报告的历史月份（OBSERVED），不是当前班表。'])limits.append(node('li',text));
 panel.append(limits);
 panel.append(node('h4','数据覆盖'),node('p',(agent.executionStatus.coverage||[]).map(c=>capabilityLabels[c]||c).join('、')||'无','muted'));
}
function statusBadge(status,labels){return node('span',labels[status]||status,'status check-'+status)}
function evidenceBadge(badge){const value=badge?.status||'not_covered';return node('span',badge?.label||'未覆盖','status evidence-'+value)}
function claimValue(value){return typeof value==='object'&&value!==null?JSON.stringify(value):String(value??'—')}
function renderAgentResult(job,agent){
 const root=$('research-detail');
 const exec=agent.executionStatus;
 root.append(node('p','AGENT RESULT · v'+agent.schemaVersion,'eyebrow'),node('p',agent.summary));
 root.append(node('p','状态：'+(statusNames[exec.state]||exec.state)+' · 计划：'+(planLabels[exec.planStatus]||exec.planStatus)+' · 工具调用 '+exec.toolCalls+' 次 · 已覆盖 '+((exec.coverage||[]).map(c=>capabilityLabels[c]||c).join('、')||'无'),'muted'));
 const tabs=[['brief','航空简报'],['plan','计划'],['candidates','候选'],['constraints','约束'],['evidence','证据'],['unresolved','未决'],['layers','地图图层']];
 const panels=new Map(),buttons=new Map();
 const select=key=>{
  panels.forEach((panel,name)=>{panel.hidden=name!==key});
  buttons.forEach((button,name)=>{button.setAttribute('aria-selected',name===key?'true':'false');button.className=name===key?'':'secondary'});
 };
 const bar=node('div',undefined,'agent-tabs');bar.setAttribute('role','tablist');bar.setAttribute('aria-label','研究结果视图');
 for(const [key,label] of tabs){const button=node('button',label,'secondary');button.type='button';button.setAttribute('role','tab');button.onclick=()=>select(key);buttons.set(key,button);bar.append(button)}
 const body=node('div',undefined,'agent-body');
 for(const [key] of tabs){const panel=node('section',undefined,'agent-panel');panel.dataset.tab=key;panels.set(key,panel);body.append(panel)}
 renderPhases(agent,root);
 root.append(bar,body);

 renderBrief(agent,panels.get('brief'));

 const planPanel=panels.get('plan');
 const briefList=node('dl',undefined,'agent-facts');
 for(const [label,value] of [['出发地',agent.brief.origins.join(' / ')],['距离上限',agent.brief.maxKm+' km'],['目标机型',agent.brief.targetVariant||'不限'],['目标航司',agent.brief.targetAirline||'不限'],['目标舱位',agent.brief.cabin||'不限'],['研究约束',agent.brief.notes||'无']]){
  briefList.append(node('dt',label),node('dd',value));
 }
 planPanel.append(node('h3','研究简报'),briefList,node('h3','计划步骤'));
 const planSteps=node('ol');for(const step of exec.plan.steps){planSteps.append(node('li',step.tool+' — '+step.reason))}planPanel.append(planSteps);
 if(exec.plan.reasons.length)planPanel.append(node('p','未满足条件：'+exec.plan.reasons.join('；'),'muted'));
 planPanel.append(node('h3','工具调用结果'));
 const results=node('ol');for(const item of exec.toolResults){results.append(node('li',item.tool+' — '+item.outcome))}planPanel.append(results);

 const candidatesPanel=panels.get('candidates');
 candidatesPanel.append(node('h3','候选比较'),node('p','候选来自机场与已存观测。当前航班、票价与舱位产品仍未核实；舱位只能由你的档案确认。','muted'));
 const table=node('table'),head=node('tr');['机场','出发地','估算距离','证据','约束','资格','操作'].forEach(text=>head.append(node('th',text)));table.append(head);
 for(const candidate of agent.candidates){
  const tr=node('tr'),airport=node('td');airport.append(link(candidate.code+' · '+candidate.name,'#/detail/airport/'+candidate.code),node('small',candidate.reason));
  const evidence=node('td');evidence.append(evidenceBadge(candidate.evidenceBadge));
  if(candidate.observed){evidence.append(node('small',(candidate.observed.targetSegments?'目标匹配 '+candidate.observed.targetSegments+' 段':'观测 '+candidate.observed.segments+' 段')+(candidate.observed.months?.length?' · '+candidate.observed.months.join('、'):'')))}
  else evidence.append(node('small','没有已存观测','muted'));
  const evidenceLinks=node('div',undefined,'claim-links');
  for(const claim of candidate.claims||[]){const jump=node('button','证据','secondary');jump.type='button';jump.onclick=()=>{select('evidence');document.getElementById('claim-'+claim.id)?.scrollIntoView({block:'center'})};evidenceLinks.append(jump)}
  if(evidenceLinks.childElementCount)evidence.append(evidenceLinks);
  const constraintCell=node('td');
  for(const check of candidate.constraints||[]){const row=node('div',undefined,'check-row');row.append(statusBadge(check.status,checkLabels),node('span',check.kind));constraintCell.append(row)}
  const verdictCell=node('td');verdictCell.append(node('span',verdictLabels[candidate.verdict.verdict]||candidate.verdict.verdict,'status verdict-'+candidate.verdict.verdict));
  if(candidate.verdict.reasons?.length)verdictCell.append(node('small',candidate.verdict.reasons.join('；')));
  const action=node('td');const pick=button(job.selected===candidate.code?'已选定':'选择候选',()=>mutate(job.id,{action:'select',airport:candidate.code}));
  pick.disabled=!candidate.selectable||!['ready','selected'].includes(exec.state);
  if(!candidate.selectable)pick.title=candidate.verdict.verdict==='needs_verification'?'存在未知硬约束，补齐证据后才能选定':'硬约束不满足';
  action.append(pick);
  tr.append(airport,node('td',candidate.origin),node('td',candidate.km+' km'),evidence,constraintCell,verdictCell,action);table.append(tr);
 }
 const scroll=node('div',undefined,'table-scroll');scroll.append(table);candidatesPanel.append(scroll);
 if(!agent.candidates.length)candidatesPanel.append(node('p','当前条件下没有候选，请扩大距离或更换出发地。','muted'));
 candidatesPanel.append(node('h3','建议操作'));
 const actionBar=node('div',undefined,'tools');
 for(const suggestion of agent.suggestedActions){
  const run=()=>{if(suggestion.kind==='select')mutate(job.id,{action:'select',airport:suggestion.candidateId});else if(suggestion.kind==='research'){select('candidates');notice('先补齐该候选的机型与航司证据，再决定是否选定')}else if(suggestion.kind==='edit'){$('research-form')?.elements.title?.focus()}else notice('该候选已从默认候选中排除')};
  actionBar.append(button(suggestion.label,run));
 }
 candidatesPanel.append(actionBar);

 const constraintsPanel=panels.get('constraints');
 constraintsPanel.append(node('h3','约束检查'),node('p','unknown 与 violated 是不同状态：未知表示缺少证据，违反表示已有证据不支持该候选。','muted'));
 const byCandidate=new Map();for(const check of agent.constraintChecks){if(!byCandidate.has(check.candidateCode))byCandidate.set(check.candidateCode,[]);byCandidate.get(check.candidateCode).push(check)}
 const constraintTable=node('table'),constraintHead=node('tr');['候选','约束','状态','硬约束','说明'].forEach(text=>constraintHead.append(node('th',text)));constraintTable.append(constraintHead);
 for(const [code,checks] of byCandidate){for(const check of checks){const tr=node('tr');tr.append(node('td',code),node('td',check.kind),node('td',statusBadge(check.status,checkLabels)),node('td',check.hard?'是':'否'),node('td',check.reason||'—'));constraintTable.append(tr)}}
 const constraintScroll=node('div',undefined,'table-scroll');constraintScroll.append(constraintTable);constraintsPanel.append(constraintScroll);

 const evidencePanel=panels.get('evidence');
 const verified=agent.claims.filter(claim=>claim.verification?.status==='verified').length;
 evidencePanel.append(node('h3','证据声明'),node('p','共 '+agent.claims.length+' 条声明，'+verified+' 条由已存数据支持。其余为待核实、冲突或过期；系统不会把未知写成事实。','muted'));
 if(agent.claims.length){
  const claimTable=node('table'),claimHead=node('tr');['主体','谓词','值','声明状态','核验','核验说明'].forEach(text=>claimHead.append(node('th',text)));claimTable.append(claimHead);
  for(const claim of agent.claims){const tr=node('tr');tr.id='claim-'+claim.id;const verdictCell=node('td');verdictCell.append(node('span',claim.verdict,'status claim-'+claim.verdict));const verifyCell=node('td');verifyCell.append(node('span',claim.verification.status,'status verify-'+claim.verification.status));tr.append(node('td',claim.subject.kind+' · '+claim.subject.id),node('td',claim.predicate),node('td',claimValue(claim.value)),verdictCell,verifyCell,node('td',claim.verification.reason||'—'));claimTable.append(tr)}
  const claimScroll=node('div',undefined,'table-scroll');claimScroll.append(claimTable);evidencePanel.append(claimScroll);
 }else evidencePanel.append(node('p','这次运行没有可核验的声明。','muted'));
 renderObserved(agent.observations,{variant:agent.brief.targetVariant,airline:agent.brief.targetAirline},evidencePanel);

 const unresolvedPanel=panels.get('unresolved');
 unresolvedPanel.append(node('h3','未决问题'),node('p','这些问题没有可信来源回答，保持 Unknown，不用推测填补。','muted'));
 if(agent.unresolvedQuestions.length){const list=node('ul');for(const question of agent.unresolvedQuestions){const item=node('li',question.question);if(question.entityId)item.append(' ',node('code',question.entityId));list.append(item)}unresolvedPanel.append(list)}
 else unresolvedPanel.append(node('p','没有未解决实体或问题。','muted'));

 const layersPanel=panels.get('layers');
 layersPanel.append(node('h3','地图图层'),node('p','图层与下方列表来自同一份 mapLayers，不使用渲染端硬编码规则。','muted'));
 for(const layer of agent.mapLayers){
  layersPanel.append(node('h4',layer.label+' · '+(semanticsLabels[layer.semantics]||layer.semantics)));
  if(!layer.points.length){layersPanel.append(node('p',layer.emptyReason||'该图层没有点','muted'));continue}
  const layerList=node('ul',undefined,'layer-list');
  for(const point of layer.points){const item=node('li');item.append(node('strong',point.id),' ',point.label,' ',node('span',semanticsLabels[point.semantics]||point.semantics,'status semantics-'+point.semantics),' ',node('span',verdictLabels[point.verdict]||point.verdict,'status verdict-'+point.verdict));layerList.append(item)}
  layersPanel.append(layerList);
 }
 select('candidates');
}
function renderJob(job){
 const stamp=job.id+job.updated;if(stamp===lastJob)return;lastJob=stamp;
 const root=$('research-detail');root.replaceChildren();root.hidden=false;
 root.append(node('p','RESEARCH DOSSIER','eyebrow'),node('h2',job.title),node('p',statusNames[job.status]+' · 尝试 '+job.attempts+' 次'));
 const targets=job.request?.targets||{};
 if(targets.variant||targets.airline||targets.cabin){
  const parts=[];
  if(targets.variant)parts.push('机型 '+targets.variant);
  if(targets.airline)parts.push('航司 '+targets.airline);
  if(targets.cabin)parts.push('舱位 '+targets.cabin);
  root.append(node('p','体验目标：'+parts.join(' · ')+'（舱位只能由你的档案确认，观测数据不含客舱产品）','muted'));
 }
 if(job.request?.notes)root.append(node('p','研究约束：'+job.request.notes,'muted'));
 const actions=node('div',undefined,'tools');
 if(['queued','running','failed','no_covered_path','budget_exhausted'].includes(job.status))actions.append(button('取消任务',()=>mutate(job.id,{action:'cancel'})));
 if(['failed','cancelled','no_covered_path','budget_exhausted'].includes(job.status))actions.append(button('重试',()=>mutate(job.id,{action:'retry'})));
 actions.append(button('导出研究报告',()=>download('aerion-research-'+job.id+'.json',job)));root.append(actions);
 if(job.error)root.append(node('p','失败原因：'+(failureLabels[job.failureKind]?failureLabels[job.failureKind]+' · ':'')+job.error));
 renderRuntime(job,root);
 if(job.result){
 const agent=job.result.agentResult;
 if(agent){
  try{renderAgentResult(job,validateAgentResult(agent))}
  catch(error){const panel=node('div',undefined,'agent-error');panel.setAttribute('role','alert');panel.append(node('h3','结果契约校验失败'),node('p','这次运行的结果不符合 AgentResult v1，已整体拒绝渲染，避免展示半截错误信息。','muted'));const list=node('ul');(error.errors||[error.message]).slice(0,12).forEach(message=>list.append(node('li',message)));panel.append(list);root.append(panel);if(!(error instanceof AgentResultError))throw error}
 } else {
 if(job.result.plan){
  const plan=job.result.plan;
  root.append(node('h3','研究计划'));
  const planLabels={planned:'可执行',no_covered_path:'无覆盖路径',budget_exhausted:'预算耗尽'};
  root.append(node('p','计划状态：'+(planLabels[plan.status]||plan.status)+' · 工具预算 '+((job.result.policy||{}).maxToolCalls||'—')+' 次 · 数据覆盖 '+((plan.coverage||[]).join('、')||'无'),'muted'));
  if(plan.reasons?.length)root.append(node('p','未满足条件：'+plan.reasons.join('；'),'muted'));
  const planned=node('ol');plan.steps.forEach(s=>planned.append(node('li',s.tool+' — '+s.reason)));root.append(planned);
 }
 if(job.result.coverage){
  const caps=job.result.coverage.capabilities||[],regions=job.result.coverage.regions||[],covered=new Set();
  regions.forEach(r=>caps.forEach(c=>{if(r.cells?.[c]?.status==='covered')covered.add(c)}));
  root.append(node('p','数据覆盖：'+caps.map(c=>capabilityLabels[c]+'（'+(covered.has(c)?'可用':'不覆盖')+'）').join(' · '),'muted'));
 }
 root.append(node('h3','执行过程'));
 const steps=node('ol');job.result.steps.forEach(s=>steps.append(node('li',s.tool+' — '+s.outcome)));root.append(steps);
 root.append(node('h3','候选比较'),node('p','这些是基于机场和个人经历生成的研究候选。当前航班、票价与舱位产品仍未核实；观测证据只代表承运人报告过的历史月份。','muted'));
 const table=node('table'),head=node('tr');['机场','出发地','估算距离','观测证据 / 约束','操作'].forEach(t=>head.append(node('th',t)));table.append(head);
 for(const c of job.result.candidates){
  const tr=node('tr'),airport=node('td');
  airport.append(link(c.code+' · '+c.name,'#/detail/airport/'+c.code));
  const cell=node('td');
  if(c.observed){cell.append(node('strong',c.observed.targetSegments?('目标匹配 '+c.observed.targetSegments+' 段'):(c.observed.segments+' 段观测')));cell.append(node('small',c.observed.months.join('、')+(c.observed.carriers.length?' · '+c.observed.carriers.slice(0,3).join('、'):'')))}
  else cell.append(node('span','未覆盖','muted'));
  if(c.constraints){const violated=c.constraints.filter(x=>x.status==='violated'),unknown=c.constraints.filter(x=>x.status==='unknown');cell.append(node('small',[violated.length?'违反 '+violated.map(x=>x.kind).join('/'):'',unknown.length?'待核实 '+unknown.map(x=>x.kind).join('/'):'条件满足'].filter(Boolean).join(' · ')))}
  if(c.verdict)cell.append(node('small','资格：'+({eligible:'合格',needs_verification:'待核实',ineligible:'不合格'}[c.verdict.verdict]||c.verdict.verdict)))
  tr.append(airport,node('td',c.origin),node('td',c.km+' km'),cell);
  const td=node('td');td.append(button(job.selected===c.code?'已选定':'选择候选',()=>mutate(job.id,{action:'select',airport:c.code})));tr.append(td);table.append(tr);
 }
 const scroll=node('div',undefined,'table-scroll');scroll.append(table);root.append(scroll);
 if(!job.result.candidates.length)root.append(node('p','当前条件下没有候选，请扩大距离或更换出发地。'));
 if(job.result.claims?.length){
  const verified=job.result.claims.filter(c=>c.verification?.status==='verified').length;
  root.append(node('p','证据核验：'+verified+' / '+job.result.claims.length+' 条声明由已存数据支持；其余标记为待核实、冲突或过期，系统不会把未知写成事实。','muted'));
 }
 if(job.result.observed){
  const observed=job.result.observed;
  root.append(node('p','观测证据范围：'+observed.scope+'（月份 '+(observed.months.join('、')||'无')+'）。每行“观测证据”只表示该候选机场与出发地之间存在历史观测航段，不代表当前有航班。','muted'));
  if(observed.available)renderObserved(observed,targets);
  else root.append(node('p','暂无历史航班数据，本任务只提供机场距离候选。','muted'));
 }
 root.append(node('h3','资料与待核实项'),link('OurAirports 来源',job.result.source.source,'arrow-up-right'),node('p','数据快照：'+job.result.source.retrieved+' · SHA-256 '+job.result.source.sha256,'muted'));
 const unknown=node('ul');job.result.unknown.forEach(x=>unknown.append(node('li',x)));root.append(unknown);
 }
 }
 root.append(node('h3','研究证据'));
 for(const e of job.evidence||[]){const item=node('article',undefined,'evidence-item');item.append(node('p',e.claim),link('查看原文',e.url,'arrow-up-right'),node('small',' · 用户提供 · '+e.observed));root.append(item)}
 const form=node('form');form.className='evidence-form';
 for(const [name,label,type] of [['url','来源 URL','url'],['claim','核验摘要','text']]){const l=node('label',label),i=node('input');i.name=name;i.type=type;i.required=true;l.append(i);form.append(l)}
 const submit=node('button','保存证据');form.append(submit);
 form.onsubmit=async e=>{e.preventDefault();try{await mutate(job.id,{action:'evidence',...Object.fromEntries(new FormData(form))})}catch(err){notice(err.message)}};root.append(form);
 if(['selected','reviewed'].includes(job.status)){
 const conditions=['日期不早于任务创建（'+(job.created||'').slice(0,10)+'）','状态为已飞或备降','涉及 '+job.selected];
 if(targets.variant)conditions.push('实际机型为 '+targets.variant);
 if(targets.airline)conditions.push('营销或实际承运航司为 '+targets.airline);
 root.append(node('h3','飞行后复盘'),node('p','复盘条件：档案中存在一段'+conditions.join('、')+'的真实航程。缺少实际机型或航司时，系统会拒绝复盘，而不是猜测。','muted'),link('记录飞行','#/ledger','arrow-right'));
 const review=node('form'),text=node('textarea');text.name='review';text.required=true;text.maxLength=2000;text.value=job.review||'';text.setAttribute('aria-label','飞行体验复盘');review.append(text,node('button','保存复盘'));
 review.onsubmit=async e=>{e.preventDefault();try{await mutate(job.id,{action:'review',review:text.value})}catch(err){notice(err.message)}};root.append(review)
 }
}
async function preview(){
 const {buildSnapshot}=await import('./profile.mjs');
 const {snapshotView}=await import('./profile-schema.mjs');
 if(!window.aerionAirports)return;
 const dto=buildSnapshot(state().flights,window.aerionAirports),view=snapshotView(dto),box=$('profile-preview');
 box.replaceChildren(node('p','AVIATION PASSPORT','eyebrow'),node('h2',view.heading));
 const metrics=node('div',undefined,'metrics');
 for(const item of view.summary){const d=node('div',undefined,'metric');d.append(node('span',item.label),node('strong',formatNumber(item.value)));metrics.append(d)}
 box.append(metrics);
 for(const collection of view.collections){const cards=node('div',undefined,'cards');for(const row of collection.rows)cards.append(node('div',row.code+' · '+row.count,'collection'));if(!collection.rows.length)cards.append(node('p','尚无记录','muted'));box.append(node('p',collection.label,'eyebrow'),cards)}
 box.append(node('p',versionLabel(dto.taxonomyVersion)+' · '+view.footer,'muted'));
 if(window.aerionService){try{const published=await api('profile');$('publish-state').textContent=published.published?('公开档案：'+(published.revokedAt?'已撤销 · '+published.revokedAt:'生效中')+' · 更新于 '+published.updatedAt+' · 签名 '+String(published.signature||'').slice(0,12)+'…'):'尚未发布公开档案。'}catch{$('publish-state').textContent=''}}
 else $('publish-state').textContent='暂时无法在线发布，仍可导出档案。';
}
const draftReasons={disabled:'未配置本地模型',config:'端点必须是 loopback HTTP',timeout:'请求超时',unreachable:'本地端点不可达',http:'本地端点返回错误',redirect:'拒绝重定向',too_large:'响应超出预算',invalid_response:'响应不是合法 JSON',invalid_draft:'草案未通过校验',unresolved_entity:'草案包含未知实体'};
function briefValues(form){
 const values=Object.fromEntries(new FormData(form));
 values.origins=values.origins.split(/[,，\s]+/).filter(Boolean).map(token=>matchCode(token,airportIndex(),'机场',{strict:true}));
 if(values.targetVariant)values.targetVariant=matchCode(values.targetVariant,typeIndex(),'机型',{max:4});
 if(values.targetAirline)values.targetAirline=matchCode(values.targetAirline,carrierIndex(),'航司',{max:3});
 values.maxAttempts=Number(values.maxAttempts)||3;
 values.maxKm=Number(values.maxKm)||5000;
 const interval=Number(values.scheduleInterval);delete values.scheduleInterval;
 if(interval)values.schedule={intervalSeconds:interval,timezone:'UTC',enabled:true};
 return {values,interval};
}
function initDraftAssist(){
 const box=$('draft-assist');if(!box)return;
 // Without a service there is no session to read and no local model to ask.
 // Probing here would only log a 404 in the console of every static page.
 if(!window.aerionService)return;
 serviceInfo().then(info=>{
  if(!info.localModel?.enabled)return;
  box.hidden=false;
  const note=$('draft-note'),button=$('draft-model');
  button.onclick=async()=>{
   const form=$('research-form');button.disabled=true;note.textContent='正在向本地模型请求任务草案…';
   try{
    const {values}=briefValues(form);
    const data=await api('research/draft',values),draft=data.draft||{},filled=[];
    for(const [key,label,value] of [['targetVariant','目标机型',draft.targetVariant],['targetAirline','目标航司',draft.targetAirline],['cabin','目标舱位',draft.cabin]]){
     if(value&&!form.elements[key].value){form.elements[key].value=value;filled.push(label+' '+value)}
    }
    if(draft.text&&!form.elements.notes.value){form.elements.notes.value=draft.text;filled.push('描述')}
    if(data.source==='model'){
     const unknown=data.unknowns?.length?' 未确定：'+data.unknowns.join('、')+'。':'';
     note.textContent=(filled.length?'已填入 '+filled.join('、')+'。':'模型没有补充新字段。')+'请核对后创建；证据仍由确定性执行器生成。'+unknown;
    }else{
     note.textContent='本地模型未返回可用草案（'+(draftReasons[data.reason]||data.reason||'不可用')+'），已保留确定性草稿。';
    }
   }catch(error){note.textContent=error.message}
   finally{button.disabled=false}
  };
 }).catch(()=>{});
}
const auditLabels={
 'workspace.adopted':'创建默认工作区',
 'workspace.created':'新建工作区',
 'workspace.imported':'导入工作区',
 'workspace.deleted':'删除工作区',
 'workspace.deleted_from':'从其他工作区删除',
 'workspace.discarded':'回滚未完成的工作区',
 'member.claimed':'建立工作区所有者',
 'member.joined':'成员加入',
 'member.rejoined':'成员重新加入',
 'member.role_changed':'角色变更',
 'member.removed':'成员移除',
 'member.left':'成员退出',
 'member.ownership_transferred':'移交所有权',
 'identity.linked':'关联 GitHub 账户',
 'identity.unlinked':'解除 GitHub 关联',
 'invite.created':'生成邀请',
 'invite.accepted':'接受邀请',
 'invite.revoked':'撤销邀请',
 'session.created':'建立会话',
 'session.reentered':'所有者重新进入',
 'session.rotated':'轮换会话',
 'session.switched':'切换工作区',
 'session.revoked':'撤销会话',
 'session.logged_out':'退出登录'
};
let workspaceImportFile=null;
const roleLabel=role=>roleNames[role]||role;

function memberLabel(names,id){
 if(!id)return '系统';
 return names.get(id)||String(id).slice(0,12);
}

function paintWorkspaceMembers(data,session,owner,names){
 const box=$('workspace-members');box.replaceChildren();
 const table=node('table');
 table.append(node('caption','成员与待接受邀请；角色只影响当前工作区，不改变工作区所有权。'));
 const head=node('thead'),headRow=node('tr');
 for(const label of ['成员','邮箱','角色','最近活动','操作']){const th=node('th',label);th.scope='col';headRow.append(th)}
 head.append(headRow);
 const body=node('tbody');
 for(const member of data.members.filter(item=>item.status==='active')){
  names.set(member.id,member.name);
  const tr=node('tr'),th=node('th',member.name);th.scope='row';tr.append(th);
  tr.append(node('td',member.email));
  tr.append(node('td',roleLabel(member.role)));
  tr.append(node('td',formatDateTime(new Date(member.last_seen))));
  const actions=node('td');
  if(owner&&member.id!==session.member.id){
   const select=node('select');
   select.setAttribute('aria-label','修改 '+member.name+' 的角色');
   for(const role of ['owner','editor','viewer']){
    const option=node('option',roleLabel(role));option.value=role;if(role===member.role)option.selected=true;select.append(option);
   }
   select.onchange=async()=>{
    select.disabled=true;
    try{await api('workspaces/'+session.workspace.id+'/members/'+member.id,{action:'role',role:select.value});notice('已更新 '+member.name+' 的角色');await loadWorkspacePanel()}
    catch(error){select.value=member.role;notice(error.message)}
    finally{select.disabled=false}
   };
   actions.append(select);
   if(member.role!=='owner')actions.append(button('移交',async()=>{
    if(!confirm('把「'+session.workspace.name+'」的所有权移交给 '+member.name+'？你会变成编辑。'))return;
    await api('workspaces/'+session.workspace.id+'/members/'+member.id,{action:'transfer'});
    notice('已把所有权移交给 '+member.name+'，正在载入新角色。');
    location.reload();
   }));
   actions.append(button('移除',async()=>{
    if(!confirm('从工作区移除 '+member.name+'？其会话会立即撤销。'))return;
    await api('workspaces/'+session.workspace.id+'/members/'+member.id,{action:'remove'});
    notice('已移除 '+member.name);await loadWorkspacePanel();
   }));
  }else{
   actions.append(node('span',member.id===session.member.id?'当前会话':'—','muted'));
  }
  tr.append(actions);body.append(tr);
 }
 table.append(head,body);box.append(table);
 if(owner&&data.invites?.length){
  box.append(node('p','待接受的邀请','eyebrow'));
  const list=node('ul',undefined,'invite-list');
  for(const invite of data.invites){
   const item=node('li');
   item.append(node('span',invite.email+' · '+roleLabel(invite.role)+' · 到期 '+formatDateTime(new Date(invite.expiresAt))));
   item.append(button('撤销',async()=>{
    if(!confirm('撤销发给 '+invite.email+' 的邀请？该令牌会立即失效。'))return;
    await api('workspaces/'+session.workspace.id+'/invites/'+invite.id,{action:'revoke'});
    notice('已撤销 '+invite.email+' 的邀请');await loadWorkspacePanel();
   }));
   list.append(item);
  }
  box.append(list);
 }
}

function paintWorkspaceSessions(data,session,owner,names){
 const box=$('workspace-sessions');if(!box)return;
 box.replaceChildren();
 const table=node('table');
 table.append(node('caption',owner
  ?'活动会话；撤销后该成员必须重新进入。当前会话请用“退出登录”。'
  :'你在此工作区的活动会话。'));
 const head=node('thead'),headRow=node('tr');
 for(const label of ['成员','建立','最近活动','到期','操作']){const th=node('th',label);th.scope='col';headRow.append(th)}
 head.append(headRow);
 const body=node('tbody'),rows=data.sessions||[];
 for(const row of rows){
  const tr=node('tr'),th=node('th',names.get(row.memberId)||row.memberName||row.memberId);th.scope='row';
  tr.append(th,node('td',formatDateTime(new Date(row.created))),
   node('td',formatDateTime(new Date(row.lastUsed))),
   node('td',formatDateTime(new Date(row.expiresAt))));
  const actions=node('td');
  if(row.current)actions.append(node('span','当前会话','muted'));
  else actions.append(button('撤销',async()=>{
   if(!confirm('撤销 '+(row.memberName||'该成员')+' 的这个会话？该设备必须重新进入。'))return;
   await api('workspaces/'+session.workspace.id+'/sessions/'+row.id,{action:'revoke'});
   notice('已撤销会话');await loadWorkspacePanel();
  }));
  tr.append(actions);body.append(tr);
 }
 if(!rows.length){
  const tr=node('tr'),td=node('td','没有活动的其他会话。');td.colSpan=5;tr.append(td);body.append(tr);
 }
 table.append(head,body);box.append(table);
}

function paintWorkspaceAudit(events,names){
 const box=$('workspace-audit');box.replaceChildren();
 box.append(node('p','最近身份事件','eyebrow'));
 if(!events.length){box.append(node('p','尚无身份事件。','muted'));return}
 const list=node('ol');
 for(const event of events){
  const item=node('li');
  item.append(node('time',formatDateTime(new Date(event.at))),node('strong',auditLabels[event.action]||event.action),node('span',memberLabel(names,event.memberId),'muted'));
  list.append(item);
 }
 box.append(list);
}

const memorySourceLabels={user:'用户',import:'导入',evidence:'证据',agent:'代理'};
const memorySourceText=source=>{const kind=memorySourceLabels[source?.kind]||source?.kind||'未标注';return kind+(source?.ref?'（'+source.ref+'）':'')};
let memoryEditing=null,memoryWired=false;
function resetMemoryForm(){memoryEditing=null;const form=$('memory-form');form?.reset();const submit=$('memory-submit'),cancel=$('memory-cancel');if(submit)submit.textContent='保存记忆';if(cancel)cancel.hidden=true}
async function saveMemory(next,message){
 if(typeof window.aerionPersist!=='function')throw Error('当前环境无法保存档案。');
 const saved=await window.aerionPersist(next);
 if(!saved)throw Error('记忆未保存；请检查只读状态或连接。');
 renderMemoryPanel();$('memory-status').textContent=message;notice(message);
}
function renderMemoryPanel(){
 const panel=$('memory-panel');if(!panel)return;
 const items=listMemory(state());
 $('memory-count').textContent=items.length+' 项';
 const box=$('memory-list');box.replaceChildren();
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
function loadMemoryPanel(){
 const panel=$('memory-panel');if(!panel)return;
 const select=$('memory-kind');
 if(select&&!select.options.length){for(const kind of MEMORY_KINDS)select.append(new Option(kind.label,kind.id,false,kind.id==='home_airport'))}
 if(!memoryWired){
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
 renderMemoryPanel();
}
async function loadWorkspacePanel(){
 const panel=$('workspace-panel');if(!panel)return;
 const session=window.aerionSession;
 if(!session||session.mode!=='workspace'){panel.hidden=true;return}
 panel.hidden=false;
 const owner=session.role==='owner';
 const editable=session.role!=='viewer';
 $('workspace-role').textContent=roleLabel(session.role);
 $('workspace-summary').textContent='当前工作区 '+session.workspace.name+' · '+roleLabel(session.role)+' · '+session.member.email+' · 会话到期 '+formatDateTime(new Date(session.session.expiresAt));
 $('workspace-invite').hidden=!owner;
 $('workspace-import').hidden=!editable;
 $('workspace-delete-note').textContent=owner?'删除的是其他工作区：先切换到要保留的工作区，再导出并删除。删除会撤销该工作区会话并删除所有数据。':'只有所有者可以邀请成员、调整角色或删除工作区。';
 const names=new Map([[session.member.id,session.member.name]]);
 try{
  const data=await api('workspaces');
  const switcher=$('workspace-switcher');
  switcher.replaceChildren(...data.workspaces.map(row=>row.id===session.workspace.id
   ?node('span',row.name+' · 当前','badge')
   :button('切换到 '+row.name,async()=>{await switchWorkspace(row.id);location.reload()})));
  const removable=data.workspaces.filter(row=>row.id!==session.workspace.id&&row.role==='owner');
  const target=$('workspace-delete-target');
  target.replaceChildren(...removable.map(row=>{const option=node('option',row.name);option.value=row.id;return option}));
  $('workspace-delete').hidden=!(owner&&removable.length);
  const roster=await api('workspaces/'+session.workspace.id+'/members');
  paintWorkspaceMembers(roster,session,owner,names);
  const sessions=await api('workspaces/'+session.workspace.id+'/sessions');
  paintWorkspaceSessions(sessions,session,owner,names);
  const audit=await api('audit?limit=12');
  paintWorkspaceAudit(audit.events,names);
 }catch(error){notice('工作区信息读取失败：'+error.message)}
}

function wireWorkspacePanel(){
 const panel=$('workspace-panel');if(!panel)return;
 $('workspace-create').onsubmit=async event=>{
  event.preventDefault();
  const form=event.target,submit=form.querySelector('button[type=submit]');
  submit.disabled=true;
  try{const data=await api('workspaces',{name:new FormData(form).get('name')});await switchWorkspace(data.workspace.id);location.reload()}
  catch(error){notice(error.message)}
  finally{submit.disabled=false}
 };
 $('workspace-invite').onsubmit=async event=>{
  event.preventDefault();
  const form=event.target,submit=form.querySelector('button[type=submit]'),session=window.aerionSession;
  submit.disabled=true;
  try{
   const values=Object.fromEntries(new FormData(form));
   const data=await api('workspaces/'+session.workspace.id+'/invites',values);
   const result=$('workspace-invite-result');result.replaceChildren();
   result.append(node('p','邀请令牌只显示一次，24 小时内有效。把令牌或链接交给受邀成员。','eyebrow'));
   result.append(node('code',data.token));
   const copy=button('复制令牌',async()=>{await navigator.clipboard.writeText(data.token);notice('邀请令牌已复制')});
   result.append(copy,node('p',location.origin+data.link,'muted'));
   await loadWorkspacePanel();
  }catch(error){notice(error.message)}
  finally{submit.disabled=false}
 };
 $('workspace-delete').onsubmit=async event=>{
  event.preventDefault();
  const values=Object.fromEntries(new FormData(event.target));
  if(!confirm('删除工作区“'+values.workspace+'”？会先导出一份完整备份，再撤销会话并删除所有数据。'))return;
  try{const data=await api('workspaces/'+values.workspace+'/delete',{confirm:values.confirm});notice('已导出 '+data.export+' 并删除工作区');await loadWorkspacePanel()}
  catch(error){notice(error.message)}
 };
 $('session-rotate').onclick=async()=>{
  try{window.aerionSession=await rotateSession();notice('会话已轮换；旧令牌已撤销');await loadWorkspacePanel()}
  catch(error){notice(error.message)}
 };
 $('session-logout').onclick=async()=>{
  if(!confirm('退出登录？之后需要用所有者邮箱或邀请令牌重新进入。'))return;
  try{await logout();location.href='/'}catch(error){notice(error.message)}
 };
 $('session-leave').onclick=async()=>{
  if(!confirm('退出当前工作区？你的会话会立即撤销；所有者需先转移所有权。'))return;
  try{await leaveWorkspace();location.href='/'}catch(error){notice(error.message)}
 };
 $('workspace-import-file').onchange=event=>{
  workspaceImportFile=event.target.files[0]||null;
  if(workspaceImportFile)$('workspace-invite-result').textContent='已选择 '+workspaceImportFile.name+'，填写工作区名称后导入。';
 };
 $('workspace-import').onsubmit=async event=>{
  event.preventDefault();
  if(!workspaceImportFile){notice('请先选择一份完整工作区备份');return}
  if(workspaceImportFile.size>5*1024*1024){notice('备份超过 5 MB');return}
  const form=event.target,submit=form.querySelector('button[type=submit]');
  submit.disabled=true;
  try{
   const archive=JSON.parse(await workspaceImportFile.text());
   const name=new FormData(form).get('name')||'导入的航空档案';
   const data=await api('workspaces/import',{name,archive});
   await switchWorkspace(data.workspace.id);
   location.reload();
  }catch(error){notice('导入失败：'+error.message)}
  finally{submit.disabled=false}
 };
}

const syncFieldLabels={status:'状态',date:'日期',from:'出发机场',to:'到达机场',marketingCarrier:'市场承运人',operatingCarrier:'实际承运人',flightNumber:'航班号',aircraftPlanned:'计划机型',aircraftActual:'实际机型',cabin:'舱位',registration:'注册号',seat:'座位',note:'备注',departureTime:'出发时间',arrivalTime:'到达时间',arrivalDate:'到达日期',departureZone:'出发时区',arrivalZone:'到达时区',source:'来源','__record__':'整条记录'};
const syncValue=value=>value===null||value===undefined?'未设置':typeof value==='string'?value:JSON.stringify(value);
function paintSyncConflicts(conflicts){
 const box=$('sync-conflicts');if(!box)return;
 box.replaceChildren();
 box.append(node('p','同步冲突','eyebrow'));
 if(!conflicts.length){box.append(node('p','没有需要处理的冲突。合并结果已写入飞行档案。','muted'));return}
 const list=node('ol');
 for(const conflict of conflicts){
  const item=node('li');
  const editable=window.aerionRole!=='viewer';
  const label=syncFieldLabels[conflict.field]||conflict.field;
  item.append(node('time',formatDateTime(new Date(conflict.at))));
  const detail=node('div');
  detail.append(node('strong',label+' · '+(conflict.winner==='remote'?'采用对方值':'保留此设备的值')));
  detail.append(node('div','此设备 '+syncValue(conflict.local),'muted sync-value'));
  detail.append(node('div','对方 '+syncValue(conflict.remote),'muted sync-value'));
  item.append(detail);
  if(!conflict.resolved&&conflict.field!=='__record__'&&editable){
   const actions=node('div',undefined,'sync-actions');
   actions.append(button('保留当前值',async()=>{
    await api('sync/conflicts/'+conflict.id,{action:'keep'});
    notice('已保留当前值');await loadSyncPanel();
   }));
   actions.append(button('恢复落选值',async()=>{
    await api('sync/conflicts/'+conflict.id,{action:'restore'});
    notice('已把落选值写回档案；已更新当前档案。');
    setTimeout(()=>location.reload(),500);
   }));
   item.append(actions);
  }else{
   item.append(node('span',conflict.resolved==='restored'?'已恢复落选值':conflict.resolved?'已保留当前值':'仅记录','muted'));
  }
  list.append(item);
 }
 box.append(list);
}
function paintSyncPeers(peers){
 const box=$('sync-peers');if(!box)return;
 box.replaceChildren();
 box.append(node('p','只读同步令牌','eyebrow'));
 if(!peers.length){box.append(node('p','尚未生成令牌。令牌只能读取同步包，不能读写档案。','muted'));return}
 const list=node('ol');
 for(const peer of peers){
  const item=node('li');
  item.append(node('time',formatDateTime(new Date(peer.created))));
  item.append(node('strong',peer.label+(peer.revoked?' · 已撤销':'')));
  if(!peer.revoked&&window.aerionRole!=='viewer'){
   item.append(button('撤销',async()=>{
    if(!confirm('撤销“'+peer.label+'”的只读同步令牌？'))return;
    await api('sync/peers/'+peer.id+'/revoke',{});
    notice('令牌已撤销');await loadSyncPanel();
   }));
  }else{
   item.append(node('span',peer.lastSeen?'最近使用 '+formatDateTime(new Date(peer.lastSeen)):'未使用','muted'));
  }
  list.append(item);
 }
 box.append(list);
}
async function loadSyncPanel(){
 const panel=$('sync-panel');if(!panel)return;
 if(!window.aerionService){panel.hidden=true;return}
 panel.hidden=false;
 const editable=window.aerionRole!=='viewer';
 $('sync-peer').hidden=!editable;
 try{
  const status=await api('sync/status');
  $('sync-badge').textContent=status.flights+' 条记录 · '+status.ops+' 次变更';
  $('sync-badge').title='设备 '+status.deviceId;
  $('sync-summary').textContent='设备 '+status.deviceId.slice(0,16)+' · 工作区版本 '+status.epoch.slice(0,13)+' · 游标 '+status.cursor+' · '+(status.peers.filter(peer=>!peer.revoked).length)+' 个可用的只读令牌';
  paintSyncConflicts(status.conflicts);
  paintSyncPeers(status.peers);
 }catch(error){notice('同步状态读取失败：'+error.message)}
}
function wireSyncPanel(){
 if(!$('sync-panel'))return;
 $('sync-export').onclick=async()=>{
  try{
   let since=0,ops=[],first=null,cursor=0,more=false;
   for(let page=0;page<20;page++){
    const bundle=await api('sync/changes?since='+since);
    first=first||bundle;
    ops=ops.concat(bundle.ops);
    cursor=bundle.cursor;more=bundle.more;
    if(!bundle.more)break;
    since=bundle.cursor;
   }
   const merged={...first,ops,since:0,cursor,more};
   const name='aerion-sync-'+merged.deviceId.slice(4,12)+'-'+new Date().toISOString().slice(0,10)+'.json';
   download(name,merged);
   notice('已导出 '+ops.length+' 次变更'+(more?'（超过单包上限，请分两次同步）':''));
  }catch(error){notice(error.message)}
 };
 $('sync-import-file').onchange=async event=>{
  const file=event.target.files[0];event.target.value='';
  if(!file)return;
  if(file.size>5*1024*1024){notice('同步包超过 5 MB');return}
  try{
   const bundle=JSON.parse(await file.text());
   if(!confirm('合并同步包？合并后可查看并恢复冲突内容。'))return;
   const result=await api('sync/merge',{bundle});
   notice('已应用 '+result.applied+' 次变更，跳过 '+result.skipped+' 次重复，记录 '+result.conflicts+' 个冲突。'+(result.stateChanged?'正在载入合并后的档案。':'档案没有变化。'));
   if(result.stateChanged)setTimeout(()=>location.reload(),600);
   else await loadSyncPanel();
  }catch(error){notice('同步包合并失败：'+error.message)}
 };
 $('sync-peer').onsubmit=async event=>{
  event.preventDefault();
  const form=event.target,submit=form.querySelector('button[type=submit]');
  submit.disabled=true;
  try{
   const data=await api('sync/peers',{label:new FormData(form).get('label')});
   const result=$('sync-peer-result');result.replaceChildren();
   result.append(node('p','只读令牌只显示一次；把它和同步包一起交给另一台设备。','eyebrow'));
   result.append(node('code',data.token));
   result.append(button('复制令牌',async()=>{await navigator.clipboard.writeText(data.token);notice('只读同步令牌已复制')}));
   await loadSyncPanel();
  }catch(error){notice(error.message)}
  finally{submit.disabled=false}
 };
}
const circleStateNames={pending:'等待对方确认',accepted:'已互相关注',revoked:'已撤销'};
const circleDirectionNames={in:'对方请求',out:'我的请求'};
const circleReportNames={spam:'垃圾信息',harassment:'骚扰',impersonation:'冒用身份',privacy:'隐私',other:'其他'};
const circleFlown=flight=>isConfirmed(flight);
function circleAvatar(avatar){
 const span=node('span',avatar?.icon?undefined:avatar?.initials||'AE','circle-avatar');if(avatar?.icon)span.append(icon(avatar.icon,'glyph-em'));
 span.dataset.tone=avatar?.tone||'signal';span.setAttribute('aria-hidden','true');return span;
}
function circlePerson(avatar,name,meta,actions,state){
 const item=node('article',undefined,'circle-person');
 const body=node('div',undefined,'circle-name');
 body.append(node('strong',name||'未命名护照'),node('span',meta||'',undefined));
 if(state){const badge=node('em',circleStateNames[state]||state,'circle-state');badge.dataset.state=state;body.append(badge)}
 item.append(circleAvatar(avatar),body,node('div',undefined,'circle-actions'));
 if(actions)for(const action of actions)item.lastChild.append(action);
 return item;
}
function paintCircleMonths(identity){
 const box=$('circle-months');if(!box)return;
 box.replaceChildren();
 const months=identity.months||[];
 if(!months.length){box.append(node('p','发布护照后会显示月度飞行与估算 KM；不含完整日期。','muted'));return}
 for(const row of months){
  const item=node('div',undefined,'circle-month');
  item.append(node('b',row.month),node('span',row.flights+' 段 · '+formatNumber(row.km)+' km'));
  box.append(item);
 }
}
function paintCirclePassports(status,editable){
 const box=$('circle-passports');if(!box)return;
 box.replaceChildren();
 if(!status.passports.length){box.append(node('p','尚未导入护照。导入对方的护照文件后，才能发送关注请求。','muted'));return}
 for(const peer of status.passports){
  const action=[];
  if(editable&&!peer.blocked){
   if(peer.follow.out==='accepted'||peer.follow.in==='accepted'){/* status is shown in the meta line */}
   else action.push(button('请求关注',async()=>{
    const document=await api('circle/follows/request',{peerId:peer.passportId});
    download('aerion-follow-request-'+peer.handle+'.json',document);
    notice('关注请求已生成；把文件交给 '+peer.handle+'，对方接受后再把接受文件导入回来。');
    await loadCirclePanel();
   }));
   action.push(button('屏蔽',async()=>{
    if(!confirm('屏蔽 '+peer.handle+'？关注关系会被删除，已导入的共享航段会失效。'))return;
    await api('circle/blocks',{peerId:peer.passportId});notice('已屏蔽 '+peer.handle);await loadCirclePanel();
   }));
  }
  const msg=peer.blocked?'已屏蔽':peer.follow.out==='pending'?'请求待确认':peer.follow.out==='accepted'?'已互相关注':peer.follow.in==='accepted'?'对方已关注你':peer.revokedAt?'护照已撤销':'';
  box.append(circlePerson(peer.avatar,peer.displayName||peer.handle,peer.handle+' · '+msg,action,peer.blocked?'blocked':peer.revokedAt?'revoked':''));
 }
}
function paintCircleFollows(status,editable){
 const box=$('circle-follows');if(!box)return;
 box.replaceChildren();
 if(!status.follows.length){box.append(node('p','尚无关注关系。关注必须由双方各自确认。','muted'));return}
 for(const row of status.follows){
  const action=[];
  if(editable&&row.direction==='in'&&row.state==='pending'){
   action.push(button('接受并下载',async()=>{
    const document=await api('circle/follows/'+row.peerId+'/accept',{});
    download('aerion-follow-accept-'+row.handle+'.json',document);
    notice('已接受 '+row.handle+' 的关注请求；把接受文件交回给对方完成双向确认。');
    await loadCirclePanel();
   }));
  }
  if(editable&&row.state!=='revoked'){
   action.push(button('撤销',async()=>{
    if(!confirm('撤销与 '+row.handle+' 的关注关系？'))return;
    await api('circle/follows/'+row.peerId+'/revoke',{});
    notice('关注关系已撤销');await loadCirclePanel();
   }));
  }
  box.append(circlePerson(row.avatar,row.displayName||row.handle,
   circleDirectionNames[row.direction]+' · '+row.handle,action,row.state));
 }
}
function paintCircleShares(status,editable){
 const box=$('circle-shares');if(!box)return;
 box.replaceChildren();
 if(!status.shares.length){box.append(node('p','尚无共享记录。共享包只包含你勾选的航段。','muted'));return}
 for(const row of status.shares){
  const action=[];
  if(editable&&row.direction==='out'&&!row.revokedAt){
   action.push(button('撤销共享',async()=>{
    if(!confirm('撤销这次共享？已导出的旧文件也会被对方拒绝。'))return;
    await api('circle/shares/'+row.shareId+'/revoke',{});notice('共享已撤销');await loadCirclePanel();
   }));
  }
  const audience=row.direction==='out'?'共享给 '+row.audience.join('、'):'来自 '+row.handle;
  box.append(circlePerson({icon:row.direction==='out'?'arrow-up-right':'arrow-down-left',tone:row.direction==='out'?'signal':'ink'},
   audience,row.flights+' 段 · '+formatDateTime(new Date(row.created))+(row.revokedAt?' · 已撤销':''),action,
   row.revokedAt?'revoked':'accepted'));
 }
}
function paintCircleTwins(status){
 const box=$('circle-twins');if(!box)return;
 box.replaceChildren();
 if(!status.twins.length){box.append(node('p','导入共享航段后，这里只显示与你同一天、同一航班号的交集；不会生成公开榜单。','muted'));return}
 for(const twin of status.twins){
  const meta=twin.date+' · '+twin.from+' → '+twin.to+(twin.flightNumber?' · '+twin.flightNumber:'');
  const item=circlePerson(twin.avatar,twin.displayName||twin.handle,twin.handle+' · '+meta,null);
  if(twin.trip)item.querySelector('.circle-name').append(node('p',twin.trip.title+' · '+twin.trip.body,'muted'));
  box.append(item);
 }
}
function paintCircleTrips(status,editable){
 const box=$('circle-trips');if(!box)return;
 box.replaceChildren();
 if(!status.trips.length){box.append(node('p','尚无手记。手记只有在你共享对应航段时才会导出。','muted'));return}
 for(const trip of status.trips){
  const item=node('article',undefined,'circle-trip');
  item.append(node('p','TRIP · '+trip.flightKey,'eyebrow'),node('strong',trip.title),node('p',trip.body,'muted'));
  if(editable)item.append(button('删除手记',async()=>{
   if(!confirm('删除“'+trip.title+'”？'))return;
   await api('circle/trips/'+trip.id+'/delete',{});notice('手记已删除');await loadCirclePanel();
  }));
  box.append(item);
 }
}
function paintCircleSafety(status,editable){
 const box=$('circle-blocks');if(!box)return;
 box.replaceChildren();
 if(!status.blocks.length){box.append(node('p','没有屏蔽对象。','muted'))}
 for(const row of status.blocks){
  const action=editable?[button('解除屏蔽',async()=>{
   await api('circle/blocks/'+row.peerId+'/unblock',{});notice('已解除屏蔽 '+row.handle);await loadCirclePanel();
  })]:[];
  box.append(circlePerson({initials:row.handle.slice(0,2).toUpperCase(),tone:'ink'},row.handle,row.reason||'已屏蔽',action,'blocked'));
 }
 const badge=$('circle-safety-badge');
 if(badge)badge.textContent=status.counts.openReports?status.counts.openReports+' 条待审核':'审核记录';
}
function paintCircleModeration(data,editable){
 const box=$('circle-moderation');if(!box)return;
 box.hidden=false;box.replaceChildren();
 if(!data.reports.length){box.append(node('p','审核队列为空。','muted'));return}
 for(const report of data.reports){
  const action=[];
  if(editable&&report.status==='open'){
   action.push(button('驳回',async()=>{
    await api('circle/moderation/'+report.id,{action:'dismiss'});notice('举报已驳回');await loadCirclePanel();
   }));
   action.push(button('屏蔽并移除',async()=>{
    if(!confirm('屏蔽 '+report.handle+' 并标记移除？'))return;
    await api('circle/moderation/'+report.id,{action:'remove'});notice('已屏蔽 '+report.handle);await loadCirclePanel();
   }));
  }
  box.append(circlePerson({initials:report.handle.slice(0,2).toUpperCase(),tone:'rose'},report.handle,
   (circleReportNames[report.reason]||report.reason)+' · '+formatDateTime(new Date(report.created))+(report.detail?' · '+report.detail:''),
   action,report.status==='open'?'pending':report.status==='removed'?'revoked':'accepted'));
 }
}
function fillCircleSelects(status){
 const peers=status.passports.filter(peer=>!peer.blocked);
 const trip=$('circle-trip-flight');
 if(trip){
  const current=trip.value;
  trip.replaceChildren(new Option('选择一段已飞航段',''));
  for(const flight of state().flights.filter(circleFlown))trip.append(new Option(flight.date+' · '+flight.from+' → '+flight.to+(flight.flightNumber?' · '+flight.flightNumber:''),flight.id));
  if(current)trip.value=current;
 }
 const report=$('circle-report-peer');
 if(report){
  const current=report.value;
  report.replaceChildren(new Option('选择一本护照',''));
  for(const peer of peers)report.append(new Option((peer.displayName||peer.handle)+' · '+peer.handle,peer.passportId));
  if(current)report.value=current;
 }
 const chosen=$('circle-share-flights');
 if(chosen){
  const previous=new Set([...chosen.querySelectorAll('input:checked')].map(input=>input.value));
  chosen.replaceChildren();
  const flights=state().flights.filter(circleFlown);
  if(!flights.length){chosen.append(node('p','没有可共享的已飞航段。','muted'))}
  for(const flight of flights){
   const label=node('label',undefined,'circle-choice');
   const input=node('input');input.type='checkbox';input.value=flight.id;input.name='sharedFlight';
   if(previous.has(flight.id))input.checked=true;
   const text=node('span');
   text.append(node('b',flight.date+' · '+flight.from+' → '+flight.to),
    node('small',[flight.marketingCarrier,flight.flightNumber,flight.aircraftActual].filter(Boolean).join(' · ')||'未填写航班号'));
   label.append(input,text);chosen.append(label);
  }
 }
 const audience=$('circle-share-audience');
 if(audience){
  const accepted=status.counts.accepted;
  audience.textContent=accepted?'共享给 '+accepted+' 位已互相关注的人；只包含下方勾选的航段。':'需要先完成一次双向关注，才能共享航段。';
 }
}
async function loadCircleModeration(){
 const box=$('circle-moderation');if(!box)return;
 const owner=!window.aerionRole||window.aerionRole==='owner';
 if(!owner){box.hidden=true;return}
 try{paintCircleModeration(await api('circle/moderation'),true)}
 catch(error){box.hidden=true}
}
async function loadCirclePanel(){
 if(!$('circle-passport'))return;
 const editable=window.aerionRole!=='viewer';
 if(!window.aerionService){
  $('circle-passport-badge').textContent='未连接';
  $('circle-passport-status').textContent='暂时无法连接，请稍后再试。';
  paintCircleMonths({months:[]});
  return;
 }
 try{
  const status=await api('circle/status');
  const identity=status.identity;
  const form=$('circle-identity-form');
  if(form&&document.activeElement!==form.elements.handle)form.elements.handle.value=identity.handle||'';
  if(form&&document.activeElement!==form.elements.displayName)form.elements.displayName.value=identity.displayName||'';
  if(form)form.elements.avatarTone.value=identity.avatar?.tone||'signal';
  $('circle-passport-badge').textContent=identity.revokedAt?'已撤销':identity.published?'已发布':'未发布';
  $('circle-passport-status').textContent=identity.published
   ?'用户名 '+identity.handle+' · 护照 '+identity.passportId.slice(0,13)+'… · 签名 '+String(identity.signature||'').slice(0,12)+'… · '+(identity.revokedAt?'已于 '+formatDateTime(new Date(identity.revokedAt))+' 撤销':'生效中')
   :'发布后可下载并分享你的护照。';
  if(identity.published&&identity.handle&&identity.handle!==identity.displayName)$('circle-passport-status').textContent+=' · 显示名 '+identity.displayName;
  if(status.monthsStale)$('circle-passport-status').textContent+=' · 有新的已飞航段，重新发布可更新月度聚合';
  paintCircleMonths(identity);
  $('circle-follow-badge').textContent=status.counts.accepted+' 个互相关注 · '+status.counts.pending+' 个待确认';
  paintCirclePassports(status,editable);
  paintCircleFollows(status,editable);
  paintCircleShares(status,editable);
  paintCircleTwins(status);
  paintCircleTrips(status,editable);
  paintCircleSafety(status,editable);
  fillCircleSelects(status);
  await loadCircleModeration();
 }catch(error){notice('圈子状态读取失败：'+error.message)}
}
function wireCirclePanel(){
 if(!$('circle-passport'))return;
 const form=$('circle-identity-form');
 if(form)form.onsubmit=async event=>{
  event.preventDefault();
  const data=Object.fromEntries(new FormData(form));
  try{const identity=await api('circle/identity',data);notice('护照资料已保存；用户名 '+identity.handle+'。发布或重新发布后生效。');await loadCirclePanel()}
  catch(error){notice('保存失败：'+error.message)}
 };
 $('circle-publish').onclick=async()=>{
  try{
   const {buildSnapshot}=await import('./profile.mjs');
   const snapshot=buildSnapshot(state().flights,window.aerionAirports);
   const result=await api('circle/passport/publish',{snapshot});
   notice('护照已发布；签名 '+result.passport.signature.slice(0,12)+'…，/passport.json 已更新。');
   await loadCirclePanel();
  }catch(error){notice('发布失败：'+error.message)}
 };
 $('circle-export').onclick=async()=>{
  try{const document=await api('circle/passport');download('aerion-passport-'+(document.handle||'aerion')+'.json',document);notice('护照已导出；只含聚合、月度和明确选择的公开字段。')}
  catch(error){notice('导出失败：'+error.message)}
 };
 $('circle-revoke').onclick=async()=>{
  if(!confirm('撤销护照？已分享的旧文件会被对方拒绝，关注关系也会失效。'))return;
  try{await api('circle/passport/revoke',{});notice('护照已撤销；重新发布可生成新的有效护照。');await loadCirclePanel()}
  catch(error){notice('撤销失败：'+error.message)}
 };
 $('circle-import').onchange=async event=>{
  const file=event.target.files[0];event.target.value='';
  if(!file)return;
  if(file.size>512*1024){notice('圈子文件超过 512 KB');return}
  try{
   const document=JSON.parse(await file.text());
   if(document.format==='aerion-passport-v3'){
    const result=await api('circle/passports/import',{document});
    notice('已导入护照 '+result.passport.handle+'；现在可以发送关注请求。');
   }else if(document.format==='aerion-follow-v1'){
    const result=await api('circle/follows/import',{document});
    notice(result.kind==='request'?(result.state==='accepted'?'关注请求已在此前接受。':'已收到 '+result.peer.handle+' 的关注请求；请在下方接受并下载接受文件。'):'已导入 '+result.peer.handle+' 的接受文件，双向关注完成。');
   }else if(document.format==='aerion-logbook-v1'){
    const result=await api('circle/shares/import',{document});
    notice(result.imported?'已导入 '+result.flights+' 段共享航段；私人档案未被修改。':'这份共享包此前已导入。');
   }else throw Error('无法识别的圈子文件');
   await loadCirclePanel();
  }catch(error){notice('导入失败：'+error.message)}
 };
 $('circle-share-form').onsubmit=async event=>{
  event.preventDefault();
  const ids=[...$('circle-share-flights').querySelectorAll('input:checked')].map(input=>input.value);
  if(!ids.length){notice('请至少勾选一段航段。');return}
  try{
   const document=await api('circle/shares',{flightIds:ids});
   download('aerion-logbook-'+document.shareId.slice(4,12)+'.json',document);
   notice('共享包已生成：'+ids.length+' 段，收件人 '+document.to.map(peer=>peer.handle).join('、')+'；私人字段未导出。');
   await loadCirclePanel();
  }catch(error){notice('生成共享包失败：'+error.message)}
 };
 $('circle-trip-form').onsubmit=async event=>{
  event.preventDefault();
  const data=Object.fromEntries(new FormData(event.target));
  try{await api('circle/trips',data);event.target.reset();notice('手记已保存；只有共享对应航段时才会导出。');await loadCirclePanel()}
  catch(error){notice('保存手记失败：'+error.message)}
 };
 $('circle-report-form').onsubmit=async event=>{
  event.preventDefault();
  const data=Object.fromEntries(new FormData(event.target));
  try{await api('circle/reports',data);event.target.reset();notice('举报已提交审核。');await loadCirclePanel()}
  catch(error){notice('提交举报失败：'+error.message)}
 };
}

const billingPrice=plan=>plan.price.kind==='free'?'免费':plan.price.kind==='optional'?'自愿支持 · 未定价':'订阅 · 未定价';
const billingState=state=>state==='open'?'本期（临时）':'已关闭';
const billingSubState=state=>state==='active'?'有效':state==='past_due'?'逾期':state==='canceled'?'已取消':'待确认';
const billingDay=value=>value?new Date(value).toISOString().slice(0,10):'—';
function billingMetric(label,value){
 const item=node('div',undefined,'metric');item.append(node('span',label),node('strong',value));return item;
}
function billingQuota(plan){
 return plan.researchBriefsPerMonth==null?'研究任务不限':'每月 '+numberText(plan.researchBriefsPerMonth)+' 个新研究任务';
}
function billingLimit(usage){
 if(!usage||usage.limit==null)return '研究任务不限';
 return '每月 '+numberText(usage.limit)+' 个新研究任务';
}
function paintBillingMetrics(status){
 const box=$('billing-metrics');if(!box)return;
 const usage=status.usage||{};
 box.replaceChildren(
  billingMetric('本月新研究',numberText(usage.researchBriefs)),
  billingMetric('模型草稿',numberText(usage.modelDrafts)),
  billingMetric('计划配额',usage.planLimit==null?'不限':numberText(usage.planLimit)),
  billingMetric('剩余额度',usage.remaining==null?'不限':numberText(usage.remaining)),
  billingMetric('已签发账单',numberText((status.statements||[]).length))
 );
}
function paintBillingPlans(plans,status){
 const box=$('billing-plan-list');if(!box)return;
 box.replaceChildren();
 for(const plan of plans){
  const card=node('article',undefined,'billing-plan');card.dataset.current=plan.current?'true':'false';
  const head=node('div',undefined,'billing-plan-head');
  const badge=plan.current?'当前':plan.available?'可切换':'暂不收费';
  head.append(node('h3',plan.name),node('span',badge,'badge'));
  card.append(head,node('p',billingPrice(plan),'billing-plan-price'),
   node('p',billingQuota(plan),'billing-plan-quota'));
  const features=node('ul');for(const feature of plan.features)features.append(node('li',feature));card.append(features);
  card.append(node('p',plan.note,'muted'));
  const action=node('button',plan.current?'当前计划':plan.available?'切换到 '+plan.name:'暂不收费',plan.available&&!plan.current?'secondary billing-plan-action':'secondary billing-plan-action');
  action.type='button';action.disabled=plan.current||!plan.available;
  if(plan.available&&!plan.current)action.onclick=async()=>{
   if(plan.id==='free'&&!confirm('切换到 Free 计划？每月新研究任务将受 10 个配额约束。'))return;
   action.disabled=true;
   try{await api('billing/subscription',{plan:plan.id});notice('计划已切换为 '+plan.name+'。');await loadBillingPanel()}
   catch(error){notice('计划变更失败：'+error.message)}
   finally{action.disabled=false}
  };
  card.append(action);
  box.append(card);
 }
}
function paintBillingInvoices(invoices,plans){
 const body=$('billing-statements-body');if(!body)return;
 body.replaceChildren();
 const names=Object.fromEntries((plans||[]).map(plan=>[plan.id,plan.name]));
 if(!invoices.length){
  const tr=node('tr'),td=node('td','还没有账单。选择一个月份签发；当月会标记为临时账单。','muted');td.colSpan=7;tr.append(td);body.append(tr);return;
 }
 for(const row of invoices){
  const tr=node('tr');
  tr.append(node('td',row.month),node('td',names[row.plan]||row.plan||'—'),node('td',billingState(row.state)),
   node('td',numberText(row.usage?.researchBriefs)),node('td',numberText(row.usage?.modelDrafts)),
   node('td','未定价'));
  const actions=node('div',undefined,'billing-actions');
  actions.append(button('下载',async()=>{
   const document=await api('billing/invoices/'+row.month);
   download('aerion-invoice-'+row.month+'.json',document);
   notice('账单已下载；只含计划、用量与内容哈希，不含档案或 key。');
  }));
  actions.append(button('对账',async()=>{
   const result=await api('billing/invoices/'+row.month+'/reconcile');
   const box=$('billing-statement-detail');
   const card=node('article',undefined,'billing-detail-card');
   card.append(node('p',(result.ok?'对账通过':'对账未通过')+' · '+row.month+(result.state==='open'?' · 本期临时账单':' · 已关闭'),'billing-detail-state'));
   if(result.issues.length){const list=node('ul');for(const issue of result.issues)list.append(node('li',issue));card.append(list)}
   if(Object.keys(result.pending||{}).length)card.append(node('p','签发后新增用量：研究 '+numberText(result.pending.researchBriefs||0)+' · 草稿 '+numberText(result.pending.modelDrafts||0)+'。临时账单不会因此改写。','muted'));
   card.append(node('p','本期没有扣款。','muted'));
   box.replaceChildren(card);
  }));
  const actionCell=node('td');actionCell.append(actions);
  tr.append(actionCell);body.append(tr);
 }
}
function paintBillingKey(key){
 const badge=$('billing-key-badge'),status=$('billing-key-status');
 if(badge)badge.textContent=key.configured?'已配置':'未配置';
 if(status)status.textContent=key.configured
  ?'指纹 '+key.fingerprint+' · 更新于 '+formatDateTime(new Date(key.updated))+''
  :'尚未设置密钥。';
}
function paintBillingBudget(budget,usage){
 const badge=$('billing-budget-badge'),input=$('billing-budget-value'),status=$('billing-budget-status');
 if(badge)badge.textContent=budget==null?'默认关闭':(usage.exhausted?'已达上限':'已启用');
 if(input&&document.activeElement!==input)input.value=budget==null?'':String(budget);
 if(status)status.textContent=budget==null
  ?'未设置自限；本月使用计划配额：'+billingLimit(usage)+'。'
  :'本月已用 '+numberText(usage.researchBriefs)+' / '+numberText(usage.limit)+' 个新研究任务；达到上限后只阻止新建，不影响已有研究、档案与周期运行。';
}
async function loadBillingPanel(){
 if(!$('billing-metrics'))return;
 if(!window.aerionService){
  $('billing-badge').textContent='未连接';
  for(const section of $('billing').querySelectorAll('.sheet-block:not(#billing-overview)'))section.hidden=true;
  $('billing-status').textContent='暂时无法获取订阅信息，请稍后重试。';
  $('billing-metrics').replaceChildren();
  return;
 }
 try{
  const status=await api('billing/status');
  for(const section of $('billing').querySelectorAll('.sheet-block'))section.hidden=false;
  const subscription=status.subscription||{};
  const cloud=status.deployment==='cloud';
  $('billing-badge').textContent=cloud?'云端 · '+subscription.name:'免费';
  const provider=cloud?(status.provider?.status==='not_connected'?'暂不收费':'支付已连接'):'暂不收费';
  $('billing-status').textContent=status.usage.month+' · '+subscription.name+' · '+billingSubState(subscription.status)+' · '+billingLimit(status.usage)+' · '+provider;
  $('billing-provider-badge').textContent=provider;
  $('billing-plan-note').textContent=cloud
   ?'计费周期 '+billingDay(subscription.periodStart)+' → '+billingDay(subscription.periodEnd)+' · '+(subscription.seats==null?'共享席位':numberText(subscription.seats)+' 席')+ '。'
   :'当前计划不限研究任务数量。';
  paintBillingMetrics(status);
  paintBillingPlans(status.plans||[],status);
  paintBillingBudget(status.budget,status.usage);
  paintBillingInvoices(status.invoices||status.statements||[],status.plans||[]);
  paintBillingKey(status.key||{configured:false});
  const month=$('billing-statement-month');
  if(month&&!month.value)month.value=new Date().toISOString().slice(0,7);
 }catch(error){$('billing-status').textContent='订阅读取失败：'+error.message}
}
function wireBillingPanel(){
 if(!$('billing-overview'))return;
 $('billing-budget-form').onsubmit=async event=>{
  event.preventDefault();
  const raw=$('billing-budget-value').value.trim();
  const value=raw===''?null:Number(raw);
  if(raw!==''&&(!Number.isInteger(value)||value<0||value>10000)){notice('自限配额必须是 0–10000 的整数，或留空表示使用计划配额。');return}
  try{await api('billing/budget',{researchBriefsPerMonth:value});notice(value==null?'自限配额已关闭。':'自限配额已保存：每月最多 '+value+' 个新研究任务。');await loadBillingPanel()}
  catch(error){notice('保存自限配额失败：'+error.message)}
 };
 $('billing-budget-clear').onclick=async()=>{
  try{await api('billing/budget',{researchBriefsPerMonth:null});notice('自限配额已关闭。');await loadBillingPanel()}
  catch(error){notice('关闭自限配额失败：'+error.message)}
 };
 $('billing-statement-form').onsubmit=async event=>{
  event.preventDefault();
  const month=$('billing-statement-month').value;
  try{
   const document=await api('billing/invoices',{month});
   notice('账单已签发：'+month+' · '+(document.state==='open'?'本期临时账单':'已关闭')+' · 金额为空。');
   await loadBillingPanel();
  }catch(error){notice('签发账单失败：'+error.message)}
 };
 $('billing-key-form').onsubmit=async event=>{
  event.preventDefault();
  const input=$('billing-key-value'),value=input.value;
  try{
   const status=await api('billing/key',{key:value});
   input.value='';
   notice('模型密钥 已保存并轮换；指纹 '+status.fingerprint.slice(0,17)+'…。');
   await loadBillingPanel();
  }catch(error){notice('保存模型密钥 失败：'+error.message)}
 };
 $('billing-key-revoke').onclick=async()=>{
  if(!confirm('撤销模型密钥？之后带鉴权的模型网关会拒绝草稿请求，仍可手动创建任务。'))return;
  try{await api('billing/key/revoke',{});notice('模型密钥 已撤销。');await loadBillingPanel()}
  catch(error){notice('撤销模型密钥 失败：'+error.message)}
 };
}

function init(){

 loadContext();
 initDraftAssist();
 mountHangar();
 $('context-refresh').onclick=loadContext;
 $('temporal-apply').onclick=loadTemporal;
 $('temporal-month').onchange=loadTemporal;
 $('temporal-asof').onchange=loadTemporal;
 $('observation-apply').onclick=loadObservations;
 $('observation-month').onchange=loadObservations;
 $('observation-class').onchange=loadObservations;
 $('observation-group').onchange=loadObservations;
 for(const id of ['observation-carrier','observation-origin','observation-destination','observation-variant']){
  $(id).addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();loadObservations()}});
 }
 $('research-form').onsubmit=async e=>{e.preventDefault();if(window.aerionRole==='viewer'){notice('只读成员不能创建研究任务。');return}const b=e.target.querySelector('button[type=submit]')||e.target.querySelector('button');b.disabled=true;try{const {values:formValues,interval}=briefValues(e.target),values=formValues;const j=await api('research',values);active=j.id;await loadResearch();notice(interval?'周期研究已排队；完成后按节奏再次运行':'研究已排队，可离开页面，服务会继续执行')}catch(err){notice(err.message)}finally{b.disabled=false}};
 $('workspace-backup').onclick=async()=>{try{download('aerion-workspace.private.json',await api('backup'))}catch(e){notice(e.message)}};
 const resolveIdentity=async()=>{
  const kind=$('identity-kind').value,code=$('identity-code').value.trim(),status=$('identity-status'),result=$('identity-result');
  result.replaceChildren();status.textContent='';
  if(!code){status.textContent='请输入代码或名称。';return}
  status.textContent='正在查询…';
  try{
   const data=await api('identity?kind='+encodeURIComponent(kind)+'&code='+encodeURIComponent(code));
   status.textContent={resolved:'已匹配规范实体（'+data.matchedOn+'）。',ambiguous:'存在多个同名实体，请从候选中选择。',unmapped:'实体包中没有匹配项，未做推断。'}[data.status]||data.status;
   const card=node('article',undefined,'entity-card');
   if(data.status==='resolved'){
    const e=data.entity;card.append(node('p',e.kind+' · '+data.canonicalId,'eyebrow'),node('h3',(e.names?.zh||e.names?.en||data.query)+' · '+(e.iata||e.icao||data.canonicalId)));
    const codes=[e.iata?'IATA '+e.iata:'',e.icao?'ICAO '+e.icao:''].filter(Boolean).join(' · ');
    if(codes)card.append(node('p',codes));
    card.append(link('Wikidata',e.wikidata,'arrow-up-right'));
   }else if(data.status==='ambiguous'){
    const list=node('ul');for(const c of data.candidates)list.append(node('li',(c.label||c.id)+' · '+[c.iata,c.icao].filter(Boolean).join(' / ')+' · '+c.id));
    card.append(node('p',data.reason,'eyebrow'),list);
   }else{
    card.append(node('p',data.reason,'eyebrow'),node('p',data.note||'未匹配。数据集不包含该实体时保持 unmapped。'));
   }
   card.append(node('p','来源 '+data.source.dataset+' · '+data.source.version+' · '+data.source.licence,'muted'));
   result.append(card);
  }catch(error){status.textContent='核对失败：'+error.message}
 };
 $('identity-resolve').onclick=resolveIdentity;
 $('identity-code').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();resolveIdentity()}};
 $('domain-resolve').onclick=loadDomain;
 $('domain-code').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();loadDomain()}};
 $('workspace-restore').onchange=async e=>{
   const file=e.target.files[0];if(!file)return;
   try{if(file.size>5*1024*1024)throw Error('备份超过 5 MB');const archive=JSON.parse(await file.text());
   if(!confirm('将替换当前工作区全部档案和研究。继续？'))return;
   const current=await api('state');await api('restore',{revision:current.revision,archive});location.reload()
   }catch(err){notice(err.message)}finally{e.target.value=''}
 };
 // The panels are wired once, but their data is loaded by the route: a world
 // the user never opens must not cost a request at start-up.
 wireWorkspacePanel();wireSyncPanel();wireCirclePanel();wireBillingPanel();
 mountAccountMenu();createPalette();
 route();
 // A stored denominator choice is applied after the first paint, so the shell
 // is never blocked by a pack download.
 restoreRegistrySource().then(()=>{window.aerionRender?.();route()});
 setInterval(()=>{if(resolveRoute(location.hash).page==='research'&&document.visibilityState==='visible')loadResearch()},2500);
}
loadContext();
window.addEventListener('hashchange',route);
// The hand-over is two-sided: on a slow network workspace.mjs can arrive
// after app.mjs has already announced itself, and then the event has no
// listener. Whichever module is evaluated second starts the shell.
if(window.aerionBooted)init();else window.addEventListener('aerion-ready',init,{once:true});
window.addEventListener('aerion-change',()=>{const page=resolveRoute(location.hash).page;if(page==='overview')overview();if(page==='collections')renderHangar();if(page==='research')renderWishlist();if(page==='profile')preview();if(page==='circle')loadCirclePanel();if(page==='billing')loadBillingPanel()});
