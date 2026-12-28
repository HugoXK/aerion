import {auditChanges} from './domain/archive-audit.mjs';
import {catalogueAirlines,catalogueState,catalogueAirline,loadCatalogue} from './domain/catalogue.mjs';
import {icon} from './icons.mjs';
import {experienceIndex} from './domain/experience.mjs';
import {assetFor,assetManifestState,loadAssetManifest} from './domain/assets.mjs';
import {experiencedCarrier} from './domain/semantics.mjs';
import {arc,blank,flight,key,parseTable,toCSV,stats,ledgerStats,mission,runMission,restore,addEvidence,applyUserEdit,auditEntry,isConfirmed,carriersOf,equipmentChanged,distance,wish,draft,downgradeArchive,factsFor} from './core.mjs';
import {formatDateTime,formatNumber,formatPercent} from './i18n.mjs';
import {airportLabels,pathForSegments,buildAtlas,LAYERS,PRESETS,zoomCamera,panCamera,normalizeCamera,cameraViewBox,project} from './atlas.mjs';
import {buildSnapshot,publishSnapshot,revokeSnapshot} from './profile.mjs';
import {serializeSnapshot,snapshotView,sha256Hex} from './profile-schema.mjs';
// The import pipeline and the approval queue are used only when the traveller
// opens them, so they are loaded on demand: the first paint does not wait for
// them, and the bundle gate measures what the first paint needs. The service
// worker still precaches them, so an offline import keeps working.
let importModule=null,changesModule=null,ingestModule=null;
const loadImport=async()=>importModule||(importModule=await import('./import.mjs'));
const loadChanges=async()=>changesModule||(changesModule=await import('./changes.mjs'));
const loadIngest=async()=>ingestModule||(ingestModule=await import('./ingest.mjs'));
// The annual review and the share cards are reached only when the traveller
// opens the annual page or asks for a card, so they are loaded on demand too,
// and the annual page is rendered when the router opens it. A first visit does
// not fetch them; the service worker still precaches them, so an offline
// annual review keeps working.
let annualModule=null,cardModule=null;
const loadAnnual=async()=>annualModule||(annualModule=await import('./annual.mjs'));
const loadCard=async()=>cardModule||(cardModule=await import('./share-card.mjs'));
import {api,ServerStore,bootstrap,setNodeLinks,uploadHostedArtefact,hostedArtefactContent,deleteHostedArtefact} from './workspace-api.mjs';
// Attachment metadata, device storage and zip export/import are used only
// when the traveller opens a leg's attachments or exports/imports with files,
// so they are loaded on demand: the first paint does not wait for them, and
// the bundle gate measures what the first paint needs. The service worker
// still precaches both modules, so attaching and exporting keep working offline.
let artefactsModule=null;
const loadArtefacts=async()=>artefactsModule||(artefactsModule=await import('./artefacts.mjs'));
import {showSessionGate} from './session-gate.mjs';
import {StateStore} from './storage.mjs';
import {resolveArchiveMode} from './archive-mode.mjs';
import {ArchiveWriteBoundary} from './archive-write.mjs';
import {gaps,passport,rarity,TAXONOMY_VERSION} from './discovery.mjs';
import {versionLabel} from './domain/freshness.mjs';
import {activeAircraftRegistry,activeAirlineRegistry,lifecycleFacts} from './domain/registry.mjs';
import {airportAliases,airportSuggestionRows,airlineSuggestionRows,aircraftSuggestionRows,ensureAirportAliases} from './domain/suggestions.mjs';
import {attachEntityCombobox,createSuggestionIndex} from './shell/entity-combobox.mjs';
import {readServerFlag,writeServerFlag,readMirror,writeMirror,registerServiceWorker} from './offline.mjs';
import {byId,queryAll} from './shell/dom.mjs';
import {countUp} from './motion.mjs';
import {WISH_KINDS,findWish} from './domain/wishes.mjs';
import {addWish,mountWishlist,prefillResearch,renderWishlist} from './explore.mjs';
import {firstConfirmedLeg,firstLegSummary} from './first-run.mjs';
registerServiceWorker();
const $=byId, el=(tag,t,cls,glyph)=>{const e=document.createElement(tag);if(t!==undefined)e.textContent=t;if(cls)e.className=cls;if(glyph)e.append(icon(glyph,'glyph-trail'));return e}, svg=(tag,attrs)=>{const e=document.createElementNS('http://www.w3.org/2000/svg',tag);Object.entries(attrs).forEach(([k,v])=>e.setAttribute(k,v));return e};const link=(text,href,glyph)=>{const a=el('a',text,undefined,glyph);a.href=href;return a};
const storage='aerion.v1';let state=blank(),world,airports;export let editing=null;let repository;
export const status=t=>{$('status').textContent=t};
const statusNames={flown:'已飞',scheduled:'计划',cancelled:'取消',diverted:'备降',unknown:'待确认'};
const statusText=(s)=>statusNames[s]||statusNames.unknown;
const statusBadge=(s)=>{const key=statusNames[s]?s:'unknown';return el('span',statusText(key),'status status-'+key)};

let pageNumber=1;const pageSize=20;
let saving=false;
let unlockTimer;
function dismissUnlock(){const panel=$('unlocked');if(!panel)return;panel.hidden=true;panel.replaceChildren();clearTimeout(unlockTimer)}
async function showUnlocks(before, after) {
 const panel = $('unlocked');
 if (!panel) return;
 dismissUnlock();
 const previous = experienceIndex(before), current = experienceIndex(after);
 const fresh = [];
 for (const kind of ['airline','aircraft']) {
  for (const [code, row] of current[kind]) {
   if (row.experienced && !previous[kind].get(code)?.experienced) fresh.push({kind, code});
  }
 }
 // The leg that turned an archive with no confirmed flight into one that has
 // one is named from its own data, whatever else this change lit.
 const leg = firstConfirmedLeg(before, after);
 if (!fresh.length && !leg) return;
 // A live region is announced when its content changes while it is rendered,
 // so the panel is shown first and filled in a later task. A manifest that
 // cannot be read only changes the pictures: every card then says 素材待补.
 panel.hidden = false;
 const token = Symbol('unlock');
 panel.dataset.unlockToken = String(token);
 await new Promise(resolve => setTimeout(resolve, 0));
 if (panel.dataset.unlockToken !== String(token) || panel.hidden) return;
 try {
  if (assetManifestState().state === 'idle') await loadAssetManifest();
 } catch { /* the cards fall back to their typographic plate */ }
 if (panel.dataset.unlockToken !== String(token) || panel.hidden) return;
 const content = document.createDocumentFragment();
 const close = btn(undefined, dismissUnlock);
 close.append(icon('close','glyph-em'));
 close.setAttribute('aria-label','关闭收藏提示');
 content.append(close);
 if (leg) {
  const summary = firstLegSummary(leg, { airportName: code => airports?.get(code)?.[1] || '' });
  content.append(el('p', summary.text, 'unlock-first'));
  if (!fresh.length) content.append(el('p', '这段航程还没有可以点亮的航司或机型：补充实际承运航司或实际机型后，收藏才会亮起。', 'unlock-first'));
 }
 const preview = [fresh[0], fresh.find(item=>item.kind!==fresh[0].kind) || fresh[1]].filter(Boolean);
 for (const {kind,code} of preview) {
  const card = link(undefined,'#/detail/'+kind+'/'+encodeURIComponent(code));
  const plate = el('span',undefined,'reveal');
  plate.dataset.kind = kind;
  const asset = assetFor(kind,code);
  if (asset.state === 'ready') {
   const image = el('img');
   image.alt = '';
   image.src = asset.src;
   plate.dataset.tone = asset.tone;
   plate.append(image);
  } else plate.textContent = code + ' · 素材待补';
  card.append(plate,el('strong',(kind === 'airline' ? '点亮航司 ' : '揭幕机型 ') + code,undefined,'arrow-up-right'));
  content.append(card);
 }
 if (fresh.length > 2) content.append(link('查看全部 '+fresh.length+' 项新收藏','#/hangar','arrow-right'));
 panel.replaceChildren(content);
 // The first-leg sentence is longer than a card, so it stays up longer.
 unlockTimer = setTimeout(dismissUnlock, leg ? 12000 : 6500);
}
async function persist(next){if(offlineReadOnly){status('离线只读：重新连接后即可保存；当前表单内容仍在页面中。');return false}if(window.aerionRole==='viewer'){status('只读成员不能修改档案。请让所有者或编辑成员操作。');return false}if(saving){status('正在保存，请稍候');return false}saving=true;try{const flightsChanged=next.flights!==state.flights;if(flightsChanged)next={...next,missions:next.missions.map(m=>runMission(m,next.flights,airports))};next={...next,audit:auditChanges(state,next)};const before=state.flights;state=await repository.saveLocked(next);render();if(flightsChanged)void showUnlocks(before,state.flights).catch(error=>console.warn('[aerion] 收藏提示未显示：'+error.message));window.dispatchEvent(new Event('aerion-change'));return true}catch(e){status('无法保存：'+e.message+'。请备份后处理浏览器储存。');return false}finally{saving=false}}
// The wishlist is the one place the traveller writes down an intention. It is
// stored with the archive, audited like everything else, and never unlocks a
// collection: its achieved state is derived from confirmed legs on every read.
window.aerionWishlist={
 add:async goal=>{
  const kind=goal?.kind,code=String(goal?.code||'').trim().toUpperCase();
  if(!WISH_KINDS.includes(kind)||!code)throw Error('心愿需要类型和代码。');
  const current=state.wishes||[];
  if(findWish(current,kind,code)){status('心愿单里已经有「'+code+'」。');return null}
  const next=wish({kind,code,note:goal.note});
  const saved=await persist({...state,wishes:[...current,next]});
  if(saved)status('已加入心愿单：'+code+' · 心愿不会解锁任何收藏。');
  return saved?next:null;
 },
 remove:async id=>{
  const current=state.wishes||[];
  if(!current.some(w=>w.id===id))return false;
  const saved=await persist({...state,wishes:current.filter(w=>w.id!==id)});
  if(saved)status('已从心愿单删除。');
  return saved;
 }
};
const load=async name=>{const r=await fetch('data/'+name+'.json');if(!r.ok)throw Error('数据加载失败');return r.json()};
const options=(node,values)=>{const old=node.value;node.replaceChildren(new Option('全部',''),...values.map(v=>new Option(v,v)));if(values.includes(old))node.value=old};
const filtered=()=>state.flights.filter(f=>(!$('year').value||f.date.startsWith($('year').value))&&(!$('carrier').value||carriersOf(f).includes($('carrier').value))&&(!$('type').value||f.aircraftActual===$('type').value));
const atlasStorage='aerion.atlas.v1';
let camera={...PRESETS.world},selectedRoute=null,atlasPage=1,countryPathD='',observedAtlas=null,observedMonths=null;
const atlasPageSize=100,layerById=new Map(LAYERS.map(layer=>[layer.id,layer]));
function worldPathData(){
 if(countryPathD)return countryPathD;
 const parts=[];
 for(const f of world.features){const g=f.geometry;if(!g)continue;const polys=g.type==='Polygon'?[g.coordinates]:g.type==='MultiPolygon'?g.coordinates:[];for(const p of polys){parts.push(p.map(r=>r.map((point,i)=>{const {x,y}=project(point);return (i?'L':'M')+x.toFixed(2)+','+y.toFixed(2)}).join(' ')+' Z').join(' '))}}
 countryPathD=parts.join(' ');
 return countryPathD;
}
function atlasLayerSet(){return [...queryAll('#atlas-layers input:checked')].map(input=>input.value)}
function routeStatusText(route){return [...new Set(route.statuses.map(status=>statusText(status)))].join(' / ')}
function saveAtlasPrefs(){try{localStorage.setItem(atlasStorage,JSON.stringify({camera,layers:atlasLayerSet(),year:$('year').value,carrier:$('carrier').value,type:$('type').value,zoom:$('zoom').value,selectedRoute}))}catch{}}
function restoreAtlasPrefs(){
 try{
  const prefs=JSON.parse(localStorage.getItem(atlasStorage)||'{}');
  if(prefs.camera)camera=normalizeCamera(prefs.camera);
  if(Array.isArray(prefs.layers))for(const input of queryAll('#atlas-layers input'))input.checked=prefs.layers.includes(input.value);
  for(const key of ['year','carrier','type','zoom'])if(prefs[key]!==undefined)$(key).value=prefs[key];
  selectedRoute=prefs.selectedRoute||null;
 }catch{camera={...PRESETS.world};selectedRoute=null}
}
function labelAirports(root,view){
 const compact=root.id!=='map'||window.innerWidth<760;
 for(const {code,x,y,size} of airportLabels(view,compact)){
  const label=svg('text',{x,y,class:'iata-label','font-size':size,'text-anchor':'middle','dominant-baseline':'central','aria-hidden':true});
  label.textContent=code;
  root.append(label);
 }
}
function drawAtlas(rows,focusRoute=null){
 const view=buildAtlas(rows,airports,{camera,layers:atlasLayerSet(),selectedRoute});
 camera=normalizeCamera(view.camera);selectedRoute=view.selected?view.selected.id:null;
 if(focusRoute){const index=view.routes.findIndex(route=>route.id===focusRoute);if(index>=0)atlasPage=Math.floor(index/atlasPageSize)+1}
 atlasPage=Math.min(atlasPage,Math.max(1,Math.ceil(view.routes.length/atlasPageSize)));
 const m=$('map');m.setAttribute('viewBox',view.viewBox);m.replaceChildren();
 m.append(svg('path',{d:worldPathData(),class:'country','fill-rule':'evenodd'}));
 drawObservedNetwork(m);
 for(const group of view.pathGroups)m.append(svg('path',{d:group.d,class:'route route-'+group.layer,'data-layer':group.layer}));
 if(view.selected)m.append(svg('path',{d:view.selected.d,class:'route selected'}));
 for(const route of view.routes){
  const hit=svg('path',{d:route.d,class:'route-hit','data-route':route.id,tabindex:'0',role:'button','aria-label':route.from+' 至 '+route.to+'，'+routeStatusText(route)+'，'+route.flights.length+' 次'});
  hit.addEventListener('click',()=>selectAtlasRoute(route.id));
  hit.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();selectAtlasRoute(route.id)}});
  m.append(hit);
 }
 for(const cluster of view.clusters){
  if(cluster.count>1){
   const group=svg('g',{class:'airport-cluster-group',tabindex:'0',role:'button','aria-label':cluster.count+' 座相邻机场：'+cluster.codes.slice(0,6).join('、')});
   group.append(svg('circle',{cx:cluster.x,cy:cluster.y,r:cluster.radius,class:'airport-cluster'}));
   const label=svg('text',{x:cluster.x,y:cluster.y+2.5,class:'airport-cluster-label'});label.textContent=cluster.count;group.append(label);
   group.addEventListener('click',()=>zoomToCluster(cluster));
   group.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();zoomToCluster(cluster)}});
   m.append(group);
  }else{
   const airport=airports.get(cluster.codes[0]),dot=svg('circle',{cx:cluster.x,cy:cluster.y,r:cluster.radius,class:'airport'}),title=svg('title',{});
   title.textContent=cluster.codes[0]+' · '+airport[1];dot.append(title);m.append(dot);
  }
 }
 labelAirports(m,view);
 // The status line is the live count: it follows the camera, the filters and
 // the layers. The notice keeps the boundary of what the map shows.
 $('map-status').textContent=view.routes.length+' 条航线 · '+view.airports+' 座机场 · '+view.clusters.length+' 个点位'+(observedAtlas&&$('atlas-observed-toggle').checked?' · 观测网 '+observedAtlas.routes.length+' 条':'');
 $('atlas-notice').textContent=view.notice;
 $('atlas-count').textContent=view.routes.length+' 条航线 · '+view.flights+' 段记录 · '+view.airports+' 座机场；列表与地图使用同一筛选与图层。';
 renderAtlasRows(view);renderAtlasDetail(view);saveAtlasPrefs();
}
// The route map has one home per edition: beside the title in the journal,
// where a cover picture would sit, and in the register grid in the other two.
// One element is moved instead of drawn twice, so the page never shows two
// maps of the same ledger and the drawing is paid for once.
function placeRouteMap(){
 const block=$('route-overview');if(!block)return;
 const journal=document.documentElement.dataset.edition==='journal';
 const home=journal?$('journey-cover'):$('journey-registers');
 if(!home||block.parentElement===home)return;
 if(journal)home.append(block);else home.prepend(block);
}
window.addEventListener('aerion-edition',placeRouteMap);
function drawCoverMap(rows=filtered()){
 placeRouteMap();
 const root=$('desk-map');if(!root)return;
 const view=buildAtlas(rows,airports,{camera:{...PRESETS.world},layers:['flown','planned','historical','unknown'],selectedRoute:null});
 root.setAttribute('viewBox',view.viewBox);root.replaceChildren();
 root.append(svg('path',{d:worldPathData(),class:'country','fill-rule':'evenodd'}));
 for(const group of view.pathGroups)root.append(svg('path',{d:group.d,class:'route route-'+group.layer,'data-layer':group.layer}));
 for(const cluster of view.clusters){
  const airport=airports.get(cluster.codes[0]),dot=svg('circle',{cx:cluster.x,cy:cluster.y,r:Math.max(2.2,cluster.radius),class:'airport'}),title=svg('title',{});
  title.textContent=cluster.count>1?cluster.count+' 座相邻机场':cluster.codes[0]+' · '+airport[1];dot.append(title);root.append(dot);
 }
 labelAirports(root,view);
}
function renderAtlasRows(view){
 const body=$('atlas-rows');body.replaceChildren();
 const start=(atlasPage-1)*atlasPageSize,routes=view.routes.slice(start,start+atlasPageSize);
 for(const route of routes){
  const tr=el('tr');tr.dataset.route=route.id;tr.setAttribute('aria-selected',route.id===selectedRoute?'true':'false');
  const name=el('td'),choose=el('button',route.from+' → '+route.to,'secondary');choose.type='button';choose.dataset.routeRow=route.id;choose.onclick=()=>selectAtlasRoute(route.id);name.append(choose);
  const action=el('td');action.append(link('机场详情','#/detail/airport/'+route.to,'arrow-right'));
  tr.append(name,el('td',routeStatusText(route)),el('td',String(route.flights.length)),el('td',formatNumber(Math.round(route.km))),action);body.append(tr);
 }
 if(!routes.length){const tr=el('tr'),td=el('td','当前筛选下没有航线。','muted');td.colSpan=5;tr.append(td);body.append(tr)}
 const pages=Math.max(1,Math.ceil(view.routes.length/atlasPageSize)),pagination=$('atlas-pagination');pagination.replaceChildren();
 if(pages>1)pagination.append(btn('上一页',()=>{atlasPage=Math.max(1,atlasPage-1);drawAtlas(filtered())}),el('span',atlasPage+' / '+pages+' 页 · '+view.routes.length+' 条'),btn('下一页',()=>{atlasPage=Math.min(pages,atlasPage+1);drawAtlas(filtered())}));
 pagination.hidden=pages<=1;
}
function renderAtlasDetail(view){
 const root=$('atlas-detail'),route=view.selected;
 if(!route){root.replaceChildren(el('p','点选地图上的航线或下方记录，查看飞行详情。','muted'));return}
 const layer=layerById.get(route.layer);
 root.replaceChildren(el('p',route.from+' → '+route.to,'eyebrow'),el('h3',routeStatusText(route)+' · '+route.flights.length+' 段记录'),el('p',formatNumber(Math.round(route.km))+' km 大圆估算 · 图层：'+(layer?layer.label+'（'+layer.marker+'）':route.layer),'muted'));
 const list=el('ul');for(const f of route.flights.slice(0,8))list.append(el('li',f.date+' · '+(f.marketingCarrier||'航司未知')+' '+(f.flightNumber||'')+' · '+(f.aircraftActual||'机型未知')+' · '+statusText(f.status)));if(route.flights.length>8)list.append(el('li','…另有 '+(route.flights.length-8)+' 段记录','muted'));
 root.append(list,el('p','这些是私人档案记录；大圆距离不是实飞轨迹，也不证明航线当前可订。机场坐标来源：OurAirports。','muted'),link('查看 '+route.to+' 机场资料','#/detail/airport/'+route.to,'arrow-right'));
}
function drawObservedNetwork(root){
 if(!observedAtlas||!$('atlas-observed-toggle')?.checked)return;
 for(const route of observedAtlas.routes){
  if(!route.mapped)continue;
  const d=pathForSegments(arc([null,null,route.fromPoint[1],route.fromPoint[0]],[null,null,route.toPoint[1],route.toPoint[0]],48));
  if(!d)continue;
  const path=svg('path',{d,class:'observed-route'});
  const title=svg('title',{});
  title.textContent=route.from+' → '+route.to+' · '+route.observations+' 条观测 · '+route.departuresPerformed+' 班次 · 历史报告';
  path.append(title);root.append(path);
 }
}
async function loadObservedAtlas(){
 const toggle=$('atlas-observed-toggle'),select=$('atlas-observed-month');
 if(!toggle.checked){
  observedAtlas=null;$('atlas-observed-table').hidden=true;$('atlas-observed-metrics').replaceChildren();
  $('atlas-observed-summary').textContent='观测网络已隐藏。打开开关后读取最近观测月。';drawAtlas(filtered());return;
 }
 try{
  if(!observedMonths){
   const data=await api('observations/months');
   observedMonths=(data.months||[]).map(entry=>entry.month).reverse();
   select.replaceChildren(...observedMonths.map(month=>new Option(month,month)));
   select.value=observedMonths[0];
  }
  const month=select.value||observedMonths?.[0];
  if(!month){$('atlas-observed-summary').textContent='没有可用的观测月份。';return}
  $('atlas-observed-summary').textContent='正在读取 '+month+' 观测网络…';
  const data=await api('intelligence/atlas?limit=60&month='+encodeURIComponent(month));
  observedAtlas=data;renderObservedPanel(data);drawAtlas(filtered());
 }catch(error){
  observedAtlas=null;$('atlas-observed-table').hidden=true;$('atlas-observed-metrics').replaceChildren();
  $('atlas-observed-summary').textContent='观测网络暂不可用：'+error.message;drawAtlas(filtered());
 }
}
function renderObservedPanel(data){
 const summary=data.summary,percent=value=>value==null?'—':(value*100).toFixed(1)+'%';
 $('atlas-observed-summary').textContent=data.month+' · '+formatNumber(summary.observations)+' 条观测行 · '+formatNumber(summary.routes)+' 条双向合并航线 · '+formatNumber(summary.mappedRoutes)+' 条可绘制 · 载运率 '+percent(summary.loadFactor)+'。历史报告，不是个人飞行或当前班表。';
 const metrics=$('atlas-observed-metrics');metrics.replaceChildren();
 for(const [label,value] of [['观测航段',formatNumber(summary.observations)],['执行班次',formatNumber(summary.departuresPerformed)],['座位',formatNumber(summary.seats)],['旅客',formatNumber(summary.passengers)],['载运率',percent(summary.loadFactor)]]){
  const metric=el('div',undefined,'metric');metric.append(el('span',label),el('strong',value));metrics.append(metric);
 }
 $('atlas-observed-caption').textContent=data.month+' 双向合并的观测航线，按执行班次排序（返回前 '+data.routes.length+' 条，共 '+formatNumber(summary.routes)+' 条）。';
 $('atlas-observed-table').hidden=false;
 const body=$('atlas-observed-body');body.replaceChildren();
 for(const route of data.routes.slice(0,20)){
  const tr=el('tr');
  const name=el('td',route.from+' → '+route.to);
  const action=el('td');action.append(link('机场详情','#/detail/airport/'+route.to,'arrow-right'));
  tr.append(name,el('td',formatNumber(route.observations)),el('td',formatNumber(route.departuresPerformed)),el('td',percent(route.loadFactor)),el('td',route.km==null?'—':formatNumber(Math.round(route.km))),action);
  body.append(tr);
 }
 if(!data.routes.length){const tr=el('tr'),td=el('td','该月没有可返回的观测航线。','muted');td.colSpan=6;tr.append(td);body.append(tr)}
}
function selectAtlasRoute(id){
 selectedRoute=id;drawAtlas(filtered(),id);
 // The row is rebuilt synchronously by drawAtlas, so the focus is restored in
 // the same task. A deferred focus leaves a frame in which the keyboard belongs
 // to the document body and can race the next interaction.
 const row=$('atlas-rows')?.querySelector('[data-route-row="'+id+'"]');if(row)row.focus();
}
function zoomToCluster(cluster){
 const points=cluster.codes.map(code=>{const airport=airports.get(code);return project([airport[3],airport[2]])});
 const minX=Math.min(...points.map(point=>point.x)),maxX=Math.max(...points.map(point=>point.x)),minY=Math.min(...points.map(point=>point.y)),maxY=Math.max(...points.map(point=>point.y));
 const w=Math.max(60,(maxX-minX)*3,(maxY-minY)*6),h=w/2;
 camera=normalizeCamera({x:(minX+maxX)/2-w/2,y:(minY+maxY)/2-h/2,w,h});$('zoom').value='';
 applyCamera();
}
function applyCamera(){const m=$('map');if(m)m.setAttribute('viewBox',cameraViewBox(camera));saveAtlasPrefs()}
function zoomAtlas(factor){camera=zoomCamera(camera,factor);$('zoom').value='';applyCamera()}
function panAtlas(dx,dy){camera=panCamera(camera,dx,dy);$('zoom').value='';applyCamera()}

function btn(label,action){const b=el('button',label);b.type='button';b.addEventListener('click',action);return b}
const cabinNames={F:'头等',J:'公务',W:'超级经济',Y:'经济'};
const sourceNames={user:'手动记录',import:'导入',evidence:'证据补充'};
// The two facts of schema v4, in the traveller's words. The status is what the
// traveller said; these are what the ledger can show about the flight and about
// the traveller being on it.
const occurrenceNames={exists:'航班存在',operated:'已执飞',cancelled:'已取消',diverted:'已备降',unknown:'未知'};
const experienceNames={confirmed_by_traveller:'乘客已确认',evidenced:'有证据表明乘客在场',unconfirmed:'未确认',disputed:'有争议'};
// The clock of a leg, shown only when the leg states one. A missing half reads
// as "时间未记录"; nothing is inferred from a schedule, and a zone is never
// derived from an airport. The day gap is arithmetic on two stated dates.
const dayGap=(from,to)=>Math.round((Date.parse(to+'T00:00:00Z')-Date.parse(from+'T00:00:00Z'))/864e5);
function legClock(r){
  const dep=r.departureTime,arr=r.arrivalTime,gap=r.arrivalDate&&r.date?dayGap(r.date,r.arrivalDate):0;
  const plus=gap>0?' (+'+gap+')':'';
  if(!dep&&!arr)return r.arrivalDate?'到达日期 '+r.arrivalDate+plus:'';
  return (dep||'时间未记录')+' → '+(arr||'时间未记录')+plus;
}
function journeyFields(r){
 const rows=[];
 const flight=[r.marketingCarrier,r.flightNumber].filter(Boolean).join(' ');
 rows.push(['航班',flight||'未记录']);
 const clock=legClock(r);
 if(clock)rows.push(['时刻',clock]);
 if(r.departureZone||r.arrivalZone)rows.push(['时区',[r.departureZone&&'出发 '+r.departureZone,r.arrivalZone&&'到达 '+r.arrivalZone].filter(Boolean).join(' · ')]);
 if(r.operatingCarrier&&r.operatingCarrier!==r.marketingCarrier)rows.push(['实际承运',r.operatingCarrier]);
 rows.push(['机型',equipmentChanged(r)?'计划 '+r.aircraftPlanned+' → 实际 '+r.aircraftActual:(r.aircraftActual||r.aircraftPlanned||'未记录')]);
 rows.push(['舱位',r.cabin?cabinNames[r.cabin]+' '+r.cabin:'未记录']);
 if(r.registration)rows.push(['注册号',r.registration]);
 if(r.seat)rows.push(['座位',r.seat]);
 const km=distance(airports.get(r.from),airports.get(r.to));
 rows.push(['估算距离',Number.isFinite(km)?formatNumber(Math.round(km))+' km':'未知']);
 rows.push(['航班事实',occurrenceNames[r.occurrence]||'未知']);
 rows.push(['乘客经历',experienceNames[r.experience]||'未知']);
 const source=r.source?{kind:r.source.kind,ref:r.source.ref}:null;
 rows.push(['来源',source?(sourceNames[source.kind]||source.kind)+(source.ref?' · '+source.ref:''):'未知']);
 if(r.note)rows.push(['备注',r.note]);
 return rows;
}
const hostedWorkspace=()=>window.aerionService===true&&window.aerionSession?.mode==='workspace';
const classicBinding=()=>hostedWorkspace()&&window.aerionSession?.workspace?.id&&window.aerionSession?.session?.id?{workspace:window.aerionSession.workspace.id,session:window.aerionSession.session.id}:null;
const classicAttachmentRepository=()=>({
 load:async()=>repository.load(),
 saveLocked:async next=>{
  if(saving)throw Error('正在保存，请稍候');
  saving=true;
  try{
   const flightsChanged=next.flights!==state.flights;
   if(flightsChanged)next={...next,missions:next.missions.map(m=>runMission(m,next.flights,airports))};
   next={...next,audit:auditChanges(state,next)};
   return await repository.saveLocked(next);
  }finally{saving=false}
 }
});
function attachmentSaveMessage(error){
 if(!error)return '未知错误';
 switch(error.code){
  case 'leg_missing':return '所选航段已不存在，请刷新档案后重试。';
  case 'read_only':return '只读成员不能修改档案。请让所有者或编辑成员操作。';
  case 'binding_required':return '会话已变更，请重新载入档案。';
  case 'too_large':case 'unsupported_type':case 'invalid_size':case 'invalid_file':case 'file_read_failed':return error.message;
  case 'checksum_mismatch':return '附件上传后校验失败'+(error.recovery?'，无法清理已上传文件，请刷新后检查。':'');
  case 'attachment_exists':return '附件已经存在。';
  case 'upload_rejected':case 'save_rejected':return (error.message||'附件保存失败')+(error.cause?.message?'：'+error.cause.message:'');
  case 'save_not_committed':return '无法保存档案：'+(error.cause?.message||error.message);
  case 'upload_uncertain':case 'save_uncertain':return '保存结果未确认，请重新载入档案确认后再重试。';
  case 'device_store_failed':return '无法保存本地附件文件：'+(error.cause?.message||error.message);
  default:return error.message||'附件添加失败';
 }
}
async function loadVerifiedAttachment(artifact){
 const artefacts=await loadArtefacts();
 let bytes=null,contentType=artefacts.legBinding(artifact)?.contentType||'';
 try{
  if(hostedWorkspace()){const got=await hostedArtefactContent(artifact.id,{binding:classicBinding()});bytes=got.bytes;contentType=got.contentType||contentType}
  else{const record=await artefacts.getDeviceBlob(artifact.id);bytes=record?.bytes||null;contentType=record?.contentType||contentType}
 }catch{bytes=null}
 const verified=artefacts.verifyBlob(artifact,bytes);
 return {...verified,bytes,contentType};
}
async function attachFileToLeg(leg,input){
 const file=input.files?.[0];input.value='';if(!file)return;
 try{
  if(offlineReadOnly){status('离线只读：重新连接后即可添加附件。');return}
  if(window.aerionCapabilities&&window.aerionCapabilities.attachments!==true){status('当前模式不支持添加附件。');return}
  if(window.aerionRole==='viewer'){status('只读成员不能修改档案。请让所有者或编辑成员操作。');return}
  const hosted=hostedWorkspace();
  const {saveLegAttachment}=await import('./attachment-save.mjs');
  const result=await saveLegAttachment({
   repository:classicAttachmentRepository(),
   state,
   mode:hosted?'hosted':'device',
   role:hosted?(window.aerionRole||window.aerionSession?.role||'viewer'):'local',
   binding:hosted?classicBinding():null,
   legId:leg.id,
   file,
   uploadBound:hosted?window.aerionSession?.uploadMaxBytes:undefined,
  });
  state=result.state;render();window.dispatchEvent(new Event('aerion-change'));
  status(hosted?'附件已上传到工作区。':'附件已保存在此设备；档案只保留元数据。');
 }catch(error){status('附件添加失败：'+attachmentSaveMessage(error))}
}
async function downloadAttachment(artifact){
 try{
  const artefacts=await loadArtefacts();
  const loaded=await loadVerifiedAttachment(artifact);
  if(loaded.status!=='ok'){status('文件缺失 · SHA-256 '+loaded.hash);return}
  const ext=artefacts.extensionFor(loaded.contentType);
  download(artifact.id+'.'+ext,loaded.bytes,loaded.contentType||'application/octet-stream');
  status('已校验哈希并下载附件。');
 }catch(error){status('附件下载失败：'+error.message)}
}
async function deleteAttachment(artifact){
 if(window.aerionCapabilities&&window.aerionCapabilities.attachments!==true){status('当前模式不支持删除附件。');return}
 if(!confirm('删除这个附件及其文件？'))return;
 try{
  const artefacts=await loadArtefacts();
  if(hostedWorkspace()){
   await deleteHostedArtefact(artifact.id,{binding:classicBinding()});
   if(!(await persist(artefacts.withoutAttachment(state,artifact.id))))status('无法保存档案删除。');
   else status('附件与文件已删除。');
   return;
  }
  const record=await artefacts.getDeviceBlob(artifact.id);
  await artefacts.deleteDeviceBlob(artifact.id);
  try{
   const saved=await persist(artefacts.withoutAttachment(state,artifact.id));
   if(!saved&&record)await artefacts.putDeviceBlob(record.id,record.bytes,record.contentType).catch(()=>{});
   else if(saved)status('附件与文件已删除。');
  }catch(error){if(record)await artefacts.putDeviceBlob(record.id,record.bytes,record.contentType).catch(()=>{});throw error}
 }catch(error){status('删除附件失败：'+error.message)}
}
async function deleteLegWithAttachments(leg){
 const artefacts=await loadArtefacts();
 const bound=artefacts.artifactsForLeg(state,leg.id);
 if(offlineReadOnly){status('离线只读：重新连接后即可删除。');return}
 if(bound.length&&window.aerionCapabilities&&window.aerionCapabilities.attachments!==true){status('当前模式不支持删除附件。');return}
 if(window.aerionRole==='viewer'){status('只读成员不能修改档案。请让所有者或编辑成员操作。');return}
 if(!confirm(bound.length?'删除这条飞行及其 '+bound.length+' 个附件？':'删除这条飞行？'))return;
 const records=new Map();
 if(!hostedWorkspace()&&bound.length)for(const artifact of bound){const record=await artefacts.getDeviceBlob(artifact.id);if(record)records.set(artifact.id,record)}
 try{
  for(const artifact of bound){
   if(hostedWorkspace())await deleteHostedArtefact(artifact.id,{binding:classicBinding()});
   else await artefacts.deleteDeviceBlob(artifact.id);
  }
  let next={...state,flights:state.flights.filter(x=>x.id!==leg.id)};
  for(const artifact of bound)next=artefacts.withoutAttachment(next,artifact.id);
  const saved=await persist(next);
  if(!saved){if(!hostedWorkspace())for(const [id,record] of records)await artefacts.putDeviceBlob(id,record.bytes,record.contentType).catch(()=>{});status('无法保存删除。');}
 }catch(error){
  if(!hostedWorkspace())for(const [id,record] of records)await artefacts.putDeviceBlob(id,record.bytes,record.contentType).catch(()=>{});
  status('删除飞行失败：'+error.message);
 }
}
function attachmentSection(leg){
 const section=el('section',undefined,'attachments');
 const head=el('div',undefined,'attachment-head');
 head.append(el('h4','附件'),el('span','图片 / PDF · 元数据在档案，文件在本机','muted attachment-note'));
 const label=el('label','添加附件（图片 / PDF，单个不超过 25 MB）','button secondary attach-button');
 const input=el('input');input.type='file';input.className='attach-input';input.hidden=true;input.accept='image/jpeg,image/png,image/webp,image/gif,application/pdf';input.setAttribute('aria-label','为 '+leg.date+' '+leg.from+' 至 '+leg.to+' 添加图片或 PDF 附件（单个不超过 25 MB）');
 input.onchange=()=>attachFileToLeg(leg,input);
 label.append(input);
 head.append(label);
 section.append(head);
 loadArtefacts().then(artefacts=>{
  const items=artefacts.artifactsForLeg(state,leg.id);
  if(!items.length){section.append(el('p','尚无附件。','muted attachment-empty'));return}
  const list=el('ul',undefined,'attachment-list');
  for(const artifact of items){
   const item=el('li',undefined,'attachment');item.dataset.artifactId=artifact.id;
   const preview=el('div',undefined,'attachment-preview');
   const info=el('div',undefined,'attachment-info');
   const kind=artefacts.KIND_LABELS[artifact.kind]||artifact.kind;
   info.append(el('strong',kind+' · '+formatNumber(artifact.bytes)+' 字节'),el('small',artifact.id,'attachment-id'));
   const actions=el('div',undefined,'attachment-actions');
   const dl=btn(artifact.kind==='image'?'下载图片':'下载 PDF',()=>downloadAttachment(artifact));dl.className='secondary';actions.append(dl,btn('删除',()=>deleteAttachment(artifact)));
   info.append(actions);
   item.append(preview,info);
   list.append(item);
   loadVerifiedAttachment(artifact).then(loaded=>{
    if(!item.isConnected)return;
    if(loaded.status!=='ok'){
     preview.replaceChildren(el('p','文件缺失','attachment-missing'),el('code','SHA-256 '+loaded.hash,'attachment-hash'));
     item.dataset.state='missing';
     return;
    }
    item.dataset.state='ready';
    if(artifact.kind==='image'){
     const img=el('img',undefined,'attachment-thumb');img.alt='附件图片 '+artifact.id;
     const url=URL.createObjectURL(new Blob([loaded.bytes],{type:loaded.contentType||'image/jpeg'}));
     img.src=url;
     img.onload=()=>URL.revokeObjectURL(url);
     preview.append(img);
    }else{
     preview.append(el('span','PDF','attachment-pdf'));
    }
   }).catch(()=>{});
  }
  section.append(list);
 }).catch(()=>{});
 return section;
}
function journeyRecord(r){
 const item=el('li',undefined,'record journey-record');
 const time=el('time',undefined,'journey-date');time.dateTime=r.date;
 const carrier=experiencedCarrier(r);
 time.append(el('span','AERION'),el('b',r.flightNumber||carrier.code||'—'),el('span',r.date));
 const body=el('div',undefined,'journey-body');
 const header=el('div',undefined,'ticket-header');
 // The stamp says what the traveller said. The passenger experience is marked
 // on the pass only when it says something the status does not; both facts are
 // always rows in the details list, never carried by colour alone.
 const experienceMark=r.experience&&r.experience!==factsFor(r.status).experience?el('span',experienceNames[r.experience]||r.experience,'experience-mark'):null;
 header.append(el('span','BOARDING PASS  /  纪念票'),statusBadge(r.status),...(experienceMark?[experienceMark]:[]));
 const route=el('strong',undefined,'journey-route');
 const arrow=el('span',undefined,'journey-arrow');arrow.append(icon('plane','glyph-em'));route.append(el('b',r.from),arrow,el('b',r.to));
 const meta=el('div',undefined,'journey-meta');
 const km=distance(airports.get(r.from),airports.get(r.to));
 for(const [label,value] of [[carrier.assumed?'票面航司':'承运',carrier.code],['实际机型',r.aircraftActual],['座位',r.seat],['估算航距',Number.isFinite(km)?formatNumber(Math.round(km))+' km':'']]){
  const field=el('div');
  field.append(el('small',label),el('b',value||'—'));
  meta.append(field);
 }
 body.append(header,route,meta);
 if(equipmentChanged(r))body.append(el('small','计划 '+r.aircraftPlanned+' → 实际 '+r.aircraftActual));
 const details=el('details',undefined,'journey-details');
 const summary=el('summary','详情');
 summary.setAttribute('aria-label','查看 '+r.date+' '+r.from+' 至 '+r.to+' 的详情');
 details.append(summary);
 const list=el('dl',undefined,'journey-fields');
 for(const [term,value] of journeyFields(r))list.append(el('dt',term),el('dd',value));
 details.append(list);
 details.append(attachmentSection(r));
 const actions=el('div',undefined,'journey-actions');
 const stripes=el('i',undefined,'ticket-stripes');
 stripes.setAttribute('aria-hidden','true');
 actions.append(stripes);
 const share=isConfirmed(r)?btn('分享卡',()=>shareFlight(r)):null;if(share)share.className='secondary';
 const mark=r.status==='unknown'?btn('确认已飞',()=>confirmFlown([r])):null;
 actions.append(btn('编辑',()=>edit(r)),...(share?[share]:[]),...(mark?[mark]:[]),btn('删除',()=>deleteLegWithAttachments(r)));
 item.append(time,body,actions,details);
 return item;
}
// A status is the user's own assertion, so it is never inferred: an imported
// row without a status stays "unknown" until the user says it was flown. A row
// dated after today cannot have been flown, so it is never offered here.
async function confirmFlown(rows){
 const today=todayISO(),eligible=rows.filter(r=>r.status==='unknown'&&r.date<=today),future=rows.length-eligible.length;
 if(!eligible.length){status(future?'日期在今天之后的记录不能标记为已飞':'没有待确认的记录');return}
 const message='将 '+eligible.length+' 段待确认记录标记为已飞？只有你确认飞过的航段才会计入收藏、统计与护照。'+(future?'另有 '+future+' 段日期在今天之后，保持不变。':'');
 if(!confirm(message))return;
 const ids=new Set(eligible.map(r=>r.id)),now=new Date().toISOString();
 // Confirming is the traveller's own statement, so the form states no fact of
 // its own: the occurrence and the experience are derived from "flown", and
 // nothing evidence recorded is carried over by accident.
 const flights=state.flights.map(f=>ids.has(f.id)?applyUserEdit(f,{...f,status:'flown',occurrence:undefined,experience:undefined},airports,{now}):f);
 if(await persist({...state,flights}))status('已确认 '+eligible.length+' 段为已飞'+(future?'；'+future+' 段日期在今天之后未改动':''));
}
function journeySummary(rows){
 const totals=ledgerStats(rows,airports);
 const count=status=>rows.filter(x=>x.status===status).length;
 const parts=['共 '+formatNumber(rows.length)+' 段记录'];
 if(totals.flights)parts.push('已飞 '+formatNumber(totals.flights));
 if(count('scheduled'))parts.push('计划 '+formatNumber(count('scheduled')));
 if(count('cancelled'))parts.push('取消 '+formatNumber(count('cancelled')));
 if(totals.pending)parts.push('待确认 '+formatNumber(totals.pending));
 parts.push('已飞估算 '+formatNumber(totals.km)+' km');
 if(totals.unlocated)parts.push(formatNumber(totals.unlocated)+' 段无法定位距离');
 return parts.join(' · ');
}
let ledgerYearFilter='';
function renderYearRail(records){
 const root=$('ledger-years');if(!root)return;
 const years=[...new Set(records.map(r=>(r.date||'').slice(0,4)).filter(Boolean))].sort().reverse();
 const all=btn('全部',()=>{ledgerYearFilter='';pageNumber=1;render()});if(!ledgerYearFilter)all.classList.add('on');
 root.replaceChildren(all,...years.map(year=>{const b=btn(year,()=>{ledgerYearFilter=ledgerYearFilter===year?'':year;pageNumber=1;render()});if(ledgerYearFilter===year)b.classList.add('on');return b}));
}
function renderJourney(records){
 const pageCount=Math.max(1,Math.ceil(records.length/pageSize));
 pageNumber=Math.min(pageNumber,pageCount);
 const start=(pageNumber-1)*pageSize,page=records.slice(start,start+pageSize);
 const summary=$('ledger-summary');
 if(summary)summary.textContent=records.length?journeySummary(records):'尚无飞行记录';
 const pendingBar=$('ledger-pending');
 if(pendingBar){
  const pending=window.aerionRole==='viewer'?[]:records.filter(r=>r.status==='unknown'&&r.date<=todayISO());
  pendingBar.replaceChildren();
  pendingBar.hidden=!pending.length;
  if(pending.length){
   const mark=btn('确认这 '+formatNumber(pending.length)+' 段为已飞',()=>confirmFlown(pending));mark.className='secondary';
   pendingBar.append(el('span','这 '+formatNumber(pending.length)+' 段待确认记录不会计入收藏、统计与护照。','muted'),mark);
  }
 }
 const nodes=[],groups=new Map();
 for(const r of page){const year=(r.date||'').slice(0,4)||'日期未知';if(!groups.has(year))groups.set(year,[]);groups.get(year).push(r)}
 for(const [year,rows] of groups){
  const section=el('section',undefined,'journey-year'),head=el('h3',year,'journey-year-title'),totals=stats(rows,airports);
  head.append(el('small',formatNumber(rows.length)+' 段 · 已飞 '+formatNumber(totals.flights),'journey-year-meta'));
  const list=el('ol',undefined,'journey-list');
  for(const r of rows)list.append(journeyRecord(r));
  section.append(head,list);nodes.push(section);
 }
 if(!records.length){
  const empty=el('div',undefined,'journey-empty');
  empty.append(el('strong','还没有飞行记录'),el('p','手动添加航段，或导入已有的 CSV 文件或 JSON 备份。','muted'));
  const actions=el('div',undefined,'tools');
  actions.append(btn('记录第一段飞行',()=>{location.hash='#/add'}),btn('导入已有记录',()=>$('import').click()));
  empty.append(actions);nodes.push(empty);
 }
 $('flights').replaceChildren(...nodes);
 const first=btn('上一页',()=>{pageNumber=Math.max(1,pageNumber-1);render()});
 const next=btn('下一页',()=>{pageNumber=Math.min(pageCount,pageNumber+1);render()});
 first.disabled=pageNumber<=1;next.disabled=pageNumber>=pageCount;
 $('pagination').hidden=!records.length;
 $('pagination').replaceChildren(first,el('span',records.length?'第 '+formatNumber(start+1)+'–'+formatNumber(start+page.length)+' 条，共 '+formatNumber(records.length)+' 条 · 第 '+pageNumber+' / '+pageCount+' 页':'无记录'),next);
}
// A draft is a memory that is not yet a leg: no date, no airports, no flight
// number. It is stored with the archive and read by nothing that counts — no
// collection, no statistic, no passport and no share card ever sees it.
let draftEditing=null;
function resetDraft(){draftEditing=null;const form=$('draft-form');form.reset();form.hidden=true}
function editDraft(d){draftEditing=d.id;const form=$('draft-form');form.hidden=false;form.elements.dateHint.value=d.dateHint||'';form.elements.carrierHint.value=(d.carrierHints||[])[0]||'';form.elements.text.value=d.text||'';form.elements.dateHint.focus()}
function renderDrafts(){
 const root=$('drafts'),list=$('draft-list');if(!root||!list)return;
 root.hidden=window.aerionRole==='viewer';
 const rows=state.drafts||[];
 list.replaceChildren(...rows.map(d=>{
  const item=el('li',undefined,'draft-row'),text=el('div');
  text.append(el('strong',[d.dateHint,(d.carrierHints||[]).join(' / ')].filter(Boolean).join(' · ')||'未填线索'),el('p',d.text||'（没有文字）','muted'));
  // A draft that came from pasted text carries the words every field was read
  // from, and one whose leg was written names that leg. The hand-written form
  // has no field for either, so it never overwrites them.
  const leg=d.promotedFlightId?(state.flights||[]).find(f=>f.id===d.promotedFlightId):null;
  if(d.status==='promoted')text.append(el('p',leg?'已写入航段：'+leg.date+' '+leg.from+' → '+leg.to:'已写入航段。','muted'));
  else if((d.artifactIds||[]).length)text.append(el('p','来自粘贴解析：草稿不计入任何统计，批准提案后才会写入航段。','muted'));
  const actions=el('div',undefined,'draft-actions');
  if(!(d.artifactIds||[]).length&&d.status!=='promoted')actions.append(btn('编辑',()=>editDraft(d)));
  actions.append(btn('删除',async()=>{if(confirm('删除这条草稿？')){if(await persist({...state,drafts:rows.filter(x=>x.id!==d.id)}))status('草稿已删除')}}));
  item.append(text,actions);
  return item;
 }));
 if(!rows.length)list.append(el('li','还没有草稿。','muted'));
}
async function saveDraft(form){
 const data=Object.fromEntries(new FormData(form)),hint=String(data.carrierHint||'').trim(),now=new Date().toISOString();
 const current=(state.drafts||[]).find(d=>d.id===draftEditing);
 const next=draft({id:draftEditing||undefined,dateHint:data.dateHint,carrierHints:hint?[hint]:[],text:data.text,createdAt:current?.createdAt,updatedAt:now},{now});
 if(await persist({...state,drafts:[...(state.drafts||[]).filter(d=>d.id!==next.id),next]})){resetDraft();status('草稿已保存；草稿不计入任何收藏、统计、护照或分享卡。')}
}
// The paste pipeline. Parsing is local and deterministic: no model, no network.
// What it reads becomes drafts and a proposal, and the proposal writes nothing
// until the traveller approves it. The preview shows the masked text, the
// candidates the parser would not choose between, and the words every field
// was read from.
let ingestParsed=null,ingestPreview=null,searchIndexPromise=null;
const loadSearchIndex=()=>searchIndexPromise||(searchIndexPromise=load('search-index').catch(error=>{searchIndexPromise=null;throw error}));
const ingestFieldLabels={date:'日期',from:'出发机场',to:'到达机场',marketingCarrier:'营销航司',operatingCarrier:'实际承运',flightNumber:'航班号',aircraftPlanned:'计划机型',aircraftActual:'实际机型',cabin:'舱位',bookingClass:'订座舱位',seat:'座位',registration:'注册号',status:'状态',departureTime:'出发时间',arrivalTime:'到达时间',arrivalDate:'到达日期'};
const ingestHowNames={code:'按代码',name:'按全名',substring:'按名称片段',words:'按名称词','words-minus-one':'按名称词（缺一词）'};
function renderIngestRoot(){const root=$('ingest');if(root)root.hidden=window.aerionRole==='viewer'}
function resetIngest(){ingestParsed=null;ingestPreview=null;$('ingest-text').value='';$('ingest-preview').replaceChildren();$('ingest-status').textContent=''}
function renderIngest(){
 const box=$('ingest-preview');box.replaceChildren();
 const parsed=ingestParsed;if(!parsed)return;
 const kinds={};for(const row of parsed.redactions)kinds[row.label]=(kinds[row.label]||0)+1;
 box.append(el('p',parsed.redactions.length?'已遮蔽 '+parsed.redactions.length+' 处（'+Object.entries(kinds).map(([label,count])=>label+' '+count).join('、')+'）。只有遮蔽后的文字会进入档案。':'没有识别到需要遮蔽的个人标识。','muted'));
 for(const warning of parsed.warnings)box.append(el('p',warning,'muted'));
 const list=el('ul',undefined,'draft-list');
 parsed.segments.forEach((segment,index)=>{
  const item=el('li',undefined,'draft-row'),text=el('div');
  text.append(el('strong','第 '+segment.index+' 段 · '+(segment.status==='ready'?'可以提案':'需要你确认')),el('p',segment.text,'muted'));
  const facts=el('ul',undefined,'change-fields');
  for(const span of segment.spans)facts.append(el('li',(ingestFieldLabels[span.field]||span.field)+'：'+span.value+' ← “'+span.quote+'”','change-field'));
  if(facts.childElementCount)text.append(facts);
  for(const field of ['date','from','to']){
   const options=segment.choices[field];if(!options?.length)continue;
   const row=el('div',undefined,'tools'),name=(ingestFieldLabels[field]||field)+'候选';
   row.setAttribute('role','group');row.setAttribute('aria-label',name+(segment.choiceWhy[field]?'（'+ingestHowNames[segment.choiceWhy[field]]+'）':''));
   row.append(el('span',name+(segment.choiceWhy[field]?'（'+ingestHowNames[segment.choiceWhy[field]]+'）':'')+'：'));
   for(const code of options){const pick=btn(code,()=>{if(ingestModule.chooseCandidate(parsed,index,field,code)){refreshIngest();status('已选择 '+code+'；仍未写入任何航段。')}});pick.setAttribute('aria-label',name+' '+code);row.append(pick)}
   text.append(row);
  }
  for(const problem of segment.problems)text.append(el('p',problem,'muted'));
  for(const warning of segment.warnings)text.append(el('p',warning,'muted'));
  item.append(text);list.append(item);
 });
 if(!parsed.segments.length)list.append(el('li','没有识别到可以成为草稿的航段。','muted'));
 box.append(list);
}
function refreshIngest(){
 if(!ingestParsed)return;
 ingestPreview=ingestModule.planIngest(state,ingestParsed,{airports});
 renderIngest();
}
async function parseIngest(){
 const text=$('ingest-text').value;
 if(!text.trim()){status('请先粘贴行程文字。');return}
 const mod=await loadIngest();
 // The bilingual name index is fetched on demand. Without it the parser still
 // reads codes, and the preview says so instead of failing.
 let index=[];
 try{index=(await loadSearchIndex()).airports||[]}catch{index=[]}
 // `ceased` carries what the product knows about carriers that stopped operating under their own name, so a leg dated after that day is flagged for the traveller to confirm — never re-judged.
 ingestParsed=mod.parseItinerary(text,{index,airports,carriers:activeAirlineRegistry().entities,aircraft:activeAircraftRegistry().entities,ceased:lifecycleFacts()});
 refreshIngest();
 const ready=ingestParsed.segments.filter(segment=>segment.status==='ready').length;
 $('ingest-status').textContent='识别到 '+ingestParsed.segments.length+' 段，其中 '+ready+' 段可以提案。尚未写入任何航段。';
}
async function fileIngest(){
 if(!ingestParsed||!ingestPreview){status('请先解析预览。');return}
 try{
  const result=ingestModule.fileIngest(state,ingestPreview,{now:new Date().toISOString()});
  if(result.state===state){status('没有需要记录的变更。');return}
  if(!await persist(result.state))return;
  const message={proposed:'已提交提案：批准之前不会写入任何航段。',duplicate:'这段文字的提案已经在档案里，没有重复提交。',nothing_to_propose:'没有可提案的变更：这些航段已在档案中，或还缺少信息。'}[result.outcome];
  const extra=ingestPreview.needsInput?' 有 '+ingestPreview.needsInput+' 条草稿还缺少信息，已保存为草稿。':'';
  $('ingest-status').textContent=message+extra;
  status(message+extra);
  render();
 }catch(error){status('无法提交：'+error.message)}
}
// The approval queue. Nothing in it is a leg until the traveller approves it: a
// proposal names the leg revision it was computed against, and the commit is a
// compare-and-swap, so a set that has gone stale can never overwrite a newer
// manual edit. A rejected or excluded item is never written.
const changeFieldLabels={date:'日期',status:'状态',occurrence:'航班事实',experience:'乘客经历',from:'出发机场',to:'到达机场',marketingCarrier:'营销航司',operatingCarrier:'实际承运',flightNumber:'航班号',aircraftPlanned:'计划机型',aircraftActual:'实际机型',cabin:'舱位',registration:'注册号',seat:'座位',note:'备注',departureTime:'出发时间',arrivalTime:'到达时间',arrivalDate:'到达日期',departureZone:'出发时区',arrivalZone:'到达时区'};
const changeAuthorNames={traveller:'你',import:'导入',agent:'Agent'};
const changeStatusNames={proposed:'待批准',approved:'已批准',rejected:'已拒绝',applied:'已写入',conflicted:'有冲突'};
const changeReasonNames={stale_revision:'航段在这之后被改过',leg_missing:'航段已不在档案里',leg_exists:'会与已有航段重复',invalid:'值不合法'};
const changeItemPage=20;
const shownChangeItems=new Map();
async function runChange(id,kind,run,done){
 try{
  const result=await run();
  if(result.outcome==='missing'){status('这个提案已经不在档案里。');render();return}
  if(result.state===state){status('没有需要记录的变更。');render();return}
  const entries=[auditEntry(kind,id)];
  if(result.outcome==='conflicted')entries.push(auditEntry('change.conflict',id));
  if(await persist({...result.state,audit:[...(state.audit||[]),...entries]}))done(result);
  else render();
 }catch(error){status('无法处理提案：'+error.message);render()}
}
function renderChangeItem(set,row,index){
 const excluded=(row.status||'proposed')!=='proposed';
 const item=el('li',undefined,'change-item');
 if(excluded)item.dataset.excluded='true';
 const leg=row.legId?(state.flights||[]).find(f=>f.id===row.legId):null;
 item.append(el('p',leg?((leg.date||'日期未知')+' · '+(leg.flightNumber||'无航班号')+' · '+leg.from+' → '+leg.to):('新航段'+(row.row?' · 文件第 '+row.row+' 行':'')),'change-target'));
 const fields=el('ul',undefined,'change-fields');
 for(const change of row.changes){
  const field=el('li',undefined,'change-field');
  const label=el('label',changeFieldLabels[change.field]||change.field,undefined,'arrow-right');
  const input=el('input');
  input.type='text';input.maxLength=500;input.value=change.to??'';input.disabled=excluded||set.status!=='proposed';
  input.addEventListener('change',()=>runChange(set.id,'change.edit',()=>changesModule.editChange(state,set.id,index,change.field,input.value,{airports}),()=>status('已按你的值修改提案；批准之前不会写入档案。')));
  label.append(input);
  field.append(label,el('p',(change.edited?'你改过的值 · ':'')+'原值：'+(change.from||'（空）'),'muted'));
  fields.append(field);
 }
 item.append(fields);
 if(set.status==='proposed'){
  const actions=el('div',undefined,'change-actions');
  actions.append(btn(excluded?'放回这项':'排除这项',()=>runChange(set.id,excluded?'change.include':'change.exclude',()=>changesModule.setItemStatus(state,set.id,index,excluded?'proposed':'rejected'),()=>status(excluded?'这项已放回提案。':'这项已排除：批准时不会写入。'))));
  item.append(actions);
 }
 return item;
}
function renderChangeSet(set){
 const item=el('li',undefined,'change-set');
 item.dataset.changeStatus=set.status;
 const head=el('div',undefined,'change-head');
 head.append(el('strong',(changeAuthorNames[set.author]||set.author)+' · '+(set.source?.ref||'未命名来源')),el('span',changeStatusNames[set.status]||set.status,'change-state'));
 const open=set.items.filter(row=>(row.status||'proposed')==='proposed').length;
 item.append(head,el('p',formatNumber(set.items.length)+' 项变更 · '+formatNumber(open)+' 项待写入 · 提出于 '+formatDateTime(set.createdAt),'muted'));
 const limit=shownChangeItems.get(set.id)||changeItemPage;
 const rows=el('ul',undefined,'change-items');
 set.items.slice(0,limit).forEach((row,index)=>rows.append(renderChangeItem(set,row,index)));
 item.append(rows);
 if(set.items.length>limit){
  const more=el('div',undefined,'change-actions');
  more.append(btn('再显示 '+formatNumber(Math.min(changeItemPage,set.items.length-limit))+' 项',()=>{shownChangeItems.set(set.id,limit+changeItemPage);renderChanges()}));
  item.append(more);
 }
 if(set.status==='conflicted'&&set.conflicts?.length){
  const box=el('ul',undefined,'change-conflicts');
  for(const conflict of set.conflicts.slice(0,10))box.append(el('li','第 '+(conflict.item+1)+' 项 · '+(changeReasonNames[conflict.reason]||conflict.reason)+(conflict.detail?'：'+conflict.detail:'')));
  if(set.conflicts.length>10)box.append(el('li','…另有 '+formatNumber(set.conflicts.length-10)+' 项冲突未显示','muted'));
  item.append(box);
 }
 const actions=el('div',undefined,'change-actions');
 if(set.status==='proposed'){
  actions.append(btn('批准并写入',()=>runChange(set.id,'change.approve',async()=>{
   const committed=changesModule.approveAndCommit(state,set.id,{airports});
   if(committed.outcome!=='applied'||!(set.items||[]).some(item=>item.draftId))return committed;
   // A proposal that came from pasted text names the draft each item came
   // from: once the leg is written the draft says which leg it became.
   const {markPromoted}=await loadIngest();
   const promoted=markPromoted(committed.state,set.id);
   return {...committed,state:promoted.state,promoted:promoted.count};
  },result=>{
   if(result.outcome==='applied')status('已写入 '+formatNumber(result.written)+' 处变更'+(result.promoted?'，'+formatNumber(result.promoted)+' 条草稿已标记为已写入':'')+'；收藏、统计与护照已按新记录更新。');
   else if(result.outcome==='conflicted')status('提案与当前档案不一致，没有写入任何航段：'+(changeReasonNames[result.conflicts[0]?.reason]||'冲突')+'。可以按当前档案重新计算，或拒绝。');
   else status('这个提案没有可写入的变更。');
  })));
 }
 if(set.status==='conflicted'){
  actions.append(btn('按当前档案重新计算',()=>runChange(set.id,'change.rebase',()=>changesModule.rebaseChangeSet(state,set.id,{airports}),result=>{
   if(result.outcome==='proposed')status('提案已按当前档案重新计算，可以再次批准。');
   else if(result.outcome==='conflicted')status('重新计算后仍有冲突：'+(changeReasonNames[result.conflicts[0]?.reason]||'冲突')+'。请拒绝或手动处理。');
   else status('重新计算后没有可写入的变更，提案保持原样。');
  })));
 }
 if(set.status==='proposed'||set.status==='approved'||set.status==='conflicted'){
  actions.append(btn('拒绝',()=>runChange(set.id,'change.reject',()=>changesModule.rejectChangeSet(state,set.id),()=>status('提案已拒绝，档案没有改变。'))));
 }
 if(actions.childElementCount)item.append(actions);
 return item;
}
function renderChanges(){
 const root=$('changes'),list=$('change-list');if(!root||!list)return;
 root.hidden=window.aerionRole==='viewer';
 const sets=state.changeSets||[];
 $('change-clear').hidden=!sets.some(set=>set.status==='applied'||set.status==='rejected');
 if(!sets.length){list.replaceChildren(el('li','还没有待批准的变更。','muted'));return}
 if(!changesModule){list.replaceChildren(el('li','正在加载提案…','muted'));loadChanges().then(renderChanges).catch(error=>status('无法加载提案模块：'+error.message));return}
 list.replaceChildren(...sets.map(renderChangeSet));
}
// Exporting for an older build is a projection, not a copy: the v4-only facts
// and collections have no place in a v3 file, so the traveller is told exactly
// how many records the file will not carry before anything is written.
function exportV3(){
 const drafts=(state.drafts||[]).length,assertions=(state.assertions||[]).length,artifacts=(state.artifacts||[]).length;
 const restated=state.flights.filter(f=>(f.occurrence&&f.occurrence!==factsFor(f.status).occurrence)||(f.experience&&f.experience!==factsFor(f.status).experience)).length;
 if(!confirm('v3 兼容文件不包含：'+drafts+' 条草稿、'+assertions+' 条断言、'+artifacts+' 条证据记录；'+restated+' 段记录上与状态不一致的事实会按状态重新推导。当前档案不会改变。继续导出？'))return;
 download('aerion.v3.private.json',JSON.stringify(downgradeArchive(state,{to:3}),null,2));
 status('已导出 v3 兼容文件；当前档案未改变。');
}
function render(){const pendingRows=state.flights.filter(f=>f.status==='unknown').length;$('data-health').textContent=(window.aerionService?'飞行档案 · ':'此浏览器 · ')+state.flights.length+' 条飞行 · '+state.missions.length+' 个任务'+(pendingRows?' · '+pendingRows+' 条待确认':'')+' · '+(localStorage.getItem(storage+'.previous')?'已保留上一份备份':'尚无历史备份');options($('year'),[...new Set(state.flights.map(f=>f.date.slice(0,4)))].sort().reverse());options($('carrier'),[...new Set(state.flights.flatMap(carriersOf))].sort());options($('type'),[...new Set(state.flights.map(f=>f.aircraftActual).filter(Boolean))].sort());const f=filtered(),s=stats(f,airports);const readout=(key,label,value,unit)=>{const d=el('div',undefined,'metric');d.dataset.metric=key;const strong=el('strong');countUp(strong,value,'journey:'+key);const figure=el('p',undefined,'metric-figure');figure.append(strong);if(unit)figure.append(el('small',unit));const caption=el('span',label);
 const icon=svg('svg',{class:'glyph','aria-hidden':true});icon.append(svg('use',{href:'#i-'+key}));caption.prepend(icon);
 d.append(caption,figure);return d};$('metrics').replaceChildren(readout('flights','飞行次数',s.flights),readout('airports','到访机场',s.airports),readout('airlines','航司',s.airlines),readout('aircraft','机型',s.aircraft),readout('km','估算距离',s.km,'KM'));drawAtlas(f);drawCoverMap(f);
 const q=$('search').value.toLowerCase();const records=f.filter(x=>Object.values(x).join(' ').toLowerCase().includes(q)).sort((a,b)=>b.date.localeCompare(a.date));renderYearRail(records);renderJourney(ledgerYearFilter?records.filter(x=>(x.date||'').startsWith(ledgerYearFilter)):records);renderDrafts();renderChanges();renderIngestRoot();

 $('passport').replaceChildren(...passport(state.flights,airports).map(p=>{const d=el('div',undefined,'collection');d.append(el('b',p.year),el('small',p.flights+' 段 · '+formatNumber(p.km)+' km'),el('small',p.countries+' 个地区 · '+p.aircraft));return d}));if(!$('passport').children.length)$('passport').append(el('p','尚无年度数据','muted'));$('passport-version').textContent=versionLabel(TAXONOMY_VERSION)+' · 仅统计已飞航段';
 const rarityView=rarity(state.flights);if(rarityView.state==='insufficient_sample'){$('rarity-note').textContent=rarityView.reason;$('rarity').replaceChildren()}else{$('rarity-note').textContent='在你的 '+rarityView.denominator+' 段已飞记录中统计；这不是全球稀有度结论。';$('rarity').replaceChildren(...rarityView.items.slice(0,8).map(x=>{const d=el('div',undefined,'collection');d.append(el('b',x.code),el('small',x.count+' 次 · 占 '+x.share+'%'));return d}))}
 $('mission-list').replaceChildren(...state.missions.map(m=>{const d=el('div',undefined,'mission'),info=el('div');info.append(el('strong',m.title),el('p',(m.progress??0)+' / '+m.target+' · '+(m.status==='completed'?'已达成':'进行中'),'muted'));const bar=el('progress');bar.max=m.target;bar.value=Math.min(m.progress||0,m.target);info.append(bar);const details=el('details');details.append(el('summary','运行记录 ('+m.runs.length+')'),...m.runs.slice().reverse().map(r=>el('p',r.at+' · '+r.progress+' · '+r.status,'muted')));info.append(details);const ev=el('details');ev.append(el('summary','研究证据 ('+(m.evidence||[]).length+')'));for(const x of m.evidence||[]){const item=el('p',x.claim+' · '+(x.status==='user-verified'?'用户已核验':'待核验')+' ' ,'muted');const a=el('a','原始来源',undefined,'arrow-up-right');a.href=x.url;a.target='_blank';a.rel='noopener noreferrer';item.append(a);ev.append(item)}const ef=el('form');ef.className='evidence-form';const cl=el('label','研究摘要');const ci=el('input');ci.name='claim';ci.required=true;ci.maxLength=500;cl.append(ci);const ul=el('label','公开来源 HTTPS URL');const ui=el('input');ui.type='url';ui.name='url';ui.required=true;ul.append(ui);const vf=el('label','证据状态');const vs=el('select');vs.name='status';vs.append(new Option('待核验','pending'),new Option('我已核验原文','user-verified'));vf.append(vs);const save=el('button','追加证据');save.type='submit';ef.append(cl,ul,vf,save);ef.onsubmit=async e=>{e.preventDefault();try{const next=addEvidence(m,Object.fromEntries(new FormData(ef)));if(await persist({...state,missions:state.missions.map(x=>x.id===m.id?next:x)}))status('证据已记录；核验标记为用户声明，不代表 Agent 自动认证')}catch(err){status(err.message)}};ev.append(ef);info.append(ev);d.append(info,btn('删除',async()=>{if(confirm('删除任务及其运行记录？'))await persist({...state,missions:state.missions.filter(x=>x.id!==m.id)})}));return d}))
 renderWishlist();
  renderAnnual();
}
let cardAssets;
async function loadCardAssets(){
 if(!cardAssets)cardAssets=Promise.all([fetch('design/wordmark.json').then(r=>{if(!r.ok)throw Error('无法读取字标');return r.json()}),fetch('design/tokens.json').then(r=>{if(!r.ok)throw Error('无法读取设计 token');return r.json()})]).then(([wordmark,tokens])=>({wordmark,colors:tokens.color}),error=>{cardAssets=null;throw error});
 return cardAssets;
}
function annualYear(years){
 const select=$('annual-year'),available=years(state.flights);
 if(!available.length)available.push(String(new Date().getFullYear()));
 if(select.dataset.values!==available.join(',')){
  select.replaceChildren(...available.map(year=>new Option(year,year)));
  select.dataset.values=available.join(',');
 }
 if(!available.includes(select.value))select.value=available[0];
 return select.value;
}
function drawAnnualMap(year){
 const root=$('annual-map');if(!root)return;
 const rows=state.flights.filter(f=>isConfirmed(f)&&(f.date||'').startsWith(year));
 const points=rows.flatMap(f=>[airports.get(f.from),airports.get(f.to)]).filter(Boolean).map(a=>project([a[3],a[2]]));
 let camera={...PRESETS.world};
 if(points.length){
  const rect=root.getBoundingClientRect(),ratio=rect.width&&rect.height?rect.width/rect.height:2;
  const xs=points.map(p=>p.x),ys=points.map(p=>p.y),minX=Math.min(...xs),maxX=Math.max(...xs),minY=Math.min(...ys),maxY=Math.max(...ys);
  const w=Math.max(180,(maxX-minX)*1.25,(maxY-minY)*ratio*1.3),h=w/ratio;
  camera=normalizeCamera({x:(minX+maxX)/2-w/2,y:(minY+maxY)/2-h/2,w,h});
 }
 const view=buildAtlas(rows,airports,{camera,layers:['flown'],selectedRoute:null});
 root.setAttribute('viewBox',view.viewBox);root.replaceChildren();
 root.append(svg('path',{d:worldPathData(),class:'country','fill-rule':'evenodd'}));
 for(const group of view.pathGroups)root.append(svg('path',{d:group.d,class:'route route-'+group.layer,'data-layer':group.layer}));
 for(const cluster of view.clusters){
  const airport=airports.get(cluster.codes[0]),dot=svg('circle',{cx:cluster.x,cy:cluster.y,r:Math.max(2.4,cluster.radius),class:'airport'}),title=svg('title',{});
  title.textContent=cluster.count>1?cluster.count+' 座相邻机场':cluster.codes[0]+' · '+airport[1];dot.append(title);root.append(dot);
 }
 labelAirports(root,view);
}
let annualPreviewToken=0;
async function renderAnnualPreview(){
 const img=$('annual-preview');if(!img)return;
 const token=++annualPreviewToken;
 try{
  const {svg}=await annualSvg();
  if(token!==annualPreviewToken)return;
  img.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
  img.hidden=false;
 }catch{
  if(token===annualPreviewToken)img.hidden=true;
 }
}
// The annual page is rendered when it is the open page: the review and the
// card are loaded on demand, and a page the traveller is not looking at is not
// rebuilt in the background. The router asks for it when the page opens.
let annualRenderToken=0;
async function renderAnnual(){
 const page=$('annual');
 if(!page||page.hidden)return;
 const token=++annualRenderToken;
 if(!annualModule)$('annual-status').textContent='正在加载年度回顾…';
 let mod;
 try{mod=await loadAnnual()}
 catch(error){if(token===annualRenderToken)$('annual-status').textContent='无法加载年度回顾：'+error.message;return}
 if(token!==annualRenderToken)return;
 const year=annualYear(mod.years),review=mod.annualReview(state.flights,airports,year);
 drawAnnualMap(year);renderAnnualPreview();
 const metric=(label,value)=>{const d=el('div',undefined,'metric');const strong=el('strong');countUp(strong,value,'annual:'+label);d.append(el('span',label),strong);return d};
 $('annual-metrics').replaceChildren(
  metric('已飞航段',review.flights),
  metric('估算 KM',review.km),
  metric('到访机场',review.airports),
  metric('国家 / 地区',review.countries),
  metric('航司',review.airlines),
  metric('机型',review.aircraft)
 );
 const card=(code,title,detail)=>{const d=el('div',undefined,'collection');d.append(el('b',title),el('small',detail));return d};
 const firsts=[];
 if(review.newAirports)firsts.push(card('airport','+'+formatNumber(review.newAirports)+' 座机场',review.newAirportCodes.slice(0,8).join(' · ')));
 if(review.newAircraft)firsts.push(card('aircraft','+'+formatNumber(review.newAircraft)+' 种机型',review.newAircraftCodes.slice(0,8).join(' · ')));
 if(review.newAirlines)firsts.push(card('airline','+'+formatNumber(review.newAirlines)+' 家航司',review.newAirlineCodes.slice(0,8).join(' · ')));
 if(review.diverted)firsts.push(card('diverted','备降 '+formatNumber(review.diverted)+' 段','已计入已飞航段'));
 if(review.pending)firsts.push(card('unknown','待确认 '+formatNumber(review.pending)+' 段','不计入主要数字'));
 if(review.unknownAircraft)firsts.push(card('unknown','未记录机型 '+formatNumber(review.unknownAircraft)+' 段','仍计入次数与距离'));
 $('annual-firsts').replaceChildren(...(firsts.length?firsts:[el('p','该年度没有已飞航段','muted')]));
 const maxFlights=Math.max(1,...review.months.map(month=>month.flights));
 $('annual-months').replaceChildren(...review.months.map(month=>{
  const cell=el('div',undefined,'annual-month');cell.dataset.month=month.month;
  const bar=el('span',undefined,'annual-bar');bar.style.height=(month.flights?Math.max(8,(month.flights/maxFlights)*100):3)+'%';
  bar.setAttribute('aria-hidden','true');
  cell.append(bar,el('small',month.month));
  cell.title=month.month+' · '+formatNumber(month.flights)+' 段 · '+formatNumber(month.km)+' km';
  return cell;
 }));
 $('annual-months').setAttribute('aria-label',year+' 年月度已飞航段：'+review.months.map(month=>Number(month.month)+'月 '+month.flights+' 段').join('，'));
 const list=(items,render)=>{if(!items.length){const p=el('p','尚无记录','muted');return [p]}return items.map(render)};
 $('annual-airports').replaceChildren(...list(review.topAirports.filter(item=>!review.state||review.state==='ok'),item=>card('airport',item.code,formatNumber(item.count)+' 次 · '+item.name)));
 $('annual-airlines').replaceChildren(...list(review.topAirlines,item=>card('airline',item.code,formatNumber(item.count)+' 次 · '+item.name)));
 $('annual-aircraft').replaceChildren(...list(review.topAircraft,item=>card('aircraft',item.code,formatNumber(item.count)+' 次 · '+item.name)));
 $('annual-notes').textContent=review.notes.join(' ')+versionLabel(review.taxonomyVersion)+'。';
 const empty=review.state==='empty';
 $('annual-download-svg').disabled=empty;$('annual-download-png').disabled=empty;
 $('annual-status').textContent=empty?year+' 年没有已飞航段；年度卡不会用计划或待确认记录填充。':year+' 年 · '+formatNumber(review.flights)+' 段已飞 · '+formatNumber(review.km)+' km 估算距离';
}
async function annualSvg(){
 const [{annualReview,years},{annualCard},{wordmark,colors}]=await Promise.all([loadAnnual(),loadCard(),loadCardAssets()]);
 const year=annualYear(years),review=annualReview(state.flights,airports,year);
 return {review,svg:annualCard(review,{wordmark,colors,includeAirports:$('annual-include-airports').checked})};
}
function savePng(svg,name){
 return new Promise((resolve,reject)=>{
  const image=new Image();
  image.onload=()=>{
   try{
    const canvas=document.createElement('canvas');canvas.width=1200;canvas.height=630;
    const context=canvas.getContext('2d');if(!context)throw Error('浏览器无法创建画布');
    context.drawImage(image,0,0,1200,630);
    const a=el('a');a.href=canvas.toDataURL('image/png');a.download=name;a.click();resolve();
   }catch(error){reject(error)}
  };
  image.onerror=()=>reject(Error('浏览器无法渲染分享卡'));
  image.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
 });
}
async function downloadAnnual(format){
 try{
  const {review,svg}=await annualSvg();
  if(format==='svg'){download('aerion-annual-'+review.year+'.svg',svg,'image/svg+xml');status('年度卡 SVG 已生成；机场代码仅在勾选后出现。')}
  else{await savePng(svg,'aerion-annual-'+review.year+'.png');status('年度卡 PNG 已生成；机场代码仅在勾选后出现。')}
 }catch(error){status('无法生成年度卡：'+error.message)}
}
async function shareFlight(row){
 try{
  const [{flightCard},{wordmark,colors}]=await Promise.all([loadCard(),loadCardAssets()]);
  const svg=flightCard(row,airports,{wordmark,colors});
  await savePng(svg,'aerion-'+row.from+'-'+row.to+'.png');
  status('分享卡已生成：只含航线、月份、航司、机型与估算距离；不含完整日期、注册号、座位或备注。');
 }catch(error){status('无法生成分享卡：'+error.message)}
}
function edit(r){editing=r.id;const form=$('flight-form'),names={marketingCarrier:'airline',aircraftActual:'aircraft',flightNumber:'number'};for(const [k,v] of Object.entries(r)){const field=form.elements.namedItem(names[k]||k);if(field)field.value=v}statusManual=true;equipmentNote();$('cancel-edit').hidden=false;form.elements.date.focus({preventScroll:true});form.parentElement.scrollIntoView({block:'start'})}
function resetEdit(){editing=null;statusManual=false;$('flight-form').reset();$('flight-form').elements.status.value='flown';$('equipment-note').hidden=true;$('cancel-edit').hidden=true;snapshotForm()}
function download(name,data,type='application/json'){const a=el('a');a.href=URL.createObjectURL(new Blob([data],{type}));a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)}
async function exportWithFiles(){
 try{
  const artefacts=await loadArtefacts();
  const files=new Map();
  for(const artifact of state.artifacts||[]){
   if(!artefacts.legBinding(artifact))continue;
   const loaded=await loadVerifiedAttachment(artifact);
   if(loaded.status==='ok')files.set(artifact.id,{bytes:loaded.bytes});
  }
  const zip=artefacts.buildExportZip({state,files,now:new Date().toISOString()});
  download('aerion.private.with-files.zip',zip,'application/zip');
  status('已导出 JSON 元数据与 '+files.size+' 个附件文件。');
 }catch(error){status('导出（含附件）失败：'+error.message)}
}
async function restoreExportZip(file){
 const artefacts=await loadArtefacts();
 const parsed=artefacts.parseExportZip(new Uint8Array(await file.arrayBuffer()));
 if(!confirm('完整备份与附件文件将替换当前档案及任务，请先下载当前备份。继续？'))return false;
 const restored=restore(parsed.archive,airports);
 if(hostedWorkspace()){
  const oversized=artefacts.oversizedRestoreIds(restored.artifacts,parsed.files);
  if(oversized.length)throw Error('备份中有 '+oversized.length+' 个附件超过单个文件 '+artefacts.PRODUCT_BYTE_CAP/1000000+' MB 的上限，无法恢复到工作区；请改用 JSON 备份，或压缩后重新添加。');
  const mapping=new Map(),replacements=new Map();
  for(const artifact of restored.artifacts||[]){
   const data=parsed.files.get(artifact.id);if(!data)continue;
   const binding=artefacts.legBinding(artifact);if(!binding)continue;
   const view=await uploadHostedArtefact(data.bytes,{kind:artifact.kind,contentType:binding.contentType,binding:classicBinding()});
   const metadata=artefacts.makeHostedMetadata({legId:binding.legId,contentType:binding.contentType,view});
   mapping.set(artifact.id,metadata.id);replacements.set(artifact.id,metadata);
  }
  const withIds={...restored,artifacts:restored.artifacts.map(artifact=>replacements.get(artifact.id)||artifact)};
  const remapped=artefacts.remapArtifactIds(withIds,mapping);
  if(await persist(restore(remapped,airports))){status('备份与附件已恢复到工作区。');return true}
  return false;
 }
 const written=[];
 try{
  for(const artifact of restored.artifacts||[]){
   const data=parsed.files.get(artifact.id);if(!data)continue;
   if(artifact.contentSha256&&artifact.contentSha256!==data.sha256)throw Error('附件哈希与档案记录不一致：'+artifact.id);
   await artefacts.putDeviceBlob(artifact.id,data.bytes,data.contentType||artefacts.legBinding(artifact)?.contentType);
   written.push(artifact.id);
  }
  if(await persist(restored)){status('备份与附件已恢复。');return true}
 }catch(error){for(const id of written)await artefacts.deleteDeviceBlob(id).catch(()=>{});throw error}
 return false;
}
const profileKey='aerion.profile.published';
function renderProfilePreview(dto){const view=snapshotView(dto),box=$('profile-preview');box.replaceChildren(el('p','AVIATION PASSPORT','eyebrow'),el('h2',view.heading));const metrics=el('div',undefined,'metrics');for(const item of view.summary){const d=el('div',undefined,'metric');d.append(el('span',item.label),el('strong',formatNumber(item.value)));metrics.append(d)}box.append(metrics);const coverage=el('section',undefined,'profile-coverage');coverage.append(el('h2','收藏覆盖'));for(const item of view.coverage){const row=el('div',undefined,'coverage-row'),head=el('div',undefined,'coverage-head');head.append(el('strong',item.label),el('small',formatNumber(item.seen)+' / '+formatNumber(item.total)));const meter=el('div',undefined,'coverage-meter');meter.setAttribute('aria-hidden','true');const seen=el('span',undefined,'coverage-meter-covered');seen.style.width=item.percent?(item.percent*100)+'%':'0%';meter.append(seen);row.append(head,meter,el('p',formatPercent(item.percent)+' 的分类已飞过','muted'));coverage.append(row)}box.append(coverage);for(const collection of view.collections){const cards=el('div',undefined,'cards');for(const row of collection.rows){const card=el('div',undefined,'collection');card.append(el('b',row.code),el('small',formatNumber(row.count)+' 段'));cards.append(card)}if(!collection.rows.length)cards.append(el('p','尚无记录','muted'));box.append(el('p',collection.label,'eyebrow'),cards)}box.append(el('p',view.notes.join(' '),'muted'));box.append(el('p',versionLabel(dto.taxonomyVersion)+' · 生成于 '+formatDateTime(view.generatedAt)+(dto.revokedAt?' · 已撤销 '+formatDateTime(dto.revokedAt):''),'muted'));$('profile-status').textContent=(dto.revokedAt?'上次导出已撤销':'预览与导出使用同一份快照')+' · 内容一致性哈希 '+dto.signature.slice(0,12)+'…'}
function readPublished(){try{return JSON.parse(localStorage.getItem(profileKey)||'null')}catch{return null}}
function publishCurrentProfile(){const published=publishSnapshot(buildSnapshot(state.flights,airports));localStorage.setItem(profileKey,serializeSnapshot(published));renderProfilePreview(published);download('profile.json',serializeSnapshot(published));status('公开档案已下载，仅包含汇总统计。')}
async function publishProfileToService(){if(!window.aerionService)throw Error('暂时无法发布，请稍后重试。');const published=publishSnapshot(buildSnapshot(state.flights,airports));const result=await api('profile/publish',{snapshot:JSON.parse(serializeSnapshot(published))});localStorage.setItem(profileKey,serializeSnapshot(published));renderProfilePreview(published);$('publish-state').textContent='公开档案已发布 · 内容一致性哈希 '+result.signature.slice(0,12)+'… · 发布于 '+result.publishedAt}
async function revokeCurrentProfile(){try{if(window.aerionService){const current=await api('profile/snapshot');const revoked=revokeSnapshot(current,{now:new Date().toISOString()});const result=await api('profile/publish',{snapshot:JSON.parse(serializeSnapshot(revoked))});$('publish-state').textContent='公开档案已撤销 · '+(result.revokedAt||'')+' · 旧快照会被组件拒绝';return}const last=readPublished();if(!last){status('尚无已导出的公开快照');return}const revoked=revokeSnapshot(last,{now:new Date().toISOString()});localStorage.setItem(profileKey,serializeSnapshot(revoked));renderProfilePreview(revoked);download('profile.json',serializeSnapshot(revoked));status('已下载撤销文件，请替换之前分享的文件。')}catch(e){status('撤销失败：'+e.message)}}
let pendingImport=null,lastImportReport=null;
const importFieldLabels={date:'日期',from:'出发机场',to:'到达机场',marketingCarrier:'营销航司',operatingCarrier:'实际承运',flightNumber:'航班号',aircraftActual:'实际机型',aircraftPlanned:'计划机型',cabin:'舱位',seat:'座位',registration:'注册号',note:'备注',status:'状态',departureTime:'出发时间',arrivalTime:'到达时间',arrivalDate:'到达日期',departureZone:'出发时区',arrivalZone:'到达时区',id:'ID'};
function resetImport(){pendingImport=null;lastImportReport=null;$('import-panel').hidden=true;$('import-actions').hidden=true;$('import-summary').replaceChildren();$('import-invalid').replaceChildren();$('import-warnings').replaceChildren();$('import-detected').textContent='';$('import-mapping').replaceChildren()}
function renderMapping(mod,headers,mapping){$('import-mapping').replaceChildren(...mod.IMPORT_FIELDS.map(field=>{const label=el('label',importFieldLabels[field]+(mod.REQUIRED_FIELDS.includes(field)?' *':''));const select=el('select');select.name=field;select.append(new Option('未映射',''),...headers.map(h=>new Option(h,h)));if(mapping[field])select.value=mapping[field];label.append(select);return label}))}
function mappingFromForm(){const mapping={};for(const select of $('import-mapping').querySelectorAll('select'))if(select.value)mapping[select.name]=select.value;return mapping}
function showImportPreview(preview){$('import-detected').textContent='已识别 '+preview.adapter+' · 文件 '+pendingImport.file.name+' · SHA-256 '+(pendingImport.hash||'不可用');$('import-summary').replaceChildren(el('p','共 '+preview.total+' 行 · 可提议 '+preview.items.length+' 项（新增 '+preview.added+' / 更新 '+preview.updated+'）· 重复 '+preview.duplicates+' 行 · 冲突 '+preview.conflicts.length+' 行 · 无效 '+preview.invalid.length+' 行'),el('p','导入只提交提案：批准之前不会写入任何航段，也不会改变任何收藏、统计或护照。','muted'));const issues=[...preview.conflicts.slice(0,10).map(x=>'行 '+x.row+' · 冲突 · '+(importFieldLabels[x.column]||x.column)+'：档案已有 '+x.existingValue+'，这行是 '+x.incomingValue+'；已保留原记录，未合并'),...preview.invalid.slice(0,10).map(x=>'行 '+x.row+' · '+(x.column||'row')+' · '+(x.code||'invalid')+' · '+x.error)];$('import-invalid').replaceChildren(...issues.map(text=>el('p',text)));const hidden=preview.conflicts.length+preview.invalid.length-issues.length;if(hidden>0)$('import-invalid').append(el('p','…另有 '+hidden+' 行未显示','muted'));$('import-warnings').replaceChildren(...preview.warnings.map(w=>el('li',w)));$('import-apply').textContent=preview.items.length?'提交变更提案（'+preview.items.length+' 项）':'没有可提议的变更';$('import-apply').disabled=preview.missing.length>0||preview.items.length===0}
async function previewPending(){const mod=await loadImport();const mapping=mappingFromForm(),preview=mod.previewImport(state.flights,pendingImport.table,airports,{mapping,adapter:pendingImport.adapter,source:pendingImport.file.name});pendingImport.preview=preview;showImportPreview(preview)}
async function sha256(buffer){try{const digest=await crypto.subtle.digest('SHA-256',buffer);return [...new Uint8Array(digest)].map(x=>x.toString(16).padStart(2,'0')).join('')}catch{return null}}
let statusManual=false,airportIndex=null,airlineIndex=null,aircraftIndex=null;
export const todayISO=()=>{const d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')};
function buildLabelIndex(map){const index=new Map();for(const [code,text] of map)for(const value of [code,text]){const key=String(value||'').trim().toLowerCase();if(!key)continue;const hits=index.get(key)||[];if(!hits.includes(code))hits.push(code);index.set(key,hits)}return index}
function ambiguous(label,value,hits){throw Error(label+'“'+value+'”匹配到多个条目：'+hits.join('、')+'。请填写代码。')}
function resolveEntity(raw,slot,strict=true,max=0){
 const value=String(raw||'').trim();if(!value)return '';
 const {map,index,label}=slot,upper=value.toUpperCase();
 if(map.has(upper))return upper;
 const exact=index.get(value.toLowerCase());
 if(exact&&exact.length===1)return exact[0];
 if(exact&&exact.length>1)return ambiguous(label,value,exact);
 const needle=value.toLowerCase(),hits=[...map.keys()].filter(code=>String(map.get(code)).toLowerCase().includes(needle));
 if(hits.length===1)return hits[0];
 if(hits.length>1)return ambiguous(label,value,hits.slice(0,6));
 if(!strict&&max&&!new RegExp('^[A-Z0-9]{2,'+max+'}$').test(upper))throw Error(label+'“'+value+'”不在当前分类中，请填写代码或更完整的名称。');
 if(!strict)return upper;
 throw Error('未找到'+label+'“'+value+'”，请填写代码或更完整的名称。');
}
const registryVersion=()=>activeAircraftRegistry().version+'|'+activeAirlineRegistry().version+'|'+catalogueState().state;
function carrierNames(){
 const rows=catalogueAirlines();
 return new Map((rows.length?rows:activeAirlineRegistry().entities).map(row=>[row.code,row.name]));
}
let slotsVersion='',airportSuggestionVersion=-1,airlineSuggestionVersion='',aircraftSuggestionVersion='',airportSuggestionIndex=null,airlineSuggestionIndex=null,aircraftSuggestionIndex=null;
function entitySlots(){
 if(!airports)return null;
 // The lists follow the active registry: switching the denominator must not leave a stale catalogue in a form.
 const version=registryVersion();
 if(slotsVersion!==version){airlineIndex=null;aircraftIndex=null;slotsVersion=version}
 if(!airportIndex){const map=new Map([...airports].map(([code,a])=>[code,a[1]]));airportIndex={map,index:buildLabelIndex(map),label:'机场'}}
 if(!airlineIndex){const map=carrierNames();airlineIndex={map,index:buildLabelIndex(map),label:'航司'}}
 if(!aircraftIndex){const map=new Map(activeAircraftRegistry().entities.map(t=>[t.code,t.name+' · '+t.manufacturer+' '+t.family]));aircraftIndex={map,index:buildLabelIndex(map),label:'机型'}}
 return {airport:airportIndex,airline:airlineIndex,aircraft:aircraftIndex};
}
function airportSuggestionIndexNow(){
 const aliasSize=airportAliases().size;
 if(!airportSuggestionIndex||airportSuggestionVersion!==aliasSize){
  airportSuggestionVersion=aliasSize;
  airportSuggestionIndex=createSuggestionIndex(airportSuggestionRows(airports||new Map(),airportAliases()));
 }
 return airportSuggestionIndex;
}
function airlineSuggestionIndexNow(){
 const rows=catalogueAirlines(),version=registryVersion();
 if(!airlineSuggestionIndex||airlineSuggestionVersion!==version){
  airlineSuggestionVersion=version;
  airlineSuggestionIndex=createSuggestionIndex(airlineSuggestionRows(rows.length?rows:activeAirlineRegistry().entities));
 }
 return airlineSuggestionIndex;
}
function aircraftSuggestionIndexNow(){
 const version=registryVersion();
 if(!aircraftSuggestionIndex||aircraftSuggestionVersion!==version){
  aircraftSuggestionVersion=version;
  aircraftSuggestionIndex=createSuggestionIndex(aircraftSuggestionRows(activeAircraftRegistry().entities));
 }
 return aircraftSuggestionIndex;
}
async function prepareAirportSuggestions(){
 const before=airportAliases().size,result=await ensureAirportAliases();
 return result.state==='ready'&&airportAliases().size!==before;
}
async function prepareAirlineSuggestions(){
 const before=registryVersion();
 if(catalogueState().state!=='ready')await loadCatalogue();
 return registryVersion()!==before;
}
export function attachEntityInputs(){
 for(const input of queryAll('[data-entity="airport"]'))attachEntityCombobox(input,{getIndex:airportSuggestionIndexNow,prepare:prepareAirportSuggestions});
 for(const input of queryAll('[data-entity="airline"]'))attachEntityCombobox(input,{getIndex:airlineSuggestionIndexNow,prepare:prepareAirlineSuggestions});
 for(const input of queryAll('[data-entity="aircraft"]'))attachEntityCombobox(input,{getIndex:aircraftSuggestionIndexNow});
}
function syncStatusFromDate(){
 if(statusManual)return;
 const form=$('flight-form'),date=form.elements.date.value;
 if(!date)return;
 form.elements.status.value=date<=todayISO()?'flown':'scheduled';
}
function equipmentNote(){
 const form=$('flight-form'),note=$('equipment-note');
 if(!form||!note)return;
 const planned=(form.elements.aircraftPlanned.value||'').trim().toUpperCase();
 const actual=(form.elements.aircraft.value||'').trim().toUpperCase();
 if(planned&&actual&&planned!==actual){note.hidden=false;note.textContent='机型变更：计划 '+planned+'，实际 '+actual+'。档案会同时保留两者，并在经历中标注。'}
 else{note.hidden=true;note.textContent=''}
}
// One save for every door into the form: the full form, and the quick sheet
// that fills the same fields and hands them here.
// What the full form holds right after its last reset, and whether the
// traveller has typed in it since. The quick sheet reads both: it must never
// save a flight over content the traveller wrote and has not saved.
let formTouched=false,formBaseline='';
const formState=()=>JSON.stringify([...new FormData($('flight-form'))]);
function snapshotForm(){formBaseline=formState();formTouched=false}
export const formHasUnsavedContent=()=>formTouched&&formState()!==formBaseline;
export async function saveFlight(form){
 const raw=normalizeFlightInput(Object.fromEntries(new FormData(form))),input={...raw,id:editing};
 if(!input.status)input.status=input.date<=todayISO()?'flown':'scheduled';
 const f=flight(input,airports),old=state.flights.filter(x=>x.id!==editing);
 if(old.some(x=>key(x)===key(f)))throw Error('重复飞行');
 let saved=f;if(editing){const previous=state.flights.find(x=>x.id===editing);if(previous)saved=applyUserEdit(previous,{...f,occurrence:undefined,experience:undefined},airports)}
 if(!await persist({...state,flights:[...old,saved]}))return false;
 resetEdit();status('飞行已保存');return true;
}
function normalizeFlightInput(raw){
 const slots=entitySlots();
 if(!slots)return raw;
 const next={...raw};
 next.from=resolveEntity(raw.from,slots.airport);next.to=resolveEntity(raw.to,slots.airport);
 if(raw.airline)next.airline=catalogueAirline(raw.airline.trim())?.code||resolveEntity(raw.airline,slots.airline,false,3);
 if(raw.operatingCarrier)next.operatingCarrier=catalogueAirline(raw.operatingCarrier.trim())?.code||resolveEntity(raw.operatingCarrier,slots.airline,false,3);
 if(raw.aircraft)next.aircraft=resolveEntity(raw.aircraft,slots.aircraft,false,4);
 if(raw.aircraftPlanned)next.aircraftPlanned=resolveEntity(raw.aircraftPlanned,slots.aircraft,false,4);
 if(next.number)next.number=String(next.number).trim().toUpperCase();
 return next;
}
function wire(){
 $('flight-form').addEventListener('input',dismissUnlock);
 window.addEventListener('hashchange',dismissUnlock);
 window.matchMedia('(max-width:759px)').addEventListener('change',()=>drawAtlas(filtered()));
 mountWishlist();
 $('refresh-state').onclick=async()=>{if(saving)return;if(!confirm('载入最新档案将清空尚未保存的表单，继续？'))return;try{state=await repository.load()||blank();resetEdit();render();status('已载入最新档案')}catch(e){status(e.message)}};
 $('backup-previous').onclick=async()=>{let raw;try{raw=window.aerionService?JSON.stringify((await api('previous')).state):localStorage.getItem(storage+'.previous')}catch(e){status(e.message);return}if(raw)download('aerion-previous.private.json',raw);else status('尚无历史备份')};
 $('undo-state').onclick=async()=>{if(saving)return;if(!confirm('恢复上一次保存？当前档案会保留在恢复原始数据中。'))return;try{state=await repository.recoverLocked();resetEdit();render();status('已恢复上一份存档')}catch(e){status(e.message)}};
['year','carrier','type','search'].forEach(id=>$(id).addEventListener(id==='search'?'input':'change',()=>{atlasPage=1;selectedRoute=null;render()}));$('zoom').onchange=()=>{camera={...(PRESETS[$('zoom').value]||PRESETS.world)};atlasPage=1;selectedRoute=null;drawAtlas(filtered())};$('atlas-layers').onchange=()=>{selectedRoute=null;atlasPage=1;drawAtlas(filtered())};$('atlas-observed-toggle').onchange=loadObservedAtlas;$('atlas-observed-month').onchange=()=>{if($('atlas-observed-toggle').checked)loadObservedAtlas()};$('map-in').onclick=()=>zoomAtlas(.6);$('map-out').onclick=()=>zoomAtlas(1.6);$('map-reset').onclick=()=>{camera={...PRESETS.world};$('zoom').value='world';selectedRoute=null;atlasPage=1;drawAtlas(filtered())};$('map').addEventListener('keydown',event=>{const step=camera.w/8;if(event.key==='+'||event.key==='=')zoomAtlas(.6);else if(event.key==='-'||event.key==='_')zoomAtlas(1.6);else if(event.key==='ArrowLeft')panAtlas(-step,0);else if(event.key==='ArrowRight')panAtlas(step,0);else if(event.key==='ArrowUp')panAtlas(0,-step/2);else if(event.key==='ArrowDown')panAtlas(0,step/2);else return;event.preventDefault()});restoreAtlasPrefs();
 // The form states no fact of its own: applyUserEdit keeps what evidence
 // recorded unless the traveller changed the status, and derives them again
 // when they did.
 $('flight-form').onsubmit=async e=>{e.preventDefault();try{await saveFlight(e.target)}catch(error){status(error.message)}};$('cancel-edit').onclick=resetEdit;$('flight-form').addEventListener('input',()=>{formTouched=true});$('flight-form').addEventListener('change',()=>{formTouched=true});
 // The record button opens the quick sheet, which is loaded on demand: a first visit does not wait for it.
 document.querySelector('.record-button')?.addEventListener('click',event=>{event.preventDefault();import('./quick.mjs').then(module=>module.openQuick()).catch(error=>status('无法打开快速记录：'+error.message))});
 $('flight-form').elements.date.addEventListener('input',syncStatusFromDate);$('flight-form').elements.date.addEventListener('change',syncStatusFromDate);$('flight-form').elements.status.addEventListener('change',()=>{statusManual=true});for(const name of ['aircraft','aircraftPlanned'])$('flight-form').elements[name].addEventListener('input',equipmentNote);
 $('draft-add').onclick=()=>{const form=$('draft-form');if(!form.hidden){resetDraft();return}draftEditing=null;form.reset();form.hidden=false;form.elements.dateHint.focus()};
 $('draft-cancel').onclick=resetDraft;
 $('draft-form').onsubmit=e=>{e.preventDefault();saveDraft(e.target).catch(error=>status('无法保存草稿：'+error.message))};
 $('ingest-parse').onclick=()=>{parseIngest().catch(error=>status('无法解析：'+error.message))};
 $('ingest-file').onclick=()=>{fileIngest().catch(error=>status('无法提交：'+error.message))};
 $('ingest-report').onclick=async()=>{try{if(!ingestParsed){status('请先解析预览。');return}const mod=await loadIngest();const preview=ingestPreview||mod.planIngest(state,ingestParsed,{airports});download('aerion-ingest-report.json',JSON.stringify(mod.ingestReport(preview),null,2))}catch(error){status('无法生成报告：'+error.message)}};
 $('ingest-clear').onclick=()=>{resetIngest();status('已清空粘贴内容，档案未改变。')};
 $('backup').onclick=()=>download('aerion.private.json',JSON.stringify(state,null,2));$('backup-files').onclick=()=>exportWithFiles();$('backup-v3').onclick=()=>{try{exportV3()}catch(e){status('无法导出 v3 兼容文件：'+e.message)}};$('csv').onclick=()=>download('aerion-flights.csv',toCSV(state.flights),'text/csv;charset=utf-8');$('profile').onclick=publishCurrentProfile;$('publish-profile').onclick=()=>publishProfileToService().catch(e=>status(e.message));$('revoke-profile').onclick=revokeCurrentProfile;
 $('import').onchange=async e=>{const file=e.target.files[0];if(!file)return;try{resetImport();if(file.name.toLowerCase().endsWith('.zip')){await restoreExportZip(file);return}if(file.size>5*1024*1024)throw Error('文件超过 5 MB');if(file.name.toLowerCase().endsWith('.json')){const incoming=restore(JSON.parse(await file.text()),airports);if(confirm('完整备份将替换当前档案及任务，请先下载当前 JSON 备份。继续？')){if(await persist(incoming))status('备份已恢复')}return}const buffer=await file.arrayBuffer(),table=parseTable(new TextDecoder().decode(buffer));const mod=await loadImport();pendingImport={file,table,adapter:mod.detectAdapter(table.headers),hash:await sha256(buffer)};renderMapping(mod,table.headers,mod.resolveMapping(table.headers));$('import-panel').hidden=false;$('import-apply').disabled=false;await previewPending()}catch(err){resetImport();status('导入预览失败：'+err.message)}finally{e.target.value=''}};
 $('import-preview').onclick=()=>{if(!pendingImport)return;previewPending().then(()=>status('已重新生成预览，尚未写入档案')).catch(e=>status('预览失败：'+e.message))};
 $('import-apply').onclick=async()=>{if(!pendingImport?.preview)return;$('import-apply').disabled=true;const preview=pendingImport.preview;try{const {applyImport,importReport}=await loadImport();const result=applyImport(state,preview,{sha256:pendingImport.hash,bytes:pendingImport.file.size});if(result.outcome==='nothing_to_propose'){status('没有需要提议的变更：每一行都已在档案中。');$('import-apply').disabled=false;return}const entries=result.duplicate?[]:[auditEntry('change.propose',result.changeSet.id)];if(await persist({...result.state,audit:[...(state.audit||[]),...entries]})){lastImportReport=importReport(preview,{sha256:pendingImport.hash});$('import-actions').hidden=false;status(result.duplicate?'这份文件已经提议过，档案没有变化。':'已提交 '+result.changeSet.items.length+' 项变更提案：在下方“待批准的变更”里批准后才会写入航段。')}else{$('import-apply').disabled=false}}catch(error){status('无法提交提案：'+error.message);$('import-apply').disabled=false}};
 $('import-cancel').onclick=()=>{resetImport();status('已取消导入，档案未改变')};
 $('import-report').onclick=()=>{if(lastImportReport)download('aerion-import-report.json',JSON.stringify(lastImportReport,null,2));else status('尚无导入报告')};
 $('rollback-import').onclick=async()=>{if(!confirm('恢复到上一次保存之前的存档？之后产生的其他修改也会一并撤销。'))return;try{state=await repository.recoverLocked();resetImport();render();window.dispatchEvent(new Event('aerion-change'));status('已恢复到上一次保存之前的存档')}catch(e){status(e.message)}};
 $('change-clear').onclick=async()=>{const {clearResolvedChangeSets}=await loadChanges();const next=clearResolvedChangeSets(state),removed=(state.changeSets||[]).length-(next.changeSets||[]).length;if(!removed){status('没有已决定的提案可以清除。');return}if(await persist({...next,audit:[...(state.audit||[]),auditEntry('change.clear',String(removed))]}))status('已清除 '+formatNumber(removed)+' 个已决定的提案；航段没有任何变化。')};
 $('explore-form').onsubmit=async e=>{e.preventDefault();try{const data=Object.fromEntries(new FormData(e.target)),anchor=resolveEntity(data.anchor,entitySlots().airport),rows=gaps(state.flights,airports,anchor,Number(data.range));$('gap-list').replaceChildren(...rows.map(r=>{const d=el('article',undefined,'collection');d.append(el('b',r.code),el('small',r.name),el('small',formatNumber(r.km)+' km · 尚未到访'));const b=btn('新建探索任务',async()=>{try{const m=runMission(mission({title:'研究 '+r.code+' · 扩展机场图鉴',category:'airport',airport:r.code,target:1},airports),state.flights,airports);if(await persist({...state,missions:[...state.missions,m]}))status('已创建机场探索目标，不代表已找到航班')}catch(err){status(err.message)}});d.append(b);const tools=el('div',undefined,'gap-tools');tools.append(btn('加入心愿单',async()=>{try{if(await addWish({kind:'airport',code:r.code}))status('已加入心愿单：'+r.code+' · 心愿不会解锁任何收藏。')}catch(err){status(err.message)}}),btn('交给 Agent 研究',()=>prefillResearch({kind:'airport',code:r.code})));d.append(tools);return d}));if(!rows.length)$('gap-list').append(el('p','范围内没有未到访机场','muted'))}catch(err){status(err.message)}};
 $('annual-year').onchange=renderAnnual;$('annual-download-svg').onclick=()=>downloadAnnual('svg');$('annual-download-png').onclick=()=>downloadAnnual('png');
 $('mission-form').onsubmit=async e=>{e.preventDefault();try{const m=runMission(mission(Object.fromEntries(new FormData(e.target)),airports),state.flights,airports);if(await persist({...state,missions:[...state.missions,m]}))e.target.reset()}catch(e){status(e.message)}};$('run').onclick=async()=>{if(await persist({...state,missions:state.missions.map(m=>runMission(m,state.flights,airports))}))status('所有任务已评估')};
}
window.addEventListener('aerion-auth-required',event=>showSessionGate({hosted:event.detail?.hosted,github:event.detail?.github,claimable:Boolean(event.detail?.claim),signup:event.detail?.signup,suspended:event.detail?.code==='workspace_suspended',reason:event.detail?.code==='workspace_suspended'?'':'会话已失效，请重新打开档案。'},event.detail));
// A request the node could not answer, or that never reached it: show the id of
// that request and the operator's own links. The module that owns the line is
// loaded on demand, so the first paint does not carry it; it clears the line
// only for a request that began after the failure.
for(const name of ['aerion-problem','aerion-recovered'])window.addEventListener(name,event=>import('./support.mjs').then(m=>m.line($('support-line'),name,event.detail)).catch(()=>{}));
let offlineReadOnly=false,offlineMode='server';
function offlineBanner(text,retry=true){const banner=$('offline-banner'),label=$('offline-text'),button=$('offline-retry');if(!banner)return;label.textContent=text;button.hidden=!retry;banner.hidden=false;document.documentElement.dataset.offline=offlineReadOnly?'readonly':'static'}
function hideOfflineBanner(){const banner=$('offline-banner');if(banner)banner.hidden=true;delete document.documentElement.dataset.offline}
function setReadOnlyOffline(text){offlineReadOnly=true;window.aerionOffline=true;offlineBanner(text,true)}
function wireConnectivity(){
 const retry=$('offline-retry');if(retry)retry.onclick=()=>location.reload();
 window.addEventListener('offline',()=>{
  if(offlineMode==='static'){offlineReadOnly=false;window.aerionOffline=false;offlineBanner('离线 · 更改仅保存在此浏览器。',false);return}
  setReadOnlyOffline('离线 · 正在显示只读缓存；恢复连接后可继续编辑。');
 });
 window.addEventListener('online',()=>{
  if(offlineMode==='static'){hideOfflineBanner();status('已恢复网络。');return}
  setReadOnlyOffline('已恢复连接 · 重新载入以读取最新档案。');
 });
}
async function boot(){
let staticStore=null;
try{const [a,w]=await Promise.all([load('airports'),load('world')]);airports=new Map(a.map(x=>[x[0],x]));world=w;
let health=null;try{const r=await fetch('/healthz',{cache:'no-store'}),json=(r.headers.get('content-type')||'').includes('application/json');let data=null,malformed=false;if(json){try{data=await r.json();malformed=!data||typeof data!=='object'}catch{malformed=true}}health={ok:r.ok,status:r.status,json,malformed};if(health.ok&&json&&!malformed)setNodeLinks(data)}catch{}
const flag=readServerFlag(),mirror=readMirror(),online=navigator.onLine;
let sessionStatus='unknown',sessionError=null;
let resolution=resolveArchiveMode({health,serverFlag:flag,sessionStatus:'unknown',session:null,online,mirror});
if(resolution.mode==='connecting'){
 try{window.aerionSession=await bootstrap();sessionStatus='authenticated'}
 catch(error){sessionError=error;sessionStatus=error.code==='auth_required'?'revoked':error.code==='workspace_suspended'?'suspended':'error'}
 resolution=resolveArchiveMode({health,serverFlag:flag,sessionStatus,session:window.aerionSession,online,mirror});
}
if(resolution.mode==='auth-required'||resolution.mode==='suspended'){
 showSessionGate({claimable:sessionError?.claim,github:sessionError?.github,hosted:sessionError?.hosted,signup:sessionError?.signup,suspended:resolution.mode==='suspended'},sessionError);return;
}
if(resolution.mode==='error'){const error=sessionError||Error('节点暂时不可用，请稍后重试。');error.code=error.code||resolution.reason;throw error}
window.aerionCapabilities=resolution.capabilities;
if(resolution.mode==='local-single-user'||resolution.mode==='workspace'){
 writeServerFlag(window.aerionSession);
 const binding=resolution.mode==='workspace'?{workspace:window.aerionSession.workspace?.id,session:window.aerionSession.session?.id}:null;
 if(binding&&(!binding.workspace||!binding.session))throw Error('缺少工作区会话绑定。');
 const store=new ServerStore(x=>restore(x,airports),{binding});
 const remember=async state=>{writeMirror(window.aerionSession,state);return state};
 const boundary=new ArchiveWriteBoundary({store,capabilities:resolution.capabilities,binding,sessionProvider:()=>window.aerionSession,onBindingLost:()=>window.dispatchEvent(new CustomEvent('aerion-auth-required',{detail:{}}))});
 repository={
  load:async()=>remember(await boundary.load()),
  saveLocked:async next=>remember(await boundary.saveLocked(next)),
  recoverLocked:async()=>remember(await boundary.recoverLocked())
 };
 state=await repository.load()||blank();
 window.aerionService=true;offlineMode=resolution.mode==='workspace'?'workspace':'server';
}else{
 const readOnly={load:async()=>state,saveLocked:async()=>{throw Error('离线只读')},recoverLocked:async()=>{throw Error('离线只读')}};
 if(resolution.mode==='workspace-offline'){
  offlineMode='workspace';state=blank();repository=readOnly;window.aerionService=false;
  setReadOnlyOffline('离线 · 工作区「'+((flag?.workspace&&flag.workspace.name)||'当前')+'」需要连接服务；界面来自缓存，档案不会下载到浏览器。');
 }else if(resolution.mode==='mirror'){
  offlineMode='mirror';repository=readOnly;window.aerionSession=mirror?.session||null;
  try{state=restore(mirror.state,airports)||blank()}catch(error){state=blank();status('离线缓存无法读取：'+error.message)}
  window.aerionService=false;
  const at=mirror.at?formatDateTime(new Date(mirror.at)):'上次';
  setReadOnlyOffline('离线只读 · '+at+' 的缓存档案；恢复连接后可继续编辑。');
 }else if(resolution.mode==='mirror-empty'){
  offlineMode='mirror';state=blank();repository=readOnly;window.aerionService=false;
  setReadOnlyOffline('离线 · 尚无可读缓存；恢复连接后载入档案。');
 }else if(resolution.mode==='static'){
  offlineMode='static';
  staticStore=new StateStore(localStorage,storage,x=>restore(x,airports));
  const staticBoundary=new ArchiveWriteBoundary({store:staticStore,capabilities:resolution.capabilities,allowRecovery:true});
  repository=staticBoundary;
  state=await repository.load()||blank();window.aerionService=false;
  if(!navigator.onLine)offlineBanner('离线 · 更改仅保存在此浏览器。',false);
 }else throw Error('无法确定档案模式：'+resolution.mode);
}
window.aerionState=()=>state;window.aerionAirports=airports;window.aerionRender=render;window.aerionRenderAnnual=renderAnnual;window.aerionPersist=persist;
// Dismissing the first-run cards is the traveller's own choice about the
// interface, so it is stored as an optional settings key: no schema version
// moves, no leg, fact, collection or denominator is touched, and an older
// build simply does not see it.
window.aerionDismissFirstRun=async()=>{const saved=await persist({...state,settings:{...(state.settings||{}),firstRunDismissedAt:new Date().toISOString()}});if(saved)status('已不再提示这条引导。');return saved};if(window.aerionSession?.mode==='workspace'){window.aerionRole=window.aerionSession.role;if(window.aerionRole==='viewer')document.documentElement.dataset.role='viewer'}
attachEntityInputs();wire();wireConnectivity();render();snapshotForm();window.aerionBooted=true;window.dispatchEvent(new Event('aerion-ready'))
}catch(e){if(offlineMode==='static'){if(staticStore)repository=new ArchiveWriteBoundary({store:staticStore,capabilities:{},allowRecovery:true});window.aerionCapabilities=Object.freeze({edits:false,research:false,attachments:false,sync:false});$('recovery').hidden=false;
$('download-original').onclick=()=>download('aerion-recovery.private.json',repository.readOriginal?.()??localStorage.getItem(storage)??'null');
$('restore-previous').onclick=async()=>{try{await repository.recoverLocked();location.reload()}catch(err){status(err.message)}};}
status('初始化失败：'+e.message)}
}
boot();

window.addEventListener('storage',event=>{
 if(event.key!==storage||!repository)return;
 status('档案已在其他页面更新。请先保留当前表单内容，再刷新页面；旧页面写入将被阻止。');
});
