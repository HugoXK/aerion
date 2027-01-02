// Real workspace and browser, deterministic loopback substitute for the model.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { launchEngine, requestedEngines } from './browser-engine.mjs';
import { startAtelierNode } from './atelier-node.mjs';

const requests = [];
const model = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  requests.push(JSON.parse(body).messages[1].content);
  const legs = [{ from: 'PVG', to: 'HKG', flightNumber: 'CX367', date: '2025-05-01', status: 'flown' }];
  if (typeof requests.at(-1) === 'string') {
    if (requests.at(-1).includes('CX880')) {
      legs[0] = { date:'2090-06-01', from:'HKG', to:'LAX', flightNumber:'CX880' };
      legs.push({ date:'2090-06-10', arrivalDate:'2090-06-11', from:'LAX', to:'HKG', flightNumber:'CX881' });
    } else if (requests.at(-1).includes('CX368')) {
      legs[0] = { date: '2025-05-02', from: 'HKG', to: 'PVG', flightNumber: 'CX368', cabin: 'J' };
    } else Object.assign(legs[0], { seat: '22A', cabin: 'W' });
    legs.push({ flightNumber: 'invalid' });
  }
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ legs }) } }] }));
});
await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
let node, browser, engineMissing = false;
try {
  node = await startAtelierNode({ modelPort: model.address().port });
  browser = await launchEngine(requestedEngines()[0]);
  if (!browser) { engineMissing = true; throw new Error('engine not installed'); }
  const page = await browser.newPage({ locale: 'zh-CN', serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.url().includes('classic.html')) errors.push(request.url());
  });
  await page.goto(node.url + '/#/today');
  await page.locator('.boarding').getByRole('button',{name:'添加航班',exact:true}).click();
  const quickEditor = page.locator('dialog.leg-editor');
  await quickEditor.getByRole('button',{name:'关闭',exact:true}).click();
  const assistant = page.locator('.composer input');
  await assistant.fill('帮我比较 CX367 和 MU5101');
  assert.equal(await page.locator('.quick-flight').isVisible(),false);
  await assistant.fill('２０９０年５月２日 ｃｘ－０３６７');
  await page.getByRole('button',{name:/添加航班 CX0367.*2090-05-02/}).click();
  assert.equal(await quickEditor.locator('[name=date]').inputValue(),'2090-05-02');
  assert.equal(await quickEditor.locator('[name=status]').inputValue(),'scheduled');
  assert.equal(await quickEditor.locator('[name=flightNumber]').inputValue(),'CX0367');
  assert.equal(await quickEditor.locator('[name=seat]').isVisible(),false);
  await quickEditor.getByRole('button',{name:'关闭',exact:true}).click();
  assert.equal(requests.length,0);
  await assistant.fill('');
  await page.goto(node.url + '/#/capture');
  const fill = page.getByRole('button', { name: '智能填表', exact: true });
  const review = page.getByRole('button', { name: /核对并填写.*CX367/ });
  await page.locator('#view textarea').first().fill('2025-05-01 PVG HKG CX367 超级经济舱\nMU5101 PVG PEK 22A');
  await fill.click();
  await page.getByText(/无法核实，已留空.*座位/).waitFor();
  await page.getByText(/部分航段无法核实/).waitFor();
  assert.match(await review.innerText(), /超级经济舱/);
  await review.click();

  const dialog = page.locator('dialog.leg-editor');
  assert.equal(await dialog.locator('[name=status]').inputValue(), 'unknown');
  assert.equal(await dialog.locator('[name=from]').inputValue(), 'PVG');
  assert.equal(await dialog.locator('[name=seat]').inputValue(), '');
  assert.equal(await dialog.locator('[name=cabin]').inputValue(), 'W');
  await dialog.locator('[name=seat]').fill('14C');
  await dialog.locator('[type=submit]').click();
  await dialog.waitFor({ state: 'detached' });
  await page.goto(node.url + '/#/flights');
  // The reload below has to wait for the boot to finish. A navigation that
  // aborts an in-flight fetch is a page error on WebKit ("Fetch API cannot
  // load ... due to access control checks", measured on WebKit 26.0, #161),
  // and this gate asserts that no page error happened. Nothing is relaxed
  // here: the reload and every assertion after it are unchanged.
  await page.waitForLoadState('networkidle');
  await page.reload();
  await page.getByText(/CX367/).first().waitFor();
  await page.goto(node.url + '/#/today');
  const image = page.locator('input[accept="image/png,image/jpeg,image/webp"]').first();
  await image.setInputFiles({ name: 'ticket.png', mimeType: 'image/png', buffer: await page.screenshot() });
  await page.locator('.composer-chip .review-file').click();
  await review.waitFor();
  assert.equal(requests[1][0].type, 'image_url');
  await page.getByLabel('移除所选证据').click();
  await review.waitFor({ state: 'hidden' });
  await page.goto(node.url + '/#/verify');
  await page.getByLabel('从图片或 PDF 填表').setInputFiles({
    name: 'ticket.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4'),
  });
  await review.waitFor();
  assert.equal(requests[2][0].type, 'file');
  await page.goto(node.url + '/#/circle');
  await page.locator('.passport-identity input').fill('northwind');
  await page.getByRole('button', { name: '保存用户名' }).click();
  await page.getByText('用户名 northwind', { exact: true }).waitFor();
  await page.goto(node.url + '/#/billing');
  await page.getByText(/研究任务 · /).waitFor();
  await page.goto(node.url + '/#/coverage');
  await page.getByText(/历史航线 · /).first().waitFor();
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: '备份 JSON' }).click();
  const backup = await pending;
  assert.equal(backup.suggestedFilename(), 'aerion-workspace.private.json');
  const { readFile } = await import('node:fs/promises');
  const data = JSON.parse(await readFile(await backup.path(), 'utf8'));
  assert.equal(data.state.flights[0].cabin, 'W');
  assert.equal(data.state.flights[0].seat, '14C');
  assert.equal(data.state.flights[0].status, 'unknown');
  await page.goto(node.url + '/#/capture');
  await page.waitForLoadState("networkidle");
  await page.reload();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '批量导入行程' }).click();
  const inbox = page.locator('dialog.travel-inbox');
  const ticket = '2025-05-02 HKG PVG CX368 Business Class';
  await inbox.evaluate(root => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(['invalid text'], 'broken.pdf', { type: 'application/pdf' }));
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: clipboardData });
    root.dispatchEvent(paste);
  });
  await inbox.getByText('broken.pdf').waitFor();
  const files = [
    { name: 'booking.eml', mimeType: 'message/rfc822', buffer: Buffer.from('Subject: private marker\r\n\r\n' + ticket) },
    { name: 'receipt.html', mimeType: 'text/html', buffer: Buffer.from('<p>' + ticket + '</p><script>throw Error()</script>') },
  ];
  await inbox.locator('input[type=file]').setInputFiles(files);
  const run = inbox.getByRole('button', { name: '读取或识别待处理票据' });
  await run.click();
  await inbox.locator('textarea').nth(1).waitFor();
  assert.equal(requests.length, 3);
  await inbox.getByRole('button', { name: '重试此份' }).click();
  await inbox.getByRole('button', { name: '移除此份' }).first().click();
  assert.equal(await inbox.locator('textarea').first().inputValue(), ticket);
  await run.click();
  await inbox.locator('fieldset').nth(1).waitFor();
  assert.equal(requests.length, 5);
  assert.deepEqual(requests.slice(3), [ticket, ticket]);
  assert.equal(await inbox.locator('[name=cabin]').first().inputValue(), 'J');
  const choices = inbox.getByRole('checkbox');
  await choices.first().check();
  assert.ok(await choices.nth(1).isDisabled());
  await inbox.locator('[name=seat]').nth(1).fill('12A');
  const combine = inbox.getByRole('button', { name:'从其他票据补齐' });
  await combine.waitFor();
  await inbox.locator('[name=seat]').first().fill('14A');
  await inbox.getByText(/多份票据不一致/).waitFor();
  assert.equal(await combine.count(), 0);
  await inbox.locator('[name=seat]').first().fill('');
  await combine.click();
  assert.equal(await choices.first().isChecked(), false);
  assert.equal(await inbox.locator('[name=seat]').first().inputValue(), '12A');
  await choices.first().check();
  assert.ok(await inbox.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  page.once('dialog', d => d.accept());
  await inbox.getByRole('button', { name: /保存所选航段/ }).click();
  await inbox.waitFor({ state: 'detached' });
  await page.getByText(/已新增 1 段/).first().waitFor();
  await page.getByRole('button', { name: '批量导入行程' }).click();
  await inbox.getByRole('button', { name: '粘贴文字' }).click();
  await inbox.getByRole('button', { name: '手动补一段' }).last().click();
  for (const [key, value] of Object.entries({
    date: '2025-05-02', flightNumber: 'ｃｘ－０３６８', from: 'HKG', to: 'PVG', seat: '14A',
  })) await inbox.locator('[name=' + key + ']').fill(value);
  const compare = inbox.locator('select:not([name])');
  await compare.waitFor();
  assert.ok(await choices.first().isDisabled());
  await compare.selectOption('replace');
  await inbox.locator('[name=seat]').fill('15A');
  assert.equal(await compare.inputValue(), '');
  await compare.selectOption('replace');
  await choices.first().check();
  page.once('dialog', d => d.accept());
  await inbox.getByRole('button', { name: /保存所选航段/ }).click();
  await inbox.waitFor({ state: 'detached' });
  await page.getByText(/已新增 0 段，更新 1 段/).first().waitFor();
  await page.goto(node.url + '/#/flights');
  await page.waitForLoadState("networkidle");
  await page.reload();
  await page.getByText(/CX368/).first().waitFor();
  const record = page.locator('#view .row').filter({hasText:'CX368'});
  await record.getByRole('button', {name:'编辑', exact:true}).click();
  assert.equal(await dialog.locator('[name=cabin]').inputValue(), 'J');
  assert.equal(await dialog.locator('[name=seat]').inputValue(), '15A');
  assert.equal(await dialog.locator('[name=status]').inputValue(), 'unknown');
  await dialog.getByRole('button', {name:'关闭',exact:true}).click();
  await page.getByRole('searchbox', { name: '搜索飞行档案' }).fill('CX368');
  await page.getByRole('button', { name: '导出航班日历' }).click();
  const calendar = page.locator('dialog.flight-calendar');
  await calendar.getByRole('checkbox').check();
  await calendar.getByRole('spinbutton').fill('90');
  assert.ok(await calendar.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  const ready = page.waitForEvent('download');
  await calendar.getByRole('button', { name: '下载日历文件' }).click();
  const download = await ready;
  assert.equal(download.suggestedFilename(), 'aerion-flights.ics');
  const ics = await readFile(await download.path(), 'utf8');
  assert.match(ics, /CX368/);
  assert.match(ics, /DTSTART;VALUE=DATE:20250502/);
  assert.doesNotMatch(ics, /CX367|VALARM|12A|15A/);
  await page.goto(node.url + '/#/capture');
  await page.getByRole('button', { name: '批量导入行程' }).click();
  await inbox.getByRole('button', { name: '粘贴文字' }).click();
  await inbox.getByRole('button', { name: '手动补一段' }).last().click();
  for (const [key, value] of Object.entries({
    date: '2090-05-02', flightNumber: 'CX369', from: 'PVG', to: 'HKG',
  })) await inbox.locator('[name=' + key + ']').fill(value);
  await inbox.getByText(/加入计划行程/).waitFor();
  await choices.first().check();
  page.once('dialog', d => d.accept());
  await inbox.getByRole('button', { name: /保存所选航段/ }).click();
  await inbox.waitFor({ state: 'detached' });
  await page.getByText(/已新增 1 段/).first().waitFor();
  await page.goto(node.url + '/#/today');
  await page.waitForLoadState('networkidle');
  await page.reload();
  await page.locator('.boarding').filter({hasText:'CX369'}).waitFor();
  await page.goto(node.url + '/#/flights');
  await page.waitForLoadState('networkidle');
  await page.reload();
  const pendingTrips = page.locator('.journey-review');
  await pendingTrips.locator('summary').click();
  const pastTrip = pendingTrips.locator('.action-row').filter({hasText:'CX368'});
  const confirmTravel = pastTrip.getByRole('button',{name:'确认本人乘坐'});
  page.once('dialog', d => d.dismiss());
  await confirmTravel.click();
  assert.ok(await confirmTravel.isVisible());
  page.once('dialog', d => d.accept());
  await confirmTravel.click();
  await page.getByText(/已确认乘坐，飞行护照已更新/).waitFor();
  await page.waitForLoadState('networkidle');
  await page.reload();
  await pendingTrips.locator('summary').click();
  assert.equal(await pastTrip.count(),0);
  assert.equal(await pendingTrips.getByText(/CX369/).count(),0);
  await record.getByRole('button', {name:'编辑', exact:true}).click();
  assert.equal(await dialog.locator('[name=status]').inputValue(), 'flown');
  assert.equal(await dialog.locator('[name=seat]').inputValue(), '15A');
  await dialog.getByRole('button', {name:'关闭',exact:true}).click();
  page.once('dialog', d => d.accept());
  await pendingTrips.locator('.action-row').filter({hasText:'CX367'}).getByRole('button',{name:'确认本人乘坐'}).click();
  await pendingTrips.waitFor({state:'hidden'});
  await page.getByRole('button', {name:'旅行时间线'}).click();
  const timeline = page.locator('.trip-timeline');
  await timeline.getByLabel('旅行范围').selectOption('return');
  await timeline.locator('summary').filter({hasText:'PVG → HKG → PVG'}).click();
  assert.ok(await timeline.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await timeline.getByRole('button', {name:'导出本次旅行日历'}).click();
  assert.equal(await calendar.getByRole('checkbox').count(),2);
  assert.doesNotMatch(await calendar.innerText(), /CX369/);
  await calendar.getByRole('button', {name:'关闭',exact:true}).click();
  await timeline.getByRole('button',{name:'生成旅行回顾卡'}).click();
  const preview = timeline.getByAltText('旅行回顾卡预览');
  await preview.waitFor();
  assert.doesNotMatch(decodeURIComponent(await preview.getAttribute('src')), /PVG|HKG|CX368|15A/);
  const pngReady = page.waitForEvent('download');
  await timeline.getByRole('button',{name:'下载图片'}).click();
  const png = await readFile(await (await pngReady).path());
  assert.equal(png.readUInt32BE(16),1200);
  assert.equal(png.readUInt32BE(20),630);
  await timeline.getByRole('checkbox').check();
  assert.match(decodeURIComponent(await preview.getAttribute('src')), /PVG/);
  await timeline.getByLabel('旅行范围').selectOption('next');
  assert.equal(await timeline.locator('summary').count(),1);
  await timeline.locator('summary').click();
  await timeline.getByText(/CX369/).waitFor();
  await timeline.getByRole('button',{name:'关闭',exact:true}).click();
  await page.goto(node.url + '/#/capture');
  const beforeBatch = requests.length;
  await page.locator('#view textarea').first().fill('2090-06-01 HKG LAX CX880\n2090-06-10 LAX HKG CX881 到达日期：2090-06-11');
  await fill.click();
  const together = page.getByRole('button',{name:'一起核对这些航段'});
  await together.click();
  await inbox.locator("fieldset").nth(1).waitFor();
  assert.equal(await inbox.locator('fieldset').count(),2);
  assert.equal(await inbox.locator('[name=arrivalDate]').nth(1).inputValue(),'2090-06-11');
  assert.equal(await inbox.locator('input[type=file]').count(),0);
  assert.ok(!(await choices.first().isChecked()));
  page.once('dialog', d => d.accept());
  await inbox.getByRole('button',{name:'关闭',exact:true}).click();
  await together.click();
  await choices.first().check();
  page.once('dialog', d => d.accept());
  await inbox.getByRole('button',{name:/保存所选航段/}).click();
  await inbox.waitFor({state:'detached'});
  await page.getByRole('button',{name:/核对并填写.*CX881/}).waitFor();
  await page.getByRole('button',{name:/核对并填写.*CX880/}).waitFor({state:'detached'});
  assert.equal(requests.length, beforeBatch + 1);
  await page.goto(node.url + '/#/bad%2Fhash');
  await page.getByText('未找到页面').waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS editable flight, image, PDF, clipboard retry, email and HTML review, deduplication and native routes');
} catch (error) {
  // The engine-missing case must fail the gate, not skip it, and must run
  // this catch so the finally below still tears the node and model down.
  if (!engineMissing) throw error;
  console.error('capture-smoke: FAIL (no engine ran: ' + error.message + ')');
  process.exitCode = 1;
} finally {
  await browser?.close();
  await node?.close();
  model.close();
}
