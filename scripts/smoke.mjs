import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {readZip} from '../src/zip.mjs';
import {PRODUCT_BYTE_CAP} from '../src/artefacts.mjs';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
const server=spawn(process.execPath,['scripts/serve.mjs'],{env:{...process.env,PORT:'4197'},stdio:'inherit'});
const root='http://127.0.0.1:4197/';
const url=root+'classic.html';
let browser,temp;
try{
 for(let i=0;i<30;i++){try{if((await fetch(url)).ok)break}catch{}await delay(100)}
 browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
 temp=await mkdtemp(join(tmpdir(),'aerion-browser-'));const context=await browser.newContext({viewport:{width:1440,height:1000},acceptDownloads:true});const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
 // A sheet rises 12px into place while it enters the viewport (aerion-rise, animation-timeline: view()) and the stylesheet scrolls smoothly. A pointer action
 // that has to scroll first measures its target while that reveal is still moving: the evidence summary is 24px tall, so a point computed 12px early lands
 // on its last pixel row, the hit test answers the mission card and the <details> does not open. The journey therefore runs with scroll animation off; the
 // product's own scroll behaviour is asserted at the end, in a context that keeps it.
 const calmScroll=target=>target.route('**/*.css*',async route=>{const response=await route.fetch();const body=await response.text();await route.fulfill({status:200,contentType:'text/css; charset=utf-8',body:body+'\nhtml { scroll-behavior: auto !important; }\n'})});
 await calmScroll(context);
 // A route change runs inside a view transition, so the new world is mounted a frame later: wait for it instead of racing it. A fresh document carries
 // every world until the first route mounts one, so "the first section is this page" is not enough — the document must carry this page and only this page.
 const mounted=name=>page.waitForFunction(n=>{const sections=[...document.querySelectorAll('main [data-page]')];return sections.length===1&&sections[0].dataset.page.split(' ').includes(n)},name);
 await page.goto(url);await page.locator('#metrics .metric').first().waitFor();await page.locator('#workspace-context[data-state=static]').waitFor({state:'attached'});assert.equal(await page.locator('#context-mode').innerText(),'私人档案');assert.match(await page.locator('#context-observation').innerText(),/暂未连接云端/);assert.equal(await page.locator('#context-refresh').isDisabled(),false);assert.equal(await page.locator('#status').innerText(),'', 'the default route is not a missing page');
  // The annual review and the share cards are on demand: a first visit does not fetch them, and opening the annual page does. The service worker precaches them in its own scope, which is not this document's resource timeline.
  const fetched=name=>page.evaluate(n=>performance.getEntriesByType('resource').some(entry=>new URL(entry.name).pathname==='/'+n),name);
  assert.equal(await fetched('annual.mjs'),false,'a first visit does not fetch the annual review');
  assert.equal(await fetched('share-card.mjs'),false,'a first visit does not fetch the share cards');
 // A route change that arrives while the first transition is still fading must land on the newest route, not the one the fade captured.
 await page.goto(url+'#/atlas');await page.goto(url+'#/ledger');await mounted('ledger');
 await page.goto(url);await mounted('overview');
 // Lazy mounting: the document carries the active world only, and a deep link never paints another page.
 await mounted('overview');assert.equal(await page.locator('main [data-page]').count(),1);assert.equal(await page.locator('main [data-page]').getAttribute('data-page'),'overview');
 // Command palette: ⌘K/Ctrl+K opens it, the lazily fetched CC0 name index resolves a code, a shared IATA code stays reference-only, an unknown code is stated and Escape closes it.
 await page.keyboard.press('Control+k');await page.locator('#command-palette[open]').waitFor();await page.locator('#palette-input').fill('PVG');await page.waitForFunction(()=>document.querySelector('#palette-results')?.textContent.includes('ZSPD'));assert.match(await page.locator('#palette-status').innerText(),/找到/);assert.match(await page.locator('#palette-results').innerText(),/上海浦东国际机场/);
 await page.locator('#palette-input').fill('ZZZ');await page.waitForFunction(()=>document.querySelector('#palette-status').textContent.includes('没有匹配项'));assert.equal(await page.locator('#palette-results .palette-row').count(),0);
 await page.locator('#palette-input').fill('HET');await page.waitForFunction(()=>document.querySelector('#palette-results .palette-row.is-reference'));assert.equal(await page.locator('#palette-results .palette-row.is-reference button').count(),0,'a reference-only row cannot be activated');assert.match(await page.locator('#palette-results .palette-row.is-reference').innerText(),/仅检索/);
 // The dialog `close` event is a queued task, so the focus returns one tick after
 // `open` clears: wait for the documented outcome instead of racing it.
 await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.querySelector('#command-palette').open);await page.waitForFunction(()=>document.activeElement?.id==='palette-open');assert.equal(await page.evaluate(()=>document.activeElement?.id),'palette-open');
 await page.keyboard.press('Control+k');await page.locator('#palette-input').fill('PVG');await page.waitForFunction(()=>document.querySelector('#palette-results .palette-hit'));await page.locator('#palette-results .palette-hit').first().click();await page.waitForFunction(()=>location.hash==='#/detail/airport/PVG');assert.equal(await page.locator('#command-palette[open]').count(),0);
 await page.goto(url+'#/ledger');assert.equal(await page.locator('#flights .record').count(),0);await page.locator('#flights .journey-empty').getByRole('button',{name:'记录第一段飞行'}).waitFor();assert.match(await page.locator('#ledger-summary').innerText(),/尚无飞行记录/);assert.equal(await page.locator('#demo').count(),0,'the product ships no demo mode');
 // The archive starts empty and stays empty until real records are written: the journey below is seeded through the form, never by a demo button.
 // The last leg states a clock, an overnight arrival date and both zones; the three before it state none, so the ledger is asserted with and without a clock.
 const seed=[['2024-12-01','SFO','PVG','UA','B77W','UA857'],['2025-03-01','PVG','SZX','MU','A320','MU0001'],['2025-05-01','SZX','SIN','SQ','B789','SQ0001'],['2025-07-01','SIN','HND','NH','B789','NH0001',{departureTime:'08:30',arrivalTime:'11:05',arrivalDate:'2025-07-02',departureZone:'Asia/Singapore',arrivalZone:'Asia/Tokyo'}]];const seedForm=page.locator('#flight-form');
 for(const [index,[date,from,to,airline,aircraft,number,clock]] of seed.entries()){for(const [k,v] of Object.entries({date,from,to,airline,aircraft,number,...(clock||{})}))await seedForm.locator('[name='+k+']').fill(v);await seedForm.getByRole('button',{name:'保存飞行'}).click();await page.waitForFunction(n=>document.querySelectorAll('#flights .record').length===n,index+1);}
 await page.locator('#unlocked .reveal[data-kind=airline]').waitFor();
 // An affordance is an inline SVG, never a character: the north east arrow and the airplane are emoji-capable code points that a phone paints from its colour emoji font.
 assert.ok(await page.locator('#unlocked svg.glyph').count()>=2,'the toast draws its arrow and its close mark as icons');
 assert.equal(await page.locator('#unlocked .reveal[data-kind=aircraft]').count(),0,'a second B789 must not unlock again');
 await page.getByRole('button',{name:'关闭收藏提示'}).click();
 await page.goto(url+'#/hangar');
 await page.locator('[data-room="mark-wall-block"]').click();
 await page.locator('#mark-wall [data-entity-key="airline:UA"][data-lit=true]').waitFor();
 assert.match(await page.locator('#mark-wall [data-entity-key="airline:UA"]').innerText(),/2024-12-01/);
 assert.ok(await page.locator('#mark-wall [data-lit=false] img').count()>0);
 const tiles=page.locator('#mark-wall .mark-tile');
 assert.equal(await tiles.count(),16);
 assert.equal(await tiles.evaluateAll(rows=>new Set(rows.map(row=>row.offsetTop)).size),4);
 await page.locator('#mark-wall-next').click();
 assert.equal(await page.locator('#mark-wall-page').inputValue(),'2');
 await page.locator('#mark-wall-page').selectOption('1');
 await page.locator('#mark-wall-search').fill('nonexistentairline000');
 await page.locator('#mark-wall').getByRole('button',{name:'查看全部航司'}).click();
 assert.equal(await tiles.count(),16);
 await page.locator('[data-room="aircraft-hall"]').click();
 await page.locator('#aircraft-hall [data-kind=aircraft][data-lit=false][data-asset=ready]').first().waitFor();
 await page.goto(url+'#/ledger');await mounted('ledger');
 assert.match(await page.locator('#ledger-summary').innerText(),/共 4 段记录 · 已飞 4 · 已飞估算 [\d,]+ km/);assert.equal(await page.locator('.journey-year').count(),2);assert.match(await page.locator('.journey-year-title').first().innerText(),/2025/);assert.match(await page.locator('#pagination').innerText(),/第 1–4 条，共 4 条/);const firstJourney=page.locator('.journey-record').first();await firstJourney.locator('details summary').click();assert.match(await firstJourney.innerText(),/航班/);assert.match(await firstJourney.innerText(),/来源/);assert.match(await firstJourney.innerText(),/时刻\s*08:30 → 11:05 \(\+1\)/,'a leg that states a clock shows it, with the day gap from the two dates');assert.match(await firstJourney.innerText(),/时区\s*出发 Asia\/Singapore · 到达 Asia\/Tokyo/,'a zone is shown only because the leg states it');const plainJourney=page.locator('.journey-record').nth(1);await plainJourney.locator('details summary').click();assert.equal(await plainJourney.locator('dt').filter({hasText:'时刻'}).count(),0,'a leg without a clock renders exactly as before');assert.equal(await plainJourney.locator('dt').filter({hasText:'时区'}).count(),0);if(process.env.PREVIEW)await page.screenshot({path:process.env.PREVIEW,fullPage:true});
 await page.goto(url+'#/profile');await mounted('profile');assert.equal(await page.locator('main [data-page]').getAttribute('data-page'),'profile');assert.equal(await page.locator('#profile').isDisabled(),false,'the profile export is available with a real archive');await page.goto(url+'#/ledger');await page.waitForSelector('#flights .record');
 const lounge=await context.newPage();
 await lounge.goto(root);
 const archiveQuestion=lounge.locator('.lounge form.composer input[type=search]');
 await archiveQuestion.waitFor();
 assert.equal(await lounge.locator('.ask').count(),0,'static home has no duplicate Ask bar');
 assert.equal(await lounge.locator('.copilot a[href*="classic.html"]').count(),0);
 await archiveQuestion.fill('flight stats');
 await archiveQuestion.press('Enter');
 await lounge.locator('.archive-log').getByText(/确认乘坐 4 段|4 confirmed flights/).waitFor();
 await lounge.locator('#nav a[href="#/flights"]').click();
 await lounge.locator('#view .row').first().waitFor();
 assert.equal(await lounge.locator('#view .row').count(),seed.length,'Atelier reads the existing browser archive');
 await lounge.reload();
 await lounge.locator('#view .row').first().waitFor();
 await lounge.close();
 const workspaceLink=await context.newPage();
 await workspaceLink.goto(root);
 await workspaceLink.locator('#nav a[href="#/settings"]').click();
 await workspaceLink.locator('#view a[href="#/sync"]').click();
 await workspaceLink.waitForURL(u=>u.pathname!=='/classic.html'&&u.hash==='#/sync');
 await workspaceLink.getByRole('button',{name:/备份 JSON|Back up JSON/}).waitFor();
 await workspaceLink.close();
 await page.goto(url+'#/annual');await page.waitForSelector('#annual-metrics .metric');assert.equal(await page.locator('#annual-metrics .metric').count(),6);assert.match(await page.locator('#annual-status').innerText(),/2025 年 · 3 段已飞/);assert.match(await page.locator('#annual-firsts').innerText(),/\+3 座机场/);assert.match(await page.locator('#annual-months').getAttribute('aria-label'),/3月 1 段/);assert.equal(await fetched('annual.mjs'),true,'opening the annual page fetches the review');assert.equal(await fetched('share-card.mjs'),true,'opening the annual page fetches the card');const annualDownload=page.waitForEvent('download');await page.click('#annual-download-svg');assert.equal((await annualDownload).suggestedFilename(),'aerion-annual-2025.svg');assert.match(await page.locator('#status').innerText(),/年度卡 SVG 已生成/);
 await page.goto(url+'#/ledger');await page.waitForSelector('#flights .record');const shareDownload=page.waitForEvent('download');await page.locator('.journey-record').first().getByRole('button',{name:'分享卡'}).click();assert.match((await shareDownload).suggestedFilename(),/^aerion-[A-Z]{3}-[A-Z]{3}\.png$/);assert.match(await page.locator('#status').innerText(),/不含完整日期、注册号、座位或备注/);
 // The view preference survives reloads without touching the ledger.
 await page.goto(url+'#/journey');await mounted('overview');
 for(const [edition, target] of [['flight','#pattern-chart meter'],['museum','#saved-collection img'],['journal','.journal-plane']]){
  await page.locator('#edition-open').click();
  await page.locator('[data-choice='+edition+']').click();
  await page.reload();
  await page.locator(target).first().waitFor();
  assert.equal(await page.locator('html').getAttribute('data-edition'),edition);
  assert.equal(await page.evaluate(()=>window.aerionState().flights.length),4);
  if(edition==='flight')assert.equal(await page.locator('#pattern-chart meter').count(),12);
 }
 // The rest of the journey starts from an empty archive again, so every later count is a count of what the test itself wrote.
 await page.evaluate(()=>localStorage.clear());await page.goto(url+'#/ledger');await page.reload();await page.locator('#flights .journey-empty').waitFor();assert.equal(await page.locator('#flights .record').count(),0);
 const form=page.locator('#flight-form');for(const [k,v] of Object.entries({date:'2025-01-01',from:'PVG',to:'SFO',airline:'MU',aircraft:'B789',number:'MU1',cabin:'J',seat:'Z9Q',registration:'PRIVATE-TEST',note:'PRIVATE-TEST'}))await (k==='cabin'?form.locator('[name='+k+']').selectOption(v):form.locator('[name='+k+']').fill(v));
 await form.getByRole('button',{name:'保存飞行'}).click();await page.waitForSelector('#flights .record');assert.equal(await page.locator('#flights .record').count(),1);assert.equal(await page.locator('#flights .status-flown').innerText(),'已飞');
 await page.reload();await page.waitForSelector('#flights .record');assert.equal(await page.locator('#flights .record').count(),1);
 await page.goto(url+'#/atlas');await page.locator('#atlas-rows tr').first().waitFor();assert.equal(await page.locator('main [data-page]').count(),1);assert.equal(await page.locator('main [data-page]').getAttribute('data-page'),'atlas');assert.equal(await page.locator('#atlas-rows tr').count(),1);assert.equal(await page.locator('#map .route-hit').count(),1);
 assert.equal(await page.locator('#atlas-layers .line-sample').count(),4);
 assert.equal(await page.locator('#map .iata-label').count(),2);
 const routeRow=page.locator('#atlas-rows button[data-route-row]');await routeRow.focus();await page.keyboard.press('Enter');await page.waitForFunction(()=>document.querySelector('#atlas-detail')?.textContent.includes('PVG → SFO'));assert.equal(await page.locator('#atlas-rows tr').first().getAttribute('aria-selected'),'true');
 const viewWidth=async()=>Number((await page.locator('#map').getAttribute('viewBox')).split(' ')[2]);const worldWidth=await viewWidth();await page.locator('#map').focus();await page.keyboard.press('+');await page.waitForFunction(w=>Number(document.querySelector('#map').getAttribute('viewBox').split(' ')[2])<w,worldWidth);const zoomWidth=await viewWidth();assert.ok(zoomWidth<worldWidth);
 await page.reload();await page.waitForFunction(w=>Math.abs(Number(document.querySelector('#map').getAttribute('viewBox').split(' ')[2])-w)<0.5,zoomWidth);
 await page.locator('#atlas-layers input[value=flown]').uncheck();await page.waitForFunction(()=>document.querySelectorAll('#map .route-hit').length===0);assert.match(await page.locator('#atlas-rows').innerText(),/没有航线/);await page.locator('#atlas-layers input[value=flown]').check();await page.waitForFunction(()=>document.querySelectorAll('#map .route-hit').length===1);
 await page.goto(url+'#/ledger');await page.waitForSelector('#flights .record');
 await page.getByRole('button',{name:'编辑',exact:true}).click();await form.locator('[name=aircraft]').fill('A359');await form.locator('[name=aircraftPlanned]').fill('B789');
 await page.locator('#equipment-note').getByText(/机型变更/).waitFor();assert.match(await page.locator('#equipment-note').innerText(),/计划 B789，实际 A359/);
 await form.getByRole('button',{name:'保存飞行'}).click();await page.waitForFunction(()=>document.querySelector('#flights .record')?.textContent.includes('A359'));assert.match(await page.locator('#flights .record').innerText(),/计划 B789 → 实际 A359/);
 await page.goto(url+'#/collections');await page.locator('[data-room=catalogue-block]').click();await page.locator('#catalogue-search').fill('A359');await page.waitForFunction(()=>document.querySelector('#catalogue-results .entity-card')?.textContent.includes('飞行经历'));
 const flown=await page.locator('#catalogue-results .entity-card').first().innerText();assert.match(flown,/1 次飞行经历/);assert.match(flown,/已体验/);assert.doesNotMatch(flown,/尚未体验/);
 // The passenger library answers in the search room for what the product's own catalogues do not carry. A row is addressed by its Wikidata id, a shared code lights nothing, and what the rule left out says why.
 await page.locator('#catalogue-kind').selectOption('airline');await page.locator('#catalogue-search').fill('Lufthansa');
 await page.waitForFunction(()=>document.querySelectorAll('#catalogue-results .entity-card[data-tier=library]').length>=2);
 assert.equal(await page.locator('#catalogue-results a[href="#/detail/airline/Q9325"]').count(),1);assert.equal(await page.locator('#catalogue-results a[href="#/detail/airline/Q170159"]').count(),1);
 assert.match(await page.locator('#catalogue-count').innerText(),/客运库另 \d+ 项 · 不收录 \d+ 项/);
 assert.match(await page.locator('#catalogue-results [data-tier=excluded]').first().innerText(),/未收录：Lufthansa Cargo · 货运 · 依据名称「Cargo」/);
 await page.goto(url+'#/detail/airline/Q9325');await page.waitForFunction(()=>document.querySelector('#entity-detail h2')?.textContent==='汉莎航空');
 const lh=page.locator('#entity-detail');assert.match(await lh.innerText(),/AIRLINE · 客运库/);assert.match(await lh.innerText(),/未点亮 · 它的代码被多家航司共用/);assert.match(await lh.innerText(),/不进入任何完成度/);assert.equal(await lh.locator('.exhibit-plate').count(),0);
 await page.goto(url+'#/detail/airline/Q291796');await page.waitForFunction(()=>document.querySelector('#entity-detail h2')?.textContent==='中国东方航空');
 const ce=page.locator('#entity-detail');assert.match(await ce.innerText(),/未点亮 · 你的档案里有 MU 的航段/);assert.equal(await ce.locator('.exhibit-plate[data-lit=true]').count(),0);assert.equal(await ce.locator('.exhibit-plate[data-lit=false]').count(),1);
 await page.goto(url+'#/detail/aircraft/Q15623412');await page.waitForFunction(()=>document.querySelector('#entity-detail h2')?.textContent==='Boeing 737-200');
 assert.match(await page.locator('#entity-detail').innerText(),/代号未发布：候选代号被多个机型共用/);
 await page.goto(url+'#/detail/aircraft/Q92162002');await page.waitForFunction(()=>document.querySelector('#entity-detail h2')?.textContent==='空中客车A350-900');
 const a350=page.locator('#entity-detail');assert.equal(await a350.locator('.exhibit-plate[data-lit=true]').count(),1);assert.match(await a350.innerText(),/1 次飞行经历/);assert.equal(await a350.locator('a[href="#/detail/aircraft/A359"]').count(),1);
 await page.keyboard.press('Control+k');await page.locator('#command-palette[open]').waitFor();await page.locator('#palette-input').fill('Lufthansa Regional');
 await page.waitForFunction(()=>document.querySelector('#palette-results .palette-row[data-kind=library] .palette-hit'));
 assert.match(await page.locator('#palette-results .palette-row[data-kind=library]').first().innerText(),/客运库/);
 await page.locator('#palette-results .palette-row[data-kind=library] .palette-hit').first().click();await page.waitForFunction(()=>location.hash==='#/detail/airline/Q170159');
 await page.goto(url+'#/ledger');await page.waitForSelector('#flights .record');
 for(const [k,v] of Object.entries({date:'2030-01-01',from:'PVG',to:'HND',airline:'NH',aircraft:'B789',number:'NH1',status:'scheduled'}))await (k==='status'?form.locator('[name='+k+']').selectOption(v):form.locator('[name='+k+']').fill(v));
 await form.getByRole('button',{name:'保存飞行'}).click();await page.waitForFunction(()=>document.querySelectorAll('#flights .record').length===2);assert.equal(await page.locator('#flights .status-scheduled').innerText(),'计划');
 page.once('dialog',d=>d.accept());await page.locator('#flights .record:has(.status-scheduled)').getByRole('button',{name:'删除'}).click();await page.waitForFunction(()=>document.querySelectorAll('#flights .record').length===1);
 await page.goto(url+'#/collections');await page.locator('[data-room="collections"]').click();await page.locator('#collection-summary').getByText(/数据截止/).waitFor();const summary=await page.locator('#collection-summary').innerText();assert.match(summary,/机型 1 \/ \d+/);assert.match(summary,/数据截止 \d{4}-\d{2}-\d{2}/);await page.locator('[data-room="aircraft-hall"]').click();assert.match(await page.locator('#aircraft').innerText(),/不计入完成度/);
 await page.goto(url);await page.locator('#rarity-note').getByText(/少于阈值/).waitFor();assert.match(await page.locator('#passport-version').innerText(),/数据截止 \d{4}-\d{2}-\d{2}/);
 await page.goto(url+'#/research');const ex=page.locator('#explore-form');await ex.locator('[name=anchor]').fill('PVG');await ex.getByRole('button').click();await page.waitForSelector('#gap-list article');await page.locator('#gap-list article button').first().click();await page.waitForSelector('.mission');assert.equal(await page.locator('.mission').count(),1);const evidence=page.locator('.mission').first().locator('details').nth(1);await evidence.locator('summary').click();await evidence.locator('[name=claim]').fill('Research source');await evidence.locator('[name=url]').fill('https://example.org/public');await evidence.getByRole('button',{name:'追加证据'}).click();await page.waitForFunction(()=>document.querySelector('.mission')?.textContent.includes('研究证据 (1)'));assert.match(await page.locator('.mission').first().innerText(),/研究证据 \(1\)/);
const gp=page.locator('#goal-planner');await gp.waitFor();
 assert.match(await gp.innerText(),/未配置报价提供方时不显示任何报价/);
 await page.locator('#goal-planner-form [name=origin]').fill('CLT');
 await page.locator('#goal-planner-form [name=destination]').fill('LHR');
 await page.locator('#goal-planner-form [name=dateFrom]').fill('2026-09-01');
 await page.locator('#goal-planner-form [name=dateTo]').fill('2026-09-30');
 await page.locator('#goal-planner-form [name=maxConnections]').selectOption('0');
 await page.locator('#goal-planner-form').getByRole('button',{name:'规划候选'}).click();
 await page.waitForFunction(()=>document.querySelector('#goal-planner-status')?.textContent.includes('未连接节点'));
 assert.equal(await page.locator('#goal-planner-results .plan-price').count(),0,'static mode shows no offer price');
 assert.equal(await page.locator('#goal-planner-offers').innerText(),'报价：未配置');
 const mf=page.locator('#mission-form');await mf.locator('[name=title]').fill('Collect two airports');await mf.locator('[name=target]').fill('2');await mf.getByRole('button',{name:'创建任务'}).click();await page.waitForFunction(()=>document.querySelectorAll('.mission').length===2);assert.match(await page.locator('.mission').last().innerText(),/已达成/);
 await page.goto(url+'#/profile');const pending=page.waitForEvent('download');await page.click('#profile');const dl=await pending;assert.equal(dl.suggestedFilename(),'profile.json');const profile=join(temp,'profile.json');await dl.saveAs(profile);const exported=await readFile(profile,'utf8');assert.ok(!exported.includes('PRIVATE-TEST')&&!exported.includes('Z9Q')&&!exported.includes('PVG'));const snapshot=JSON.parse(exported);assert.equal(snapshot.snapshotVersion,3);assert.equal(snapshot.aggregates.flights,1);assert.equal(snapshot.coverage.airlines.seen,1);assert.ok(snapshot.coverage.aircraft.total>=snapshot.coverage.aircraft.seen);assert.equal(snapshot.revokedAt,null);assert.equal(snapshot.signature.length,64);assert.ok((await page.locator('#profile-preview').innerText()).includes('1 次')||(await page.locator('#profile-preview').innerText()).includes('飞行'));
 const widget=await page.context().newPage();await widget.route('**/profile.json',route=>route.fulfill({contentType:'application/json',body:exported}));await widget.goto(root+'widget.html');await widget.getByText('内容一致性哈希校验通过 · 公开聚合统计').waitFor();assert.equal(await widget.locator('.metric').count(),5);assert.equal(await widget.locator('.coverage-row').count(),2);assert.match(await widget.locator('#notes').innerText(),/不含日期/);assert.match(await widget.locator('#footer').innerText(),/数据截止 \d{4}-\d{2}-\d{2}/);
 const revokeWait=page.waitForEvent('download');await page.click('#revoke-profile');const revokedDownload=await revokeWait;const revokedPath=join(temp,'revoked.json');await revokedDownload.saveAs(revokedPath);const revoked=await readFile(revokedPath,'utf8');assert.ok(JSON.parse(revoked).revokedAt);assert.notEqual(JSON.parse(revoked).signature,snapshot.signature);
 const widgetRevoked=await page.context().newPage();await widgetRevoked.route('**/profile.json',route=>route.fulfill({contentType:'application/json',body:revoked}));await widgetRevoked.goto(root+'widget.html');await widgetRevoked.getByText(/撤销/).waitFor();assert.equal(await widgetRevoked.locator('#message').getAttribute('data-error'),'revoked_snapshot');await widgetRevoked.close();
 // Embeddable public passport (#176): allow-listed fields only, typed verification states, no private leak.
 const pv4=JSON.parse(await readFile('test/fixtures/passport/embed-v4.json','utf8'));
 const pRevoked=JSON.parse(await readFile('test/fixtures/passport/embed-v4-revoked.json','utf8'));
 const pV3=JSON.parse(await readFile('test/fixtures/passport/embed-v3.json','utf8'));
 const passportPage=async(body,status=200)=>{const pg=await page.context().newPage();pg.on('pageerror',e=>errors.push(e.message));await pg.route(/\/passport\.json(\?.*)?$/,route=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)}));await pg.goto(root+'passport.html');return pg};
 const leak={...pv4.passport,email:'PRIVATE-EMAIL-176',note:'PRIVATE-NOTE-176',seat:'12A-PRIVATE',registration:'B-PRIVATE',internal:{secret:'PRIVATE-NESTED-176'}};
 const pp=await passportPage(leak);
 await pp.locator('#passport-main[data-state=unknown_issuer]').waitFor();
 assert.equal(await pp.locator('#passport-body').isVisible(),false,'an unpinned issuer shows no profile content');
 assert.match(await pp.locator('#passport-verification').innerText(),/尚未确认的发行者密钥/);
 assert.ok((await pp.content()).includes(pv4.pins[pv4.passport.passportId][0]),'the key fingerprint is shown for explicit confirmation');
 await pp.getByRole('button',{name:'确认并记住此密钥'}).click();
 await pp.locator('#passport-main[data-state=valid]').waitFor();
 assert.equal(await pp.locator('#passport-body').isVisible(),true);
 assert.equal(await pp.locator('.metric').count(),5);
 assert.equal(await pp.locator('.passport-month').count(),2);
 assert.equal(await pp.locator('#passport-title').innerText(),'云端旅人 Cloud Lark');
 assert.equal(await pp.locator('#passport-handle').innerText(),'@skylark');
 assert.match(await pp.locator('#passport-body').innerText(),/2025-03/);
 assert.match(await pp.locator('#passport-body').innerText(),/Ed25519/);
 const validHtml=await pp.content();
 for(const secret of ['PRIVATE-EMAIL-176','PRIVATE-NOTE-176','12A-PRIVATE','B-PRIVATE','PRIVATE-NESTED-176']) assert.ok(!validHtml.includes(secret),`private field leaked into the embed page: ${secret}`);
 assert.equal(await pp.locator('meta[property="og:type"]').getAttribute('content'),'profile');
 assert.match(await pp.locator('meta[property="og:title"]').getAttribute('content'),/云端旅人 Cloud Lark/);
 assert.match(await pp.locator('meta[property="og:description"]').getAttribute('content'),/公开航空护照/);
 assert.match(await pp.locator('meta[name="description"]').getAttribute('content'),/公开航空护照/);
 assert.match(await pp.title(),/云端旅人 Cloud Lark/);
 assert.ok((await pp.evaluate(()=>localStorage.getItem('aerion.passport.pins.v1')||'')).includes(pv4.pins[pv4.passport.passportId][0]),'explicit confirmation stores the pin locally');
 await pp.close();
 const tp=await passportPage({...pv4.passport,displayName:'Tampered Person'});
 await tp.locator('#passport-main[data-state=tampered_content]').waitFor();
 assert.equal(await tp.locator('#passport-body').isVisible(),false,'tampered content is never rendered');
 assert.ok(!(await tp.content()).includes('Tampered Person'));
 await tp.close();
 const rp=await passportPage(pRevoked.passport);
 await rp.locator('#passport-main[data-state=revoked_passport]').waitFor();
 assert.equal(await rp.locator('#passport-body').isVisible(),false,'a revoked passport is never rendered');
 assert.match(await rp.locator('#passport-status').innerText(),/撤销/);
 await rp.close();
 const up=await passportPage(pV3.passport);
 await up.locator('#passport-main[data-state=unsigned]').waitFor();
 assert.equal(await up.locator('#passport-body').isVisible(),true);
 assert.match(await up.locator('#passport-verification').innerText(),/未签名 v3/);
 assert.match(await up.locator('#passport-verification').innerText(),/内容一致性哈希/);
 assert.equal(await up.locator('.metric').count(),5);
 assert.equal(await up.locator('#passport-issuer-section').isVisible(),false,'an unsigned v3 passport shows no issuer block');
 await up.close();
 const np=await passportPage({error:'Passport has not been published'},404);
 await np.locator('#passport-main[data-state=unpublished]').waitFor();
 assert.equal(await np.locator('#passport-body').isVisible(),false);
 await np.close();
 const ep=await passportPage({error:'unavailable'},500);
 await ep.locator('#passport-main[data-state=error]').waitFor();
 assert.equal(await ep.locator('#passport-body').isVisible(),false);
 assert.equal(await ep.getByRole('button',{name:'重新载入'}).isVisible(),true);
 await ep.close();
 await page.goto(url+'#/ledger');const backupWait=page.waitForEvent('download');await page.click('#backup');const backup=await backupWait;const privatePath=join(temp,'aerion.private.json');await backup.saveAs(privatePath);
 const importCsv={name:'import.csv',mimeType:'text/csv',buffer:Buffer.from('Day,Departure,Arrival,AirlineCode,FlightNo,Equipment\n2025-01-05,PVG,HKG,CX,A359,CX1')};
 await page.locator('#import').setInputFiles(importCsv);await page.locator('#import-summary').getByText(/共 1 行/).waitFor();await page.locator('#import-panel details').evaluate(el=>el.open=true);
 await page.locator('#import-mapping select[name=marketingCarrier]').selectOption('AirlineCode');await page.locator('#import-preview').click();await page.locator('#import-summary').getByText(/新增 1/).waitFor();
 // A proposal is not a leg: filing the import writes nothing, and only the approval in the queue writes.
 await page.locator('#import-apply').click();await page.waitForFunction(()=>document.querySelectorAll('#change-list .change-set').length===1);
 assert.equal(await page.locator('#flights .record').count(),1,'a proposal is not a leg');
 const reportWait=page.waitForEvent('download');await page.click('#import-report');const report=await reportWait;const reportPath=join(temp,'report.json');await report.saveAs(reportPath);const importedReport=JSON.parse(await readFile(reportPath,'utf8'));assert.equal(importedReport.counts.added,1);assert.equal(importedReport.counts.proposed,1);assert.equal(importedReport.sha256.length,64);
 // The queue is usable at 390 px and by keyboard: no horizontal overflow, every proposed field labelled, the controls in the tab order, and the decision audited.
 await page.setViewportSize({width:390,height:844});
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390,'the queue does not overflow at 390 px');
 assert.equal(await page.locator('#change-list .change-field input').first().evaluate(input=>input.labels.length>0),true,'every proposed field is labelled');
 await page.locator('#change-list .change-set').getByRole('button',{name:'排除这项'}).focus();
 await page.keyboard.press('Tab');
 assert.equal(await page.evaluate(()=>document.activeElement?.textContent),'批准并写入','the approval is the next stop in the tab order');
 await page.keyboard.press('Enter');
 await page.waitForFunction(()=>document.querySelectorAll('#flights .record').length===2);
 assert.equal(await page.locator('#change-list .change-set[data-change-status=applied]').count(),1);
 await page.setViewportSize({width:1440,height:1000});
 const auditWait=page.waitForEvent('download');await page.click('#backup');const auditDownload=await auditWait;const auditPath=join(temp,'audit.json');await auditDownload.saveAs(auditPath);
 const audited=JSON.parse(await readFile(auditPath,'utf8'));
 for(const kind of ['change.propose','change.approve'])assert.ok(audited.audit.some(entry=>entry.kind===kind),kind+' is audited');
 // Rolling one save back returns to the archive that holds the proposal and no imported leg.
 page.once('dialog',d=>d.accept());await page.click('#rollback-import');await page.waitForFunction(()=>document.querySelectorAll('#flights .record').length===1);
 assert.equal(await page.locator('#change-list .change-set[data-change-status=proposed]').count(),1,'the proposal is back in the queue, not lost');
 await page.locator('#change-list .change-set').getByRole('button',{name:'批准并写入'}).click();await page.waitForFunction(()=>document.querySelectorAll('#flights .record').length===2);
 // The same file again proposes nothing: every row is already in the archive.
 await page.locator('#import').setInputFiles(importCsv);await page.locator('#import-summary').getByText(/共 1 行/).waitFor();await page.locator('#import-panel details').evaluate(el=>el.open=true);
 await page.locator('#import-mapping select[name=marketingCarrier]').selectOption('AirlineCode');await page.locator('#import-preview').click();await page.locator('#import-summary').getByText(/重复 1 行/).waitFor();
 assert.equal(await page.locator('#import-apply').isDisabled(),true);assert.equal(await page.locator('#change-list .change-set').count(),1,'a replay files no second proposal');
 page.once('dialog',d=>d.accept());await page.locator('#flights .record').first().getByRole('button',{name:'删除'}).click();await page.waitForFunction(()=>document.querySelectorAll('#flights .record').length===1);assert.equal(await page.locator('#flights .record').count(),1);
 page.once('dialog',d=>d.accept());await page.locator('#import').setInputFiles(privatePath);await page.getByText('备份已恢复').waitFor();assert.equal(await page.locator('#flights .record').count(),1);
  // Bulk confirm: an imported row without a status stays unknown until the user says so; only rows dated today or earlier are offered, a future row is refused.
  for(const [date,to,number] of [['2025-02-01','HND','MU2'],['2030-01-01','SIN','MU3']]){for(const [k,v] of Object.entries({date,from:'PVG',to,airline:'MU',aircraft:'A320',number,status:'unknown'}))await (k==='status'?form.locator('[name=status]').selectOption(v):form.locator('[name='+k+']').fill(v));await form.getByRole('button',{name:'保存飞行'}).click();await page.waitForFunction(n=>document.querySelectorAll('#flights .record').length===n,date==='2025-02-01'?2:3);}
  assert.match(await page.locator('#ledger-summary').innerText(),/待确认 2/);assert.match(await page.locator('#ledger-pending').innerText(),/确认这 1 段为已飞/);
  page.once('dialog',d=>d.accept());await page.locator('#ledger-pending').getByRole('button',{name:'确认这 1 段为已飞'}).click();await page.waitForFunction(()=>document.querySelectorAll('#flights .status-flown').length===2);
  assert.equal(await page.locator('#ledger-pending').isHidden(),true);assert.match(await page.locator('#status').innerText(),/已确认 1 段为已飞/);
  await page.locator('#flights .record',{hasText:'2030-01-01'}).getByRole('button',{name:'确认已飞'}).click();assert.match(await page.locator('#status').innerText(),/日期在今天之后的记录不能标记为已飞/);assert.equal(await page.locator('#flights .record',{hasText:'2030-01-01'}).locator('.status-unknown').count(),1);
  // A draft is a memory, not a leg: it is stored, listed, edited and deleted under the ledger, it survives a reload, and it changes no count.
  const draftForm=page.locator('#draft-form');const summaryBefore=await page.locator('#ledger-summary').innerText();
  await page.locator('#draft-add').click();await draftForm.locator('[name=carrierHint]').fill('东航');await draftForm.getByRole('button',{name:'保存草稿'}).click();await page.waitForFunction(()=>document.querySelectorAll('#draft-list .draft-row').length===1);
  assert.match(await page.locator('#draft-list .draft-row').innerText(),/东航/);
  assert.equal(await page.locator('#ledger-summary').innerText(),summaryBefore,'a draft is not a leg, so no count moves');assert.equal(await page.locator('#flights .record').count(),3);
  await page.reload();await page.waitForSelector('#draft-list .draft-row');assert.match(await page.locator('#draft-list .draft-row').innerText(),/东航/);
  await page.locator('#draft-list .draft-row').getByRole('button',{name:'编辑'}).click();await draftForm.locator('[name=text]').fill('从杭州飞福冈，回来好像是东航');await draftForm.getByRole('button',{name:'保存草稿'}).click();await page.waitForFunction(()=>document.querySelector('#draft-list')?.textContent.includes('从杭州飞福冈'));
  assert.equal(await page.locator('#draft-list .draft-row').count(),1);assert.equal(await page.evaluate(()=>window.aerionState().drafts.length),1);assert.equal(await page.evaluate(()=>window.aerionState().drafts[0].carrierHints[0]),'东航');
  // Both facts of schema v4 are rows in the details list, whatever the status says.
  const factsRecord=page.locator('#flights .record').first();await factsRecord.locator('details summary').click();assert.match(await factsRecord.innerText(),/航班事实/);assert.match(await factsRecord.innerText(),/乘客经历/);
  // The v3-compatible export is a projection that says what it drops before it writes anything.
  const v3Wait=page.waitForEvent('download');page.once('dialog',d=>{assert.match(d.message(),/1 条草稿/);assert.match(d.message(),/当前档案不会改变/);d.accept()});await page.click('#backup-v3');const v3Download=await v3Wait;assert.equal(v3Download.suggestedFilename(),'aerion.v3.private.json');const v3Path=join(temp,'aerion.v3.private.json');await v3Download.saveAs(v3Path);const v3file=JSON.parse(await readFile(v3Path,'utf8'));assert.equal(v3file.version,3);assert.equal(v3file.drafts,undefined);assert.equal('occurrence' in v3file.flights[0],false);assert.equal('experience' in v3file.flights[0],false);
  assert.equal(await page.evaluate(()=>window.aerionState().drafts.length),1,'the export does not change the archive');
  page.once('dialog',d=>d.accept());await page.locator('#draft-list .draft-row').getByRole('button',{name:'删除'}).click();await page.waitForFunction(()=>document.querySelectorAll('#draft-list .draft-row').length===0);assert.equal(await page.evaluate(()=>window.aerionState().drafts.length),0);
  // Pasted text is parsed locally and masked first. What it reads becomes drafts and a proposal — never a leg — until the traveller approves it, and the
  // report that comes with it carries counts and digests, not the words that were pasted.
  await page.locator('#ingest summary').click();
  await page.locator('#ingest-text').fill('乘客 张三 预订号 ABC123\n2025-06-01 MU5101 PVG → PEK 经济舱 座位 12A');
  await page.locator('#ingest-parse').click();
  await page.waitForFunction(()=>document.querySelector('#ingest-preview')?.textContent.includes('可以提案'));
  const previewText=await page.locator('#ingest-preview').innerText();
  assert.match(previewText,/已遮蔽 2 处（姓名 1、预订号 1）/);assert.ok(!previewText.includes('张三'),'the preview shows the masked text, not the name');
  assert.match(previewText,/← “PVG”/);assert.match(previewText,/← “12A”/);
  assert.equal(await page.locator('#flights .record').count(),3,'parsing writes no leg');
  await page.locator('#ingest-file').click();
  await page.waitForFunction(()=>document.querySelectorAll('#change-list .change-set[data-change-status=proposed]').length===1);
  assert.equal(await page.locator('#flights .record').count(),3,'a filed proposal is not a leg');
  assert.equal(await page.locator('#draft-list .draft-row').count(),1);assert.match(await page.locator('#draft-list .draft-row').innerText(),/来自粘贴解析/);
  const ingestReportWait=page.waitForEvent('download');await page.click('#ingest-report');const ingestReportDownload=await ingestReportWait;const ingestReportPath=join(temp,'ingest-report.json');await ingestReportDownload.saveAs(ingestReportPath);
  const ingestReportText=await readFile(ingestReportPath,'utf8');const ingestReportJson=JSON.parse(ingestReportText);
  assert.equal(ingestReportJson.kind,'aerion-ingest-report');assert.equal(ingestReportJson.counts.proposed,1);assert.equal(ingestReportJson.redactions.total,2);assert.equal(ingestReportJson.sha256.length,64);
  assert.ok(!ingestReportText.includes('张三')&&!ingestReportText.includes('ABC123')&&!ingestReportText.includes('MU5101'),'the report carries no pasted text');
  assert.ok(!(await page.evaluate(()=>JSON.stringify(window.aerionState()))).includes('张三'),'the masked name never reaches the archive');
  await page.locator('#change-list .change-set[data-change-status=proposed]').getByRole('button',{name:'批准并写入'}).click();
  await page.waitForFunction(()=>document.querySelectorAll('#flights .record').length===4);
  const pastedLeg=await page.evaluate(()=>window.aerionState().flights.find(f=>f.date==='2025-06-01'));
  assert.equal(pastedLeg.status,'unknown','a past date with no status word stays unknown');assert.equal(pastedLeg.experience,'unconfirmed');assert.equal(pastedLeg.cabin,'Y');assert.equal(pastedLeg.seat,'12A');
  const promotedDraft=await page.evaluate(()=>window.aerionState().drafts[0]);
  assert.equal(promotedDraft.status,'promoted');assert.equal(promotedDraft.promotedFlightId,pastedLeg.id);assert.match(await page.locator('#draft-list .draft-row').innerText(),/已写入航段：2025-06-01 PVG → PEK/);
  assert.equal(await page.locator('#draft-list .draft-row').getByRole('button',{name:'编辑'}).count(),0,'a draft that became a leg is not editable');
  // The same text again proposes nothing: its leg is already in the archive.
  await page.locator('#ingest-parse').click();await page.locator('#ingest-file').click();
  await page.waitForFunction(()=>document.querySelector('#ingest-status')?.textContent.includes('没有可提案的变更'));
  assert.equal(await page.locator('#change-list .change-set').count(),1,'a replay files no second proposal');assert.equal(await page.locator('#change-list .change-set[data-change-status=proposed]').count(),0);assert.equal(await page.locator('#flights .record').count(),4);
  // A carrier that ceased operating: a pasted leg dated after its last day under its own name is flagged in the preview, and nothing about the leg changes.
  await page.locator('#ingest-text').fill('2026-12-20 OZ1073 NRT → ICN');
  await page.locator('#ingest-parse').click();
  await page.waitForFunction(()=>document.querySelector('#ingest-preview')?.textContent.includes('停止以本名运营'));
  const ceasedText=await page.locator('#ingest-preview').innerText();
  assert.match(ceasedText,/2026-12-16/);assert.match(ceasedText,/Korean Air（KE）/);assert.match(ceasedText,/2026-12-20/);
  assert.equal(await page.locator('#flights .record').count(),4,'the warning writes no leg');assert.equal(await page.locator('#change-list .change-set').count(),1,'and files no proposal');
  await page.locator('#ingest-clear').click();
  assert.equal(await page.locator('#ingest-text').inputValue(),'');
  await page.setViewportSize({width:375,height:800});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),375,'the paste panel does not overflow at 375 px');await page.setViewportSize({width:1440,height:1000});
 // The verification workbench reviews persisted or supplied ADR-0027 reports, writes nothing on load or navigation, and persists every decision as a change set with its base revision, evidence ids and audit.
 await page.goto(url+'#/verify');
 await page.locator('#verify-summary[data-ready=true]').waitFor();
 const verifyBefore=await page.evaluate(()=>({flights:JSON.stringify(window.aerionState().flights),sets:window.aerionState().changeSets.length,audit:window.aerionState().audit.length,raw:localStorage.getItem('aerion.v1')}));
 assert.match(await page.locator('#verify-summary').innerText(),/4 段航程/);
 assert.equal(await page.locator('#verify-groups .verify-group').count(),4,'the room has the four kind groups');
 assert.ok(await page.locator('#verify-groups .verify-item[data-kind=unconfirmed_experience]').count()>=2);
 const verifyAfterOpen=await page.evaluate(()=>({flights:JSON.stringify(window.aerionState().flights),sets:window.aerionState().changeSets.length,audit:window.aerionState().audit.length,raw:localStorage.getItem('aerion.v1')}));
 assert.deepEqual(verifyAfterOpen,verifyBefore,'opening the room writes nothing');
 const verifyLegs=await page.evaluate(()=>window.aerionState().flights.map(f=>({id:f.id,date:f.date,from:f.from,to:f.to,marketingCarrier:f.marketingCarrier,flightNumber:f.flightNumber,status:f.status,aircraftActual:f.aircraftActual,revision:f.revision})));
 const wbBase=new Map(verifyLegs.map(f=>[f.id,f.revision]));
 const pasted=verifyLegs.find(f=>f.date==='2025-06-01');const other=verifyLegs.find(f=>f.id!==pasted.id&&f.date==='2025-01-01')||verifyLegs.find(f=>f.id!==pasted.id);
 const wbArtifact=(id,hex)=>({id,kind:'text',origin:'fixture://verification-workbench',receivedAt:'2026-12-18T00:00:00.000Z',contentSha256:hex.repeat(64),excerpt:'Synthetic fixture evidence for the workbench browser check.'});
 const wbReport=(leg,artifactId,hex,value)=>({version:1,outcome:'partial',subject:{kind:'leg',id:leg.id,key:null},stated:{kind:'leg',id:leg.id,date:leg.date,origin:leg.from,destination:leg.to,marketingCarrier:leg.marketingCarrier,flightNumber:leg.flightNumber,status:leg.status},dimensions:{flight_exists:{state:'verified',value:'yes',field:null,evidenceIds:[artifactId],sources:[],basis:'the fixture states the flight exists'},flight_operated:{state:'verified',value:'yes',field:null,evidenceIds:[artifactId],sources:[],basis:'the fixture states the flight operated'},traveller_flew:{state:'unknown',value:null,field:null,evidenceIds:[],sources:[],basis:'only the traveller can confirm they were on a flight'},operating_carrier:{state:'unknown',value:null,field:'operatingCarrier',evidenceIds:[],sources:[],basis:'no source states the operator'},registration:{state:'unknown',value:null,field:'registration',evidenceIds:[],sources:[],basis:'no source states a registration'},actual_type:{state:'unknown',value:null,field:'aircraftActual',evidenceIds:[],sources:[],basis:'no source states the aircraft type'}},conflicts:[],proposals:[{field:'aircraftActual',to:value,evidenceIds:[artifactId],writable:true,reason:''}],artifacts:[wbArtifact(artifactId,hex)],evidence:[],assertions:[],changeSet:null,unknowns:[{dimension:'traveller_flew',reason:'never_concluded'}],limits:[],generatedAt:'2026-12-18T00:00:00.000Z',error:null});
 const wbReports=[wbReport(pasted,'art_wb_1','c','B789'),wbReport(other,'art_wb_2','d','A359')];
 const wbRawBeforeLoad=await page.evaluate(()=>localStorage.getItem('aerion.v1'));
 await page.locator('#verify-report-file').setInputFiles({name:'verification-reports.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(wbReports))});
 await page.waitForFunction(()=>document.querySelectorAll('#verify-groups .verify-item[data-kind=unknown_type]').length===2);
 assert.match(await page.locator('#verify-status').innerText(),/尚未写入任何记录/);
 const wbAfterLoad=await page.evaluate(()=>({sets:window.aerionState().changeSets.length,audit:window.aerionState().audit.length,raw:localStorage.getItem('aerion.v1')}));
 assert.equal(wbAfterLoad.sets,verifyBefore.sets,'loading a supplied report files no change set');assert.equal(wbAfterLoad.audit,verifyBefore.audit);assert.equal(wbAfterLoad.raw,wbRawBeforeLoad,'loading a supplied report writes nothing to storage');
 const wbBulk=page.locator('#verify-groups .verify-group[data-kind=unknown_type] .verify-bulk');
 assert.match(await wbBulk.innerText(),/文本/);
 await page.setViewportSize({width:390,height:844});
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390,'the workbench does not overflow at 390 px');
 await wbBulk.getByRole('button',{name:/批量采纳本组/}).focus();
 await page.keyboard.press('Enter');
 await page.waitForFunction(()=>window.aerionState().changeSets.filter(set=>String(set.source?.ref||'').startsWith('verification:')).length===1);
 const wbBulkState=await page.evaluate(()=>{const state=window.aerionState();return {set:state.changeSets.find(set=>String(set.source?.ref||'').startsWith('verification:')),pasted:state.flights.find(f=>f.date==='2025-06-01'),other:state.flights.find(f=>f.date==='2025-01-01'),audit:state.audit.map(entry=>entry.kind),artifacts:state.artifacts.map(artifact=>artifact.id)}});
 assert.equal(wbBulkState.set.status,'applied');assert.equal(wbBulkState.set.items.length,2);
 assert.ok(wbBulkState.set.items.every(item=>item.base===wbBase.get(item.legId)&&item.evidenceIds.length===1&&['art_wb_1','art_wb_2'].includes(item.evidenceIds[0])));
 assert.equal(wbBulkState.pasted.aircraftActual,'B789');assert.equal(wbBulkState.other.aircraftActual,'A359');
 assert.ok(wbBulkState.audit.includes('change.propose')&&wbBulkState.audit.includes('change.approve'));
 assert.ok(wbBulkState.artifacts.includes('art_wb_1')&&wbBulkState.artifacts.includes('art_wb_2'));
 await page.setViewportSize({width:1440,height:1000});
 await page.reload();
 await page.locator('#verify-summary[data-ready=true]').waitFor();
 assert.equal(await page.locator('#verify-decisions .change-set[data-change-status=applied]').count(),1,'the bulk decision persists in the archive');
 assert.equal(await page.locator('#verify-decisions .change-set').first().getByText('verification:bulk').count(),1);
 assert.equal(await page.evaluate(()=>window.aerionState().flights.find(f=>f.date==='2025-06-01').aircraftActual),'B789','the written field survives a reload');
 const wbOperator=wbReport(pasted,'art_wb_3','e','CA');
 wbOperator.proposals=[{field:'operatingCarrier',to:'CA',evidenceIds:['art_wb_3'],writable:true,reason:''}];
 await page.locator('#verify-report-file').setInputFiles({name:'verification-operator.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(wbOperator))});
 await page.locator('#verify-groups .verify-item[data-kind=codeshare_conflict]').waitFor();
 const codeshare=page.locator('#verify-groups .verify-item[data-kind=codeshare_conflict]');
 await codeshare.locator('input').fill('MU');
 await codeshare.getByRole('button',{name:'保存修改'}).click();
 await page.waitForFunction(()=>window.aerionState().changeSets.filter(set=>String(set.source?.ref||'').startsWith('verification:')).length===2);
 const wbEdited=await page.evaluate(()=>{const state=window.aerionState();const set=state.changeSets.filter(row=>String(row.source?.ref||'').startsWith('verification:')).at(-1);return {status:set.status,change:set.items[0].changes[0],operator:state.flights.find(f=>f.date==='2025-06-01').operatingCarrier,audit:state.audit.map(entry=>entry.kind)}});
 assert.equal(wbEdited.status,'applied');assert.equal(wbEdited.change.to,'MU');assert.equal(wbEdited.change.edited,true);assert.equal(wbEdited.operator,'MU');assert.ok(wbEdited.audit.includes('change.edit'));
 const codeshareAgain=page.locator('#verify-groups .verify-item[data-kind=codeshare_conflict]');
 await codeshareAgain.getByRole('button',{name:'不更改'}).click();
 await page.waitForFunction(()=>window.aerionState().changeSets.filter(set=>String(set.source?.ref||'').startsWith('verification:')).length===3);
 const wbRejected=await page.evaluate(()=>{const state=window.aerionState();const set=state.changeSets.filter(row=>String(row.source?.ref||'').startsWith('verification:')).at(-1);return {status:set.status,operator:state.flights.find(f=>f.date==='2025-06-01').operatingCarrier,evidence:set.items[0].evidenceIds,base:set.items[0].base,audit:state.audit.map(entry=>entry.kind)}});
 assert.equal(wbRejected.status,'rejected');assert.equal(wbRejected.operator,'MU','a rejected decision writes no leg');assert.ok(wbRejected.audit.includes('change.reject'));assert.ok(wbRejected.evidence.includes('art_wb_3'));assert.equal(wbRejected.base,3);
 // Personal memory: source and updated time are stored, edits and local export stay on the device, deletion leaves no entry, and 390px does not overflow.
 await page.setViewportSize({width:390,height:844});
 await page.goto(url+'#/settings');await page.locator('#memory-panel').waitFor();
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true,'memory panel fits a 390px viewport');
 await page.selectOption('#memory-kind','home_airport');await page.fill('#memory-value','PVG');await page.fill('#memory-number','30');await page.click('#memory-submit');
 await page.waitForFunction(()=>window.aerionState().memory?.length===1);
 const mem1=await page.evaluate(()=>window.aerionState().memory[0]);
 assert.equal(mem1.kind,'home_airport');assert.equal(mem1.value,'PVG');assert.equal(mem1.number,30);assert.equal(mem1.scope,'permanent');assert.equal(mem1.source.kind,'user');assert.equal(mem1.source.ref,'settings');assert.ok(mem1.updatedAt);
 const memText1=await page.locator('#memory-list').innerText();assert.match(memText1,/常用出发机场 · PVG/);assert.match(memText1,/来源 用户（settings）/);assert.match(memText1,/更新于/);assert.match(await page.locator('#memory-status').innerText(),/记忆已保存/);
 await page.locator('#memory-list li').first().getByRole('button',{name:'编辑'}).click();await page.fill('#memory-value','MEMORY-SECRET-76');await page.click('#memory-submit');
 await page.waitForFunction(()=>window.aerionState().memory?.[0]?.value==='MEMORY-SECRET-76');
 const mem2=await page.evaluate(()=>window.aerionState().memory[0]);assert.equal(mem2.number,30);assert.equal(mem2.source.ref,'settings:edit');assert.ok(mem2.updatedAt);assert.match(await page.locator('#memory-list').innerText(),/常用出发机场 · MEMORY-SECRET-76/);
 const memoryDownload=page.waitForEvent('download');await page.click('#memory-export');const memoryExport=await memoryDownload;const exportPath=join(temp,'memory-export.json');await memoryExport.saveAs(exportPath);
 const exportedMemory=JSON.parse(await readFile(exportPath,'utf8'));assert.equal(exportedMemory.format,'aerion-memory-v1');assert.equal(exportedMemory.items.length,1);assert.equal(exportedMemory.items[0].value,'MEMORY-SECRET-76');assert.equal(exportedMemory.items[0].source.ref,'settings:edit');assert.equal(exportedMemory.items[0].updatedAt,mem2.updatedAt);
 await page.reload();await page.locator('#memory-panel').waitFor();
 const memReload=await page.evaluate(()=>window.aerionState().memory?.[0]);assert.equal(memReload.value,'MEMORY-SECRET-76');assert.match(await page.locator('#memory-list').innerText(),/常用出发机场 · MEMORY-SECRET-76/);
 page.once('dialog',dialog=>dialog.accept());await page.locator('#memory-list li').first().getByRole('button',{name:'删除'}).click();
 await page.waitForFunction(()=>window.aerionState().memory?.length===0);assert.match(await page.locator('#memory-list').innerText(),/尚未保存任何个人记忆/);
 assert.equal(await page.evaluate(()=>localStorage.getItem('aerion.v1.previous')?.includes('MEMORY-SECRET-76')),false,'deleted memory is not retained in localStorage previous backup');
 await page.selectOption('#memory-kind','research_history');await page.fill('#memory-value','ANA award research');await page.check('#memory-adopted');await page.click('#memory-submit');
 await page.waitForFunction(()=>window.aerionState().memory?.length===1);assert.equal(await page.evaluate(()=>window.aerionState().memory[0].adopted),true);
 page.once('dialog',dialog=>dialog.accept());await page.click('#memory-clear');await page.waitForFunction(()=>window.aerionState().memory?.length===0);
 assert.equal(await page.evaluate(()=>localStorage.getItem('aerion.v1.previous')?.includes('ANA award research')),false,'cleared memory is not retained in localStorage previous backup');
 await page.setViewportSize({width:1440,height:1000});
 // Two independent tabs race to save the same snapshot; exactly one succeeds.
 const peer=await context.newPage();await peer.goto(url);
 const prepare=async p=>p.evaluate(async()=>{
   const {StateStore}=await import('./storage.mjs');
   window.raceStore=new StateStore(localStorage,'aerion.test.concurrent',x=>x);
   window.raceStore.load();
 });
 await prepare(page);await prepare(peer);
 const race=await Promise.all([page,peer].map((p,i)=>p.evaluate(async value=>{
   try{await window.raceStore.saveLocked({value});return 'saved'}catch{return 'conflict'}
 },i)));
 assert.deepEqual(race.sort(),['conflict','saved']);
 await peer.close();
 await page.setViewportSize({width:375,height:800});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),375);assert.deepEqual(errors,[]);
 // On the phone: nothing emoji-capable is rendered as text, and every icon that is drawn has a box.
 const drawn=await page.evaluate(()=>{const text=document.body.innerText;const icons=[...document.querySelectorAll('svg.glyph')].filter(svg=>svg.getClientRects().length>0);return{emoji:['\u2197','\u2199','\u2708'].filter(ch=>text.includes(ch)),count:icons.length,broken:icons.filter(svg=>{const box=svg.getBoundingClientRect();return box.width===0||box.height===0||!svg.querySelector('path,use')}).length}});
 assert.deepEqual(drawn.emoji,[],'an emoji-capable arrow is rendered as text');assert.ok(drawn.count>0,'the page draws its icons');assert.equal(drawn.broken,0,'every drawn icon has a box');
 // An operator outside the curated registry still lights up exactly once.
 const journal=await browser.newPage({viewport:{width:375,height:840}});
 await calmScroll(journal.context());
 await journal.goto(url+'#/add');
 const flightForm=journal.locator('#flight-form');
 for(const [i,date] of ['2025-07-02','2025-06-01'].entries()){
  for(const [name,value] of Object.entries({date,from:'DUB',to:'STN',airline:'BA',operatingCarrier:'Ryanair'})){
   const field=flightForm.locator('[name='+name+']');
   await field.fill(value);
   if(name==='from'){
    await journal.locator('#flight-form .entity-suggestions:not([hidden]) .entity-option[data-code=DUB]').waitFor();
    const shown=await journal.locator('#flight-form .entity-suggestions:not([hidden]) .entity-option').count();
    assert.ok(shown>0&&shown<=20,'airport suggestions stay bounded');
   }
   if(name==='operatingCarrier'){
    await journal.locator('#flight-form .entity-suggestions:not([hidden]) .entity-option[data-code=FR]').waitFor();
    const shown=await journal.locator('#flight-form .entity-suggestions:not([hidden]) .entity-option').count();
    assert.ok(shown>0&&shown<=20,'airline suggestions stay bounded');
   }
  }
  await flightForm.getByRole('button',{name:'保存飞行'}).click();
  await journal.waitForFunction(n=>document.querySelectorAll('.journey-record').length===n,i+1);
 }
 await journal.goto(url+'#/hangar');
 await journal.locator('[data-room=mark-wall-block]').click();
 const carrier=journal.locator('#mark-wall [data-entity-key="airline:FR"][data-lit=true]');
 await carrier.waitFor();
 assert.match(await carrier.innerText(),/2 次 · 首次乘坐 2025-06-01/);
 assert.equal(await journal.locator('#wall-progress strong').innerText(),'已点亮 1 家航司');assert.equal(await journal.locator('#wall-progress span').innerText(),'按实际承运人统计');
 assert.equal(await journal.locator('.mark-tile').evaluateAll(rows=>new Set(rows.map(row=>row.offsetTop)).size),8);
 await journal.locator('[data-room=collections]').click();
 assert.doesNotMatch(await journal.locator('#collections').innerText(),/航司.*\/ 26|未飞 26 家航司/);
 await journal.close();
 // Without JavaScript the markup must still read as static pages: the noscript stylesheet reveals every page the router would otherwise mount on demand.
 const plainContext=await browser.newContext({viewport:{width:1440,height:1000},javaScriptEnabled:false});const plain=await plainContext.newPage();await plain.goto(url);assert.equal(await plain.locator('main [data-page]').count(),14);assert.equal(await plain.locator('#knowledge').isVisible(),true);await plainContext.close();
 // Scroll behaviour itself, in a context that keeps the product's own stylesheet: smooth by default, instant when the traveller asks for less motion, and a
 // route change lands at the top in the frame that mounts the new world — a view transition cross-fades two still frames, so a scroll that animated inside
 // it would only show as a jump when the fade ended.
 const motionContext=await browser.newContext({viewport:{width:1440,height:1000}});const motion=await motionContext.newPage();await motion.goto(url+'#/research');
 assert.equal(await motion.evaluate(()=>getComputedStyle(document.documentElement).scrollBehavior),'smooth');
 const motionForm=motion.locator('#explore-form');await motionForm.locator('[name=anchor]').fill('PVG');await motionForm.getByRole('button').click();await motion.waitForSelector('#gap-list article');
 const motionMounted=name=>motion.waitForFunction(n=>{const sections=[...document.querySelectorAll('main [data-page]')];return sections.length===1&&sections[0].dataset.page.split(' ').includes(n)},name);
 const motionTop=()=>motion.evaluate(()=>window.scrollY);
 // The search can start a smooth jump. Wait for that jump and layout to settle
 // before establishing the baseline for the settled-position case.
 await motion.evaluate(async()=>{
   await document.fonts.ready;
   let last=window.scrollY,stable=0;
   for(let frames=0;stable<4&&frames<180;frames++){
     await new Promise(resolve=>requestAnimationFrame(resolve));
     stable=window.scrollY===last?stable+1:0;
     last=window.scrollY;
   }
   window.scrollTo({top:600,behavior:'instant'});
 });
 assert.equal(await motionTop(),600);
 await motion.evaluate(()=>{location.hash='#/ledger'});await motionMounted('ledger');
 assert.equal(await motionTop(),0,'a route change from a settled position starts at the top at once');
 // While a smooth jump is still in flight the same must hold; one frame later is when a running animation would otherwise add its last step to the new position.
 await motion.evaluate(()=>window.scrollTo({top:900}));await motion.evaluate(()=>{location.hash='#/research'});await motionMounted('research');
 await motion.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
 assert.equal(await motionTop(),0,'a route change during a smooth jump starts at the top at once');
 await motion.emulateMedia({reducedMotion:'reduce'});
 assert.equal(await motion.evaluate(()=>getComputedStyle(document.documentElement).scrollBehavior),'auto');
 await motionContext.close();
 // The first-run path, each door in its own empty archive: three cards that carry no sample flight, three real channels, a dismissal that survives a reload,
 // and a first confirmed leg named from its own data.
 const firstRunContext=await browser.newContext({viewport:{width:375,height:800}});await calmScroll(firstRunContext);const firstRun=await firstRunContext.newPage();firstRun.on('pageerror',e=>errors.push(e.message));
 await firstRun.goto(url);await firstRun.locator('#first-run').waitFor();
 assert.equal(await firstRun.locator('.first-run-card').count(),3);
 assert.equal(await firstRun.evaluate(()=>document.documentElement.scrollWidth),375,'the first-run cards do not overflow at 375 px');
 assert.doesNotMatch(await firstRun.locator('#first-run').innerText(),/[0-9]/,'the cards carry no sample flight, number or date');
 assert.equal(await firstRun.locator('#next-action').isHidden(),true,'the cards replace the single call to action');
 for(const [width,height] of await firstRun.locator('.first-run-card .button, #first-run-dismiss').evaluateAll(nodes=>nodes.map(n=>{const r=n.getBoundingClientRect();return [r.width,r.height]})))assert.ok(width>=24&&height>=24,'every door is at least 24×24 px');
 // The paste door opens the real channel: the ledger world mounts, the panel opens and the text box has the focus.
 await firstRun.locator('.first-run-card .button[data-door=ingest]').click();
 await firstRun.waitForFunction(()=>{const s=[...document.querySelectorAll('main [data-page]')];return s.length===1&&s[0].dataset.page.includes('ledger')&&document.querySelector('#ingest')?.open===true&&document.activeElement?.id==='ingest-text'});
 await firstRun.locator('#ingest-text').fill('乘客 张三 预订号 ABC123\n2025-06-01 MU5101 PVG → PEK 经济舱 座位 12A');
 await firstRun.locator('#ingest-parse').click();await firstRun.waitForFunction(()=>document.querySelector('#ingest-status').textContent.includes('可以提案'));
 await firstRun.locator('#ingest-file').click();await firstRun.waitForFunction(()=>document.querySelectorAll('#change-list .change-set').length===1);
 assert.equal(await firstRun.locator('#flights .record').count(),0,'a proposal is not a leg');
 await firstRun.goto(url);await firstRun.locator('#metrics .metric').first().waitFor();
 assert.equal(await firstRun.locator('#first-run').isVisible(),false,'an archive that has started never shows the cards');
 await firstRunContext.close();
 // The import door opens the real file chooser.
 const importDoorContext=await browser.newContext({viewport:{width:1440,height:1000}});await calmScroll(importDoorContext);const importDoor=await importDoorContext.newPage();importDoor.on('pageerror',e=>errors.push(e.message));
 await importDoor.goto(url);await importDoor.locator('#first-run').waitFor();
 const doorChooser=importDoor.waitForEvent('filechooser');await importDoor.locator('.first-run-card .button[data-door=import]').click();
 await (await doorChooser).setFiles({name:'door.csv',mimeType:'text/csv',buffer:Buffer.from('Day,Departure,Arrival,AirlineCode,FlightNo,Equipment\n2025-01-05,PVG,HKG,CX,A359,CX1')});
 await importDoor.locator('#import-summary').getByText(/共 1 行/).waitFor();
 await importDoorContext.close();
 // The form door opens the real form, and the first confirmed leg is named from its own data.
 const formDoorContext=await browser.newContext({viewport:{width:1440,height:1000}});await calmScroll(formDoorContext);const formDoor=await formDoorContext.newPage();formDoor.on('pageerror',e=>errors.push(e.message));
 await formDoor.goto(url);await formDoor.locator('#first-run').waitFor();
 await formDoor.locator('.first-run-card .button[data-door=add]').click();
 await formDoor.waitForFunction(()=>{const s=[...document.querySelectorAll('main [data-page]')];return s.length===1&&s[0].dataset.page.includes('ledger')&&document.activeElement?.name==='date'});
 const doorForm=formDoor.locator('#flight-form');
 for(const [k,v] of Object.entries({date:'2024-12-01',from:'SFO',to:'PVG',airline:'UA',aircraft:'B77W',number:'UA857'}))await doorForm.locator('[name='+k+']').fill(v);
 await doorForm.getByRole('button',{name:'保存飞行'}).click();
 await formDoor.locator('#unlocked .unlock-first').waitFor();
 const firstLeg=await formDoor.locator('#unlocked .unlock-first').innerText();
 for(const part of ['SFO → PVG','2024-12-01','按票面航司 UA','机型 B77W','SFO–PVG'])assert.ok(firstLeg.includes(part),'the first leg is named from its own data: '+firstLeg);
 for(const [k,v] of Object.entries({date:'2025-03-01',from:'PVG',to:'SZX',airline:'MU',aircraft:'A320',number:'MU0001'}))await doorForm.locator('[name='+k+']').fill(v);
 await doorForm.getByRole('button',{name:'保存飞行'}).click();
 await formDoor.waitForFunction(()=>document.querySelectorAll('#flights .record').length===2&&document.querySelector('#unlocked')?.textContent.includes('MU'));
 assert.equal(await formDoor.locator('#unlocked .unlock-first').count(),0,'the first-leg sentence is shown once');
 await formDoor.goto(url);await formDoor.locator('#metrics .metric').first().waitFor();
 assert.equal(await formDoor.locator('#first-run').isVisible(),false,'an archive with a leg never shows the cards');
 await formDoorContext.close();
 // A dismissal is the traveller's own choice, and it survives a reload.
 const dismissContext=await browser.newContext({viewport:{width:1440,height:1000}});await calmScroll(dismissContext);const dismiss=await dismissContext.newPage();dismiss.on('pageerror',e=>errors.push(e.message));
 await dismiss.goto(url);await dismiss.locator('#first-run').waitFor();
 await dismiss.locator('#first-run-dismiss').click();
 await dismiss.waitForFunction(()=>document.querySelector('#first-run')?.hidden===true);
 assert.equal(await dismiss.locator('#next-action').isVisible(),true,'the single call to action returns');
 await dismiss.reload();await dismiss.locator('#metrics .metric').first().waitFor();
 assert.equal(await dismiss.locator('#first-run').isVisible(),false,'a dismissal survives a reload');
 assert.ok(await dismiss.evaluate(()=>JSON.parse(localStorage.getItem('aerion.v1')).settings.firstRunDismissedAt),'the dismissal is stored in the archive');
 await dismissContext.close();
 // Private artefacts: metadata only in the archive, bytes device-local in
 // IndexedDB, verified on read, exported with files as a zip and restored on a
 // fresh profile. The attach UI exposes image and PDF only.
 const artefactContext=await browser.newContext({viewport:{width:1440,height:1000},acceptDownloads:true});await calmScroll(artefactContext);
 const artefactPage=await artefactContext.newPage();artefactPage.on('pageerror',e=>errors.push(e.message));
 await artefactPage.goto(url);await artefactPage.locator('#first-run').waitFor();
 await artefactPage.locator('.first-run-card .button[data-door=add]').click();
 await artefactPage.waitForFunction(()=>document.activeElement?.name==='date');
 const artefactForm=artefactPage.locator('#flight-form');
 for(const [k,v] of Object.entries({date:'2026-03-01',from:'PVG',to:'SZX',airline:'MU',aircraft:'A320',number:'MU0001'}))await artefactForm.locator('[name='+k+']').fill(v);
 await artefactForm.getByRole('button',{name:'保存飞行'}).click();
 await artefactPage.locator('#flights .record').first().waitFor();
 await artefactPage.goto(url+'#/ledger');await artefactPage.locator('#flights .record').first().waitFor();
 const artefactRecord=artefactPage.locator('#flights .record').first();await artefactRecord.locator('details summary').click();
 const attachmentInput=artefactRecord.locator('.attach-input');
 assert.equal(await attachmentInput.getAttribute('accept'),'image/jpeg,image/png,image/webp,image/gif,application/pdf','the attach UI exposes image and PDF only');
 assert.match(await artefactRecord.locator('.attach-button').innerText(),/单个不超过 25 MB/,'the attach UI states the product cap');
 const pngBytes=await readFile('brand/icon-192.png');
 const pdfBytes=Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
 const archiveBefore=await artefactPage.evaluate(()=>localStorage.getItem('aerion.v1')||'');
 await attachmentInput.setInputFiles({name:'boarding.png',mimeType:'image/png',buffer:pngBytes});
 await artefactRecord.locator('.attachment[data-state=ready]').waitFor({state:'attached'});
 if(!(await artefactRecord.locator('details').evaluate(d=>d.open)))await artefactRecord.locator('details summary').click();
 await artefactRecord.locator('.attachment[data-state=ready] img.attachment-thumb').waitFor();
 const imageId=await artefactRecord.locator('.attachment').first().getAttribute('data-artifact-id');
 assert.match(imageId,/^art_[a-f0-9]{32}$/);
 assert.equal(await artefactRecord.locator('.attachment[data-state=ready] img.attachment-thumb').evaluate(img=>img.complete&&img.naturalWidth>0?true:new Promise(resolve=>{img.onload=()=>resolve(img.naturalWidth>0);img.onerror=()=>resolve(false)})),true,'the verified image paints a thumbnail');
 const archiveAfter=await artefactPage.evaluate(()=>localStorage.getItem('aerion.v1')||'');
 assert.ok(archiveAfter.length-archiveBefore.length<2000,'the archive grows by metadata only, not by the image bytes');
 assert.equal(archiveAfter.includes(pngBytes.toString('base64').slice(0,40)),false,'image bytes never enter the archive JSON');
 // A valid PNG download is verified against the metadata hash before download.
 const pngDownloadWait=artefactPage.waitForEvent('download');await artefactRecord.getByRole('button',{name:'下载图片'}).click();
 const pngDownload=await pngDownloadWait;assert.equal(pngDownload.suggestedFilename(),imageId+'.png');const pngPath=join(temp,imageId+'.png');await pngDownload.saveAs(pngPath);
 const pngHash=createHash('sha256').update(await readFile(pngPath)).digest('hex');
 assert.equal(await artefactPage.evaluate(id=>window.aerionState().artifacts.find(a=>a.id===id)?.contentSha256,imageId),pngHash);
 // A PDF attaches beside the image and offers a download, not a thumbnail.
 await attachmentInput.setInputFiles({name:'receipt.pdf',mimeType:'application/pdf',buffer:pdfBytes});
 await artefactPage.locator('.attachment-list .attachment').nth(1).waitFor({state:'attached'});
 if(!(await artefactRecord.locator('details').evaluate(d=>d.open)))await artefactRecord.locator('details summary').click();
 await artefactPage.locator('.attachment-list .attachment').nth(1).waitFor();
 assert.equal(await artefactPage.locator('.attachment-list .attachment').count(),2);
 const pdfId=await artefactPage.locator('.attachment').nth(1).getAttribute('data-artifact-id');
 assert.equal(await artefactPage.locator('.attachment').nth(1).getByRole('button',{name:'下载 PDF'}).count(),1);
 const pdfDownloadWait=artefactPage.waitForEvent('download');await artefactPage.locator('.attachment').nth(1).getByRole('button',{name:'下载 PDF'}).click();
 const pdfDownload=await pdfDownloadWait;assert.equal(pdfDownload.suggestedFilename(),pdfId+'.pdf');const pdfPath=join(temp,pdfId+'.pdf');await pdfDownload.saveAs(pdfPath);
 assert.equal(createHash('sha256').update(await readFile(pdfPath)).digest('hex'),await artefactPage.evaluate(id=>window.aerionState().artifacts.find(a=>a.id===id)?.contentSha256,pdfId));
 // Other schema kinds stay out of the attach UI.
 await attachmentInput.setInputFiles({name:'notes.txt',mimeType:'text/plain',buffer:Buffer.from('not an attachment')});
 await artefactPage.locator('#status').getByText(/只支持图片和 PDF 附件/).waitFor();
 assert.equal(await artefactPage.locator('.attachment-list .attachment').count(),2);
 // The product cap (issue #116): a larger file is refused before it is read,
 // so nothing is stored and the archive is untouched.
 const archiveBeforeCap=await artefactPage.evaluate(()=>localStorage.getItem('aerion.v1')||'');
 await attachmentInput.setInputFiles({name:'huge.png',mimeType:'image/png',buffer:Buffer.alloc(PRODUCT_BYTE_CAP+1)});
 await artefactPage.locator('#status').getByText(/附件超过单个文件 25 MB 的上限/).waitFor();
 assert.equal(await artefactPage.locator('.attachment-list .attachment').count(),2);
 assert.equal(await artefactPage.evaluate(()=>localStorage.getItem('aerion.v1')||''),archiveBeforeCap,'a refused file leaves the archive untouched');
 // Export with files: metadata JSON plus files and a manifest mapping id -> file name -> sha256.
 const zipWait=artefactPage.waitForEvent('download');await artefactPage.click('#backup-files');const zipDownload=await zipWait;
 assert.equal(zipDownload.suggestedFilename(),'aerion.private.with-files.zip');const zipPath=join(temp,'aerion.private.with-files.zip');await zipDownload.saveAs(zipPath);
 const zipBuffer=await readFile(zipPath);const zipEntries=new Map(readZip(zipBuffer).map(entry=>[entry.name,entry.data]));
 const zipManifest=JSON.parse(new TextDecoder().decode(zipEntries.get('manifest.json')));
 const zipArchive=JSON.parse(new TextDecoder().decode(zipEntries.get('archive.json')));
 assert.equal(zipManifest.kind,'aerion-artefacts');
 assert.equal(zipManifest.files[imageId].fileName,'artefacts/'+imageId+'.png');
 assert.equal(zipManifest.files[imageId].sha256,pngHash);
 assert.equal(zipManifest.files[pdfId].sha256,createHash('sha256').update(pdfBytes).digest('hex'));
 assert.equal(zipArchive.artifacts.length,2,'the archive in the zip holds metadata only');
 assert.equal(JSON.stringify(zipArchive).includes(pngBytes.toString('base64').slice(0,40)),false);
 // Missing and corrupted blobs show 文件缺失 with the metadata hash, never an empty image.
 const pngHashInState=await artefactPage.evaluate(id=>window.aerionState().artifacts.find(a=>a.id===id)?.contentSha256,imageId);
 await artefactPage.evaluate(async id=>{
  await new Promise((resolve,reject)=>{const request=indexedDB.open('aerion-artefacts-v1',1);request.onerror=()=>reject(request.error);request.onsuccess=()=>{const db=request.result;const tx=db.transaction('blobs','readwrite');tx.objectStore('blobs').delete(id);tx.oncomplete=()=>{db.close();resolve()};tx.onerror=()=>reject(tx.error)}});
 },imageId);
 await artefactPage.reload();await artefactPage.locator('#flights .record').first().waitFor();
 const reloadedRecord=artefactPage.locator('#flights .record').first();await reloadedRecord.locator('details summary').click();
 const missingImage=reloadedRecord.locator('.attachment[data-artifact-id='+imageId+']');
 await missingImage.locator('.attachment-missing').waitFor();
 assert.match(await missingImage.innerText(),/文件缺失/);assert.ok((await missingImage.innerText()).includes(pngHashInState),'the missing state names the metadata hash');
 assert.equal(await missingImage.locator('img').count(),0,'a missing blob is never an empty image');
 await artefactPage.evaluate(async id=>{
  await new Promise((resolve,reject)=>{const request=indexedDB.open('aerion-artefacts-v1',1);request.onerror=()=>reject(request.error);request.onsuccess=()=>{const db=request.result;const tx=db.transaction('blobs','readwrite');const store=tx.objectStore('blobs');const get=store.get(id);get.onsuccess=()=>{store.put({...get.result,bytes:new Uint8Array([1,2,3])})};tx.oncomplete=()=>{db.close();resolve()};tx.onerror=()=>reject(tx.error)}});
 },pdfId);
 await artefactPage.reload();await artefactPage.locator('#flights .record').first().waitFor();
 const corruptRecord=artefactPage.locator('#flights .record').first();await corruptRecord.locator('details summary').click();
 const corruptPdf=corruptRecord.locator('.attachment[data-artifact-id='+pdfId+']');
 await corruptPdf.locator('.attachment-missing').waitFor();
 assert.match(await corruptPdf.innerText(),/文件缺失/);
 // Deleting removes bytes and metadata together and records the audit entry.
 await artefactPage.evaluate(async id=>{
  await new Promise((resolve,reject)=>{const request=indexedDB.open('aerion-artefacts-v1',1);request.onerror=()=>reject(request.error);request.onsuccess=()=>{const db=request.result;const tx=db.transaction('blobs','readwrite');const store=tx.objectStore('blobs');store.put({id,contentType:'image/png',bytes:new Uint8Array([9,9,9])});tx.oncomplete=()=>{db.close();resolve()};tx.onerror=()=>reject(tx.error)}});
 },imageId);
 await artefactPage.reload();await artefactPage.locator('#flights .record').first().waitFor();
 const deleteRecord=artefactPage.locator('#flights .record').first();await deleteRecord.locator('details summary').click();
 const toDelete=deleteRecord.locator('.attachment[data-artifact-id='+imageId+']');await toDelete.waitFor();
 artefactPage.once('dialog',d=>d.accept());await toDelete.getByRole('button',{name:'删除'}).click();
 await deleteRecord.locator('.attachment[data-artifact-id='+imageId+']').waitFor({state:'detached'});
 const afterDelete=await artefactPage.evaluate(async id=>{
  const state=window.aerionState();const hasMetadata=state.artifacts.some(a=>a.id===id);
  const hasAudit=state.audit.some(entry=>entry.kind==='artifact.delete'&&entry.ref===id);
  const hasBlob=await new Promise((resolve,reject)=>{const request=indexedDB.open('aerion-artefacts-v1',1);request.onerror=()=>reject(request.error);request.onsuccess=()=>{const db=request.result;const get=db.transaction('blobs','readonly').objectStore('blobs').get(id);get.onsuccess=()=>{db.close();resolve(Boolean(get.result))};get.onerror=()=>reject(get.error)}});
  return {hasMetadata,hasAudit,hasBlob};
 },imageId);
 assert.deepEqual(afterDelete,{hasMetadata:false,hasAudit:true,hasBlob:false});
 // Importing the zip on a fresh profile restores both metadata and verified files.
 const restoreContext=await browser.newContext({viewport:{width:1440,height:1000},acceptDownloads:true});await calmScroll(restoreContext);
 const restorePage=await restoreContext.newPage();restorePage.on('pageerror',e=>errors.push(e.message));
 await restorePage.goto(url);await restorePage.locator('#first-run').waitFor();
 restorePage.once('dialog',d=>d.accept());
 const restoreChooser=restorePage.waitForEvent('filechooser');
 await restorePage.locator('.first-run-card .button[data-door=import]').click();
 await (await restoreChooser).setFiles({name:'aerion.private.with-files.zip',mimeType:'application/zip',buffer:zipBuffer});
 await restorePage.locator('#status').getByText(/备份与附件已恢复/).waitFor();
 await restorePage.goto(url+'#/ledger');await restorePage.locator('#flights .record').first().waitFor();
 const restoredRecord=restorePage.locator('#flights .record').first();await restoredRecord.locator('details summary').click();
 await restoredRecord.locator('.attachment[data-state=ready]').first().waitFor();
 assert.equal(await restoredRecord.locator('.attachment-list .attachment').count(),2);
 const restoredHashes=await restorePage.evaluate(async()=>{
  const state=window.aerionState();const hashes={};
  for(const artifact of state.artifacts){
   const record=await new Promise((resolve,reject)=>{const request=indexedDB.open('aerion-artefacts-v1',1);request.onerror=()=>reject(request.error);request.onsuccess=()=>{const db=request.result;const get=db.transaction('blobs','readonly').objectStore('blobs').get(artifact.id);get.onsuccess=()=>{db.close();resolve(get.result)};get.onerror=()=>reject(get.error)}});
   hashes[artifact.id]={stored:record?Array.from(record.bytes):null,expected:artifact.contentSha256};
  }
  return hashes;
 });
 assert.ok(restoredHashes[imageId].stored&&restoredHashes[pdfId].stored,'the files are restored on the fresh profile');
 const restoredImageHash=createHash('sha256').update(Buffer.from(restoredHashes[imageId].stored)).digest('hex');
 const restoredPdfHash=createHash('sha256').update(Buffer.from(restoredHashes[pdfId].stored)).digest('hex');
 assert.equal(restoredImageHash,pngHash);assert.equal(restoredPdfHash,createHash('sha256').update(pdfBytes).digest('hex'));
 await restoredRecord.locator('.attachment[data-artifact-id='+imageId+'] img.attachment-thumb').waitFor();
 assert.equal(await restoredRecord.locator('.attachment[data-artifact-id='+imageId+'] img.attachment-thumb').evaluate(img=>img.complete&&img.naturalWidth>0?true:new Promise(resolve=>{img.onload=()=>resolve(img.naturalWidth>0);img.onerror=()=>resolve(false)})),true,'the restored image paints a thumbnail');
 assert.equal(restoredHashes[imageId].expected,pngHash);assert.equal(restoredHashes[pdfId].expected,createHash('sha256').update(pdfBytes).digest('hex'));
 await restoreContext.close();
 await artefactContext.close();
 {
 // Quick entry: the record button opens a sheet that fills the full form's own fields and hands the save to it, so the record it writes is the record the full form writes.
 const quickContext=await browser.newContext({viewport:{width:375,height:800}});await calmScroll(quickContext);const quick=await quickContext.newPage();quick.on('pageerror',e=>errors.push(e.message));
 await quick.goto(url);await quick.locator('#metrics .metric').first().waitFor();
 const fetchedQuick=()=>quick.evaluate(()=>performance.getEntriesByType('resource').some(entry=>new URL(entry.name).pathname==='/quick.mjs'));
 assert.equal(await fetchedQuick(),false,'a first visit does not fetch the quick sheet');
 const today=await quick.evaluate(()=>{const d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')});
 const ledgerMounted=()=>quick.waitForFunction(()=>{const s=[...document.querySelectorAll('main [data-page]')];return s.length===1&&s[0].dataset.page.includes('ledger')});
 let taps=0;
 // Tap 1 — the record button. The sheet is modal, dated today, and the flight number has the focus.
 await quick.locator('.record-button').click();taps++;
 const sheet=quick.locator('#quick');await sheet.waitFor();
 assert.equal(await fetchedQuick(),true,'the sheet is fetched when the traveller asks for it');
 assert.equal(await quick.evaluate(()=>document.querySelector('#quick').open),true);
 assert.equal(await sheet.locator('[name=date]').inputValue(),today,'the sheet is dated today');
 assert.equal(await quick.evaluate(()=>document.activeElement?.name),'number','the flight number has the focus');
 assert.equal(await quick.evaluate(()=>document.documentElement.scrollWidth),375,'the sheet does not scroll the page sideways');
 assert.equal(await sheet.evaluate(node=>node.scrollWidth<=node.clientWidth),true,'and nothing inside it does either');
 assert.equal(await sheet.locator('input').evaluateAll(nodes=>nodes.every(node=>node.labels?.length===1)),true,'every field is labelled');
 for(const [name,width,height] of await sheet.locator('input,button').evaluateAll(nodes=>nodes.map(n=>{const r=n.getBoundingClientRect();return [n.name||n.textContent,r.width,r.height]})))assert.ok(width>=24&&height>=24,name+' is at least 24×24 px');
 // Typing is not a tap; choosing an airport from the list is.
 await sheet.locator('[name=number]').fill('MU5101');
 await sheet.locator('[name=from]').fill('PVG');await sheet.locator('.entity-suggestions:not([hidden]) .entity-option[data-code=PVG]').first().click();taps++;
 await sheet.locator('[name=to]').fill('PEK');await sheet.locator('.entity-suggestions:not([hidden]) .entity-option[data-code=PEK]').first().click();taps++;
 // With the keyboard closed the save button is still on screen.
 await quick.evaluate(()=>document.activeElement?.blur());
 const saveBox=await sheet.getByRole('button',{name:'保存飞行'}).boundingBox();
 assert.ok(saveBox&&saveBox.y>=0&&saveBox.y+saveBox.height<=800,'the save button is on screen with the keyboard closed');
 await sheet.getByRole('button',{name:'保存飞行'}).click();taps++;
 assert.ok(taps<=5,'a flight is recorded in '+taps+' taps');
 await quick.locator('#status').filter({hasText:'飞行已保存'}).waitFor({state:'attached'});
 assert.equal(await quick.evaluate(()=>document.querySelector('#quick').open),false,'the sheet closes when the leg is saved');
 // Identity and the two timestamps are generated per write; everything else must be the same record.
 const legOf=page=>page.evaluate(()=>{const {id,createdAt,updatedAt,...rest}=window.aerionState().flights[0];return rest});
 const quickLeg=await legOf(quick);
 // The same four fields through the full form write the same record.
 const formContext=await browser.newContext({viewport:{width:375,height:800}});await calmScroll(formContext);const formPage=await formContext.newPage();formPage.on('pageerror',e=>errors.push(e.message));
 await formPage.goto(url+'#/add');await formPage.locator('#flight-form').waitFor();
 for(const [k,v] of Object.entries({date:today,number:'MU5101',from:'PVG',to:'PEK'}))await formPage.locator('#flight-form [name='+k+']').fill(v);
 await formPage.locator('#flight-form button[type=submit]').click();
 await formPage.locator('#status').filter({hasText:'飞行已保存'}).waitFor({state:'attached'});
 const formLeg=await legOf(formPage);
 assert.deepEqual(quickLeg,formLeg,'the sheet writes the record the full form writes');
 await formContext.close();
 // The sheet never saves over something the traveller typed in the full form: it opens, says so, and hands them the full form.
 await quick.evaluate(()=>{location.hash='#/add'});await ledgerMounted();
 await quick.locator('#flight-form [name=note]').fill('未保存的备注');
 await quick.locator('.record-button').click();await sheet.waitFor();
 assert.equal(await sheet.locator('#quick-stale').isVisible(),true,'the sheet says the full form holds unsaved content');
 assert.equal(await sheet.getByRole('button',{name:'保存飞行'}).isDisabled(),true,'and refuses to save over it');
 await sheet.locator('[name=number]').fill('MU5102');
 await sheet.locator('[name=number]').press('Enter');
 assert.equal(await quick.evaluate(()=>window.aerionState().flights.length),1,'Enter in a field saves nothing while the form is unsaved');
 assert.equal(await quick.evaluate(()=>document.querySelector('#quick').open),true);
 await sheet.getByRole('button',{name:'完整表单'}).click();
 assert.equal(await quick.evaluate(()=>document.querySelector('#quick').open),false,'the sheet closes and hands over the full form');
 assert.equal(await quick.evaluate(()=>location.hash),'#/add');
 assert.equal(await quick.locator('#flight-form [name=note]').inputValue(),'未保存的备注','with the typed note untouched');
 // A cleared form is a clean form again; a refused save keeps the sheet open with its words and leaves the full form as it was.
 await quick.locator('#flight-form [name=note]').fill('');
 await quick.locator('.record-button').click();await sheet.waitFor();
 for(const [k,v] of Object.entries({number:'MU5101',from:'PVG',to:'PEK'}))await sheet.locator('[name='+k+']').fill(v);
 await sheet.getByRole('button',{name:'保存飞行'}).click();
 await sheet.locator('#quick-status').filter({hasText:'重复飞行'}).waitFor();
 assert.equal(await quick.evaluate(()=>document.querySelector('#quick').open),true,'the sheet stays open on a refused save');
 assert.equal(await quick.locator('#flight-form [name=number]').inputValue(),'','and the full form is left as it was');
 await sheet.getByRole('button',{name:'取消'}).click();
 assert.equal(await quick.evaluate(()=>window.aerionState().flights.length),1);
 await quickContext.close();
 assert.deepEqual(errors, []);
 }
 console.log('PASS: empty start, CRUD, persistence, discovery, missions, public export, widget, mobile layout, first run, zero page errors.');
}finally{await browser?.close();server.kill();if(temp)await rm(temp,{recursive:true,force:true})}
