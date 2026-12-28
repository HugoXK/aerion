// The product's numbers must not depend on the browser's locale or time zone.
// This smoke records one long flight in a zh-CN browser in Asia/Shanghai and a
// de-DE browser in America/Los_Angeles, reads the text the product draws for
// the same route, and compares the two. It also reads the browsers' own locale,
// time zone and number formatting, so that a comparison which can no longer
// fail is not mistaken for a pass.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
const port=process.env.LOCALE_PORT||'4193';
const server=spawn(process.execPath,['scripts/serve.mjs'],{env:{...process.env,PORT:port},stdio:'inherit'});
const url='http://127.0.0.1:'+port+'/';
let browser;
try{
 for(let i=0;i<30;i++){try{if((await fetch(url)).ok)break}catch{}await delay(100)}
 browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
 const read=async(locale,timezoneId)=>{
  const context=await browser.newContext({viewport:{width:1440,height:1000},locale,timezoneId});
  const page=await context.newPage();
  const errors=[];page.on('pageerror',error=>errors.push(String(error)));
  // One leg, far enough that a thousands separator exists: SFO → PVG.
  await page.goto(url+'classic.html#/ledger');
  const form=page.locator('#flight-form');
  for(const [name,value] of Object.entries({date:'2024-12-01',from:'SFO',to:'PVG',airline:'UA',aircraft:'B77W',number:'UA857'}))await form.locator('[name='+name+']').fill(value);
  await form.getByRole('button',{name:'保存飞行'}).click();
  await page.waitForFunction(()=>document.querySelectorAll('#flights .record').length===1);
  await page.goto(url+'classic.html#/atlas');
  await page.locator('#atlas-rows tr').first().waitFor();
  const row=(await page.locator('#atlas-rows tr').first().innerText()).trim();
  const cell=(await page.locator('#atlas-rows tr').first().locator('td').nth(3).innerText()).trim();
  const routeRow=page.locator('#atlas-rows button[data-route-row]');await routeRow.focus();await page.keyboard.press('Enter');
  await page.waitForFunction(()=>document.querySelector('#atlas-detail')?.textContent.includes('PVG → SFO'));
  const detail=(/([\d.,]+) km 大圆估算/.exec(await page.locator('#atlas-detail').innerText())||[])[1];
  await page.goto(url+'classic.html');
  await page.locator('#passport .collection').first().waitFor();
  const passport=(/([\d.,]+) km/.exec(await page.locator('#passport').innerText())||[])[1];
  const km=Number(cell.replace(/\D/g,''));
  const host=await page.evaluate(n=>({locale:new Intl.NumberFormat().resolvedOptions().locale,language:navigator.language,timeZone:Intl.DateTimeFormat('en-US').resolvedOptions().timeZone,text:String(n.toLocaleString())}),km);
  await context.close();
  assert.deepEqual(errors,[],'the page raised no error in '+locale);
  return {row,cell,detail,passport,km,host};
 };
 const zh=await read('zh-CN','Asia/Shanghai');
 const de=await read('de-DE','America/Los_Angeles');
 // The comparison is sensitive: the two browsers really format the host's way differently, and they are in different time zones.
 assert.equal(zh.host.locale,'zh-CN');assert.equal(de.host.locale,'de-DE');
 assert.equal(zh.host.timeZone,'Asia/Shanghai');assert.equal(de.host.timeZone,'America/Los_Angeles');
 assert.ok(zh.km>=1000,'the route is long enough to need a thousands separator');
 assert.notEqual(zh.host.text,de.host.text,'the host formatting must differ, or this smoke proves nothing');
 // The product does not follow the host.
 for(const surface of ['row','cell','detail','passport']){
  assert.ok(zh[surface],'the '+surface+' was read in zh-CN');
  assert.equal(de[surface],zh[surface],'the '+surface+' must read the same in de-DE');
 }
 assert.match(zh.cell,/^\d{1,3}(?:,\d{3})+$/,'the product groups thousands for zh-CN');
 assert.notEqual(de.cell,de.host.text,'the German browser must not have painted the German host format');
 console.log('PASS: route table, route detail and passport card read "'+zh.cell+'" in zh-CN/Asia/Shanghai and de-DE/America/Los_Angeles; the host itself prints "'+de.host.text+'" in de-DE.');
}finally{await browser?.close();server.kill()}
