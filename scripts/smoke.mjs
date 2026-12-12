import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
const server=spawn(process.execPath,['scripts/serve.mjs'],{env:{...process.env,PORT:'4197'},stdio:'inherit'});
const url='http://127.0.0.1:4197/';
let browser,temp;
try{
 for(let i=0;i<30;i++){try{if((await fetch(url)).ok)break}catch{}await delay(100)}
 browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
 temp=await mkdtemp(join(tmpdir(),'aerion-browser-'));const context=await browser.newContext({viewport:{width:1440,height:1000},acceptDownloads:true});const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(url);await page.locator('#metrics .metric').first().waitFor();await page.locator('#workspace-context[data-state=static]').waitFor();assert.equal(await page.locator('#context-mode').innerText(),'静态档案');assert.match(await page.locator('#context-observation').innerText(),/无服务端观测数据/);assert.equal(await page.locator('#context-refresh').isDisabled(),false);await page.goto(url+'#/ledger');assert.equal(await page.locator('#flights .record').count(),0);await page.locator('#flights .journey-empty').getByRole('button',{name:'记录第一段飞行'}).waitFor();assert.match(await page.locator('#ledger-summary').innerText(),/尚无飞行记录/);
 await page.click('#demo');await page.waitForSelector('#flights .record');assert.equal(await page.locator('#flights .record').count(),4);assert.match(await page.locator('#ledger-summary').innerText(),/共 4 段记录 · 已飞 4 · 计划 0 · 已飞估算 [\d,]+ km/);assert.equal(await page.locator('.journey-year').count(),2);assert.match(await page.locator('.journey-year-title').first().innerText(),/2025/);assert.match(await page.locator('#pagination').innerText(),/第 1–4 条，共 4 条/);const firstJourney=page.locator('.journey-record').first();await firstJourney.locator('details summary').click();assert.match(await firstJourney.innerText(),/航班/);assert.match(await firstJourney.innerText(),/来源/);assert.equal(await page.locator('#profile').isDisabled(),true);if(process.env.PREVIEW)await page.screenshot({path:process.env.PREVIEW,fullPage:true});
 await page.click('#demo');assert.equal(await page.locator('#flights .record').count(),0);
 const form=page.locator('#flight-form');for(const [k,v] of Object.entries({date:'2025-01-01',from:'PVG',to:'SFO',airline:'MU',aircraft:'B789',number:'MU1',cabin:'J',seat:'Z9Q',registration:'PRIVATE-TEST',note:'PRIVATE-TEST'}))await (k==='cabin'?form.locator('[name='+k+']').selectOption(v):form.locator('[name='+k+']').fill(v));
 await form.getByRole('button',{name:'保存飞行'}).click();await page.waitForSelector('#flights .record');assert.equal(await page.locator('#flights .record').count(),1);assert.equal(await page.locator('#flights .status-flown').innerText(),'已飞');
 await page.reload();await page.waitForSelector('#flights .record');assert.equal(await page.locator('#flights .record').count(),1);
 await page.goto(url+'#/atlas');await page.locator('#atlas-rows tr').first().waitFor();assert.equal(await page.locator('#atlas-rows tr').count(),1);assert.equal(await page.locator('#map .route-hit').count(),1);
 const routeRow=page.locator('#atlas-rows button[data-route-row]');await routeRow.focus();await page.keyboard.press('Enter');await page.waitForFunction(()=>document.querySelector('#atlas-detail')?.textContent.includes('PVG → SFO'));assert.equal(await page.locator('#atlas-rows tr').first().getAttribute('aria-selected'),'true');
 const viewWidth=async()=>Number((await page.locator('#map').getAttribute('viewBox')).split(' ')[2]);const worldWidth=await viewWidth();await page.locator('#map').focus();await page.keyboard.press('+');await page.waitForFunction(w=>Number(document.querySelector('#map').getAttribute('viewBox').split(' ')[2])<w,worldWidth);const zoomWidth=await viewWidth();assert.ok(zoomWidth<worldWidth);
 await page.reload();await page.waitForFunction(w=>Math.abs(Number(document.querySelector('#map').getAttribute('viewBox').split(' ')[2])-w)<0.5,zoomWidth);
 await page.locator('#atlas-layers input[value=flown]').uncheck();await page.waitForFunction(()=>document.querySelectorAll('#map .route-hit').length===0);assert.match(await page.locator('#atlas-rows').innerText(),/没有航线/);await page.locator('#atlas-layers input[value=flown]').check();await page.waitForFunction(()=>document.querySelectorAll('#map .route-hit').length===1);
 await page.goto(url+'#/ledger');await page.waitForSelector('#flights .record');
 await page.getByRole('button',{name:'编辑',exact:true}).click();await form.locator('[name=aircraft]').fill('A359');await form.locator('[name=aircraftPlanned]').fill('B789');
 await page.locator('#equipment-note').getByText(/设备更换/).waitFor();assert.match(await page.locator('#equipment-note').innerText(),/计划 B789，实际 A359/);
 await form.getByRole('button',{name:'保存飞行'}).click();await page.waitForFunction(()=>document.querySelector('#flights .record')?.textContent.includes('A359'));assert.match(await page.locator('#flights .record').innerText(),/计划 B789 → 实际 A359/);
 await page.goto(url+'#/collections');await page.locator('#catalogue-search').fill('A359');await page.waitForFunction(()=>document.querySelector('#catalogue-results .entity-card')?.textContent.includes('飞行经历'));
 const flown=await page.locator('#catalogue-results .entity-card').first().innerText();assert.match(flown,/1 次飞行经历/);assert.match(flown,/已体验/);assert.doesNotMatch(flown,/尚未体验/);
 await page.goto(url+'#/ledger');await page.waitForSelector('#flights .record');
 for(const [k,v] of Object.entries({date:'2030-01-01',from:'PVG',to:'HND',airline:'NH',aircraft:'B789',number:'NH1',status:'scheduled'}))await (k==='status'?form.locator('[name='+k+']').selectOption(v):form.locator('[name='+k+']').fill(v));
 await form.getByRole('button',{name:'保存飞行'}).click();await page.waitForFunction(()=>document.querySelectorAll('#flights .record').length===2);assert.equal(await page.locator('#flights .status-scheduled').innerText(),'计划');
 page.once('dialog',d=>d.accept());await page.locator('#flights .record:has(.status-scheduled)').getByRole('button',{name:'删除'}).click();await page.waitForFunction(()=>document.querySelectorAll('#flights .record').length===1);
 await page.goto(url+'#/collections');await page.locator('#collection-summary').getByText(/分类版本/).waitFor();const summary=await page.locator('#collection-summary').innerText();assert.match(summary,/机型 1 \/ \d+/);assert.match(summary,/\d{4}\.\d+\.\d+/);assert.match(await page.locator('#aircraft').innerText(),/不计入完成度/);
 await page.goto(url);await page.locator('#rarity-note').getByText(/少于阈值/).waitFor();assert.match(await page.locator('#passport-version').innerText(),/分类版本/);
 await page.goto(url+'#/research');const ex=page.locator('#explore-form');await ex.locator('[name=anchor]').fill('PVG');await ex.getByRole('button').click();await page.waitForSelector('#gap-list article');await page.locator('#gap-list article button').first().click();await page.waitForSelector('.mission');assert.equal(await page.locator('.mission').count(),1);const evidence=page.locator('.mission').first().locator('details').nth(1);await evidence.locator('summary').click();await evidence.locator('[name=claim]').fill('Research source');await evidence.locator('[name=url]').fill('https://example.org/public');await evidence.getByRole('button',{name:'追加证据'}).click();await page.waitForFunction(()=>document.querySelector('.mission')?.textContent.includes('研究证据 (1)'));assert.match(await page.locator('.mission').first().innerText(),/研究证据 \(1\)/);
 const mf=page.locator('#mission-form');await mf.locator('[name=title]').fill('Collect two airports');await mf.locator('[name=target]').fill('2');await mf.getByRole('button',{name:'创建任务'}).click();await page.waitForFunction(()=>document.querySelectorAll('.mission').length===2);assert.match(await page.locator('.mission').last().innerText(),/已达成/);
 await page.goto(url+'#/profile');const pending=page.waitForEvent('download');await page.click('#profile');const dl=await pending;assert.equal(dl.suggestedFilename(),'profile.json');const profile=join(temp,'profile.json');await dl.saveAs(profile);const exported=await readFile(profile,'utf8');assert.ok(!exported.includes('PRIVATE-TEST')&&!exported.includes('Z9Q')&&!exported.includes('PVG'));const snapshot=JSON.parse(exported);assert.equal(snapshot.snapshotVersion,3);assert.equal(snapshot.aggregates.flights,1);assert.equal(snapshot.coverage.airlines.seen,1);assert.ok(snapshot.coverage.aircraft.total>=snapshot.coverage.aircraft.seen);assert.equal(snapshot.revokedAt,null);assert.equal(snapshot.signature.length,64);assert.ok((await page.locator('#profile-preview').innerText()).includes('1 次')||(await page.locator('#profile-preview').innerText()).includes('飞行'));
 const widget=await page.context().newPage();await widget.route('**/profile.json',route=>route.fulfill({contentType:'application/json',body:exported}));await widget.goto(url+'widget.html');await widget.getByText('签名校验通过 · 公开聚合统计').waitFor();assert.equal(await widget.locator('.metric').count(),5);assert.equal(await widget.locator('.coverage-row').count(),3);assert.match(await widget.locator('#notes').innerText(),/不含日期/);assert.match(await widget.locator('#footer').innerText(),/分类版本/);
 const revokeWait=page.waitForEvent('download');await page.click('#revoke-profile');const revokedDownload=await revokeWait;const revokedPath=join(temp,'revoked.json');await revokedDownload.saveAs(revokedPath);const revoked=await readFile(revokedPath,'utf8');assert.ok(JSON.parse(revoked).revokedAt);assert.notEqual(JSON.parse(revoked).signature,snapshot.signature);
 const widgetRevoked=await page.context().newPage();await widgetRevoked.route('**/profile.json',route=>route.fulfill({contentType:'application/json',body:revoked}));await widgetRevoked.goto(url+'widget.html');await widgetRevoked.getByText(/撤销/).waitFor();assert.equal(await widgetRevoked.locator('#message').getAttribute('data-error'),'revoked_snapshot');await widgetRevoked.close();
 await page.goto(url+'#/ledger');const backupWait=page.waitForEvent('download');await page.click('#backup');const backup=await backupWait;const privatePath=join(temp,'aerion.private.json');await backup.saveAs(privatePath);
 const importCsv={name:'import.csv',mimeType:'text/csv',buffer:Buffer.from('Day,Departure,Arrival,AirlineCode,FlightNo,Equipment\n2025-01-05,PVG,HKG,CX,A359,CX1')};
 await page.locator('#import').setInputFiles(importCsv);await page.locator('#import-summary').getByText(/共 1 行/).waitFor();await page.locator('#import-panel details').evaluate(el=>el.open=true);
 await page.locator('#import-mapping select[name=marketingCarrier]').selectOption('AirlineCode');await page.locator('#import-preview').click();await page.locator('#import-summary').getByText(/新增 1/).waitFor();
 await page.locator('#import-apply').click();await page.waitForFunction(()=>document.querySelectorAll('#flights .record').length===2);
 const reportWait=page.waitForEvent('download');await page.click('#import-report');const report=await reportWait;const reportPath=join(temp,'report.json');await report.saveAs(reportPath);const importedReport=JSON.parse(await readFile(reportPath,'utf8'));assert.equal(importedReport.counts.added,1);assert.equal(importedReport.sha256.length,64);
 page.once('dialog',d=>d.accept());await page.click('#rollback-import');await page.waitForFunction(()=>document.querySelectorAll('#flights .record').length===1);
 await page.locator('#import').setInputFiles(importCsv);await page.locator('#import-panel details').evaluate(el=>el.open=true);await page.locator('#import-mapping select[name=marketingCarrier]').selectOption('AirlineCode');await page.locator('#import-preview').click();await page.locator('#import-summary').getByText(/新增 1/).waitFor();await page.locator('#import-apply').click();await page.waitForFunction(()=>document.querySelectorAll('#flights .record').length===2);
 page.once('dialog',d=>d.accept());await page.locator('#flights .record').first().getByRole('button',{name:'删除'}).click();await page.waitForFunction(()=>document.querySelectorAll('#flights .record').length===1);assert.equal(await page.locator('#flights .record').count(),1);
 page.once('dialog',d=>d.accept());await page.locator('#import').setInputFiles(privatePath);await page.getByText('备份已恢复').waitFor();assert.equal(await page.locator('#flights .record').count(),1);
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
 console.log('PASS: isolated demo, CRUD, persistence, discovery, missions, public export, widget, mobile layout, zero page errors.');
}finally{await browser?.close();server.kill();if(temp)await rm(temp,{recursive:true,force:true})}
