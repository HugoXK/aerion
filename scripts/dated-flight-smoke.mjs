import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchEngine, requestedEngines } from './browser-engine.mjs';
import { startAtelierNode } from './atelier-node.mjs';

const dir = await mkdtemp(join(tmpdir(), 'aerion-dated-'));
let server, browser;
try {
  const supplied = process.argv[2];
  const flightIndex = supplied || join(dir, 'daily.db');
  if (!supplied) {
    const csv = join(dir, 'flights.csv');
    await writeFile(csv, 'date,flightNumber,from,to,operation,departureTime,arrivalTime,registration,aircraftPlanned,aircraftActual,departureZone,arrivalZone\n' +
      '2025-05-01,AA30,JFK,LAX,operated,06:00,09:20,N117AN,A321,A21N\n' +
      '2025-05-01,AA30,JFK,LAX,scheduled,09:00,12:20,,B789,\n' +
      '2025-05-01,AA30,JFK,LAX,cancelled,11:00,14:20,,B789,\n' +
      '2025-05-01,AA1,JFK,LAX,scheduled,07:00,10:20,,A321,,America/New_York,America/Los_Angeles\n' +
      '2025-05-01,AA1,JFK,LAX,operated,07:00,10:20,N117AN,,A21N\n' +
      '2025-05-02,AA10,JFK,LAX,operated,07:00,10:20,N117AN,A321,A21N\n' +
      '2025-05-02,AA10,LAX,SFO,operated,11:00,12:20,N117AN,A321,A21N\n');
    execFileSync('python3', ['server/flight_facts.py', flightIndex, csv, '--source', 'Operator']);
  }
  server = await startAtelierNode({ flightIndex });
  browser = await launchEngine(requestedEngines()[0]);
  assert.ok(browser, "Install the requested Playwright engine before running this gate");
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', serviceWorkers: 'block' });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let resumeSearch;
  const gate = new Promise(resolve => { resumeSearch = resolve; });
  await page.route('**/editor-search.mjs*', async route => {
    await gate;
    await route.continue();
  }, { times: 1 });
  await page.goto(server.url + '/#/flights');
  await page.getByRole('button', { name: '添加航班', exact: true }).first().click();
  const dialog = page.locator('dialog.leg-editor');
  const field = key => dialog.locator('[name=' + key + ']');
  // Simulate typing while the lazy suggestion module is still in flight.
  await field('from').focus();
  await page.keyboard.type('JF');
  resumeSearch();
  await dialog.locator('[name=from][role=combobox]').waitFor();
  await page.keyboard.type('K');
  assert.equal(await field('from').inputValue(), 'JFK');
  await field('from').fill('');
  assert.equal(await field('seat').isVisible(), false);
  const today = await field('date').inputValue();
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
  await dialog.getByRole('button', {name:'明天', exact:true}).click();
  assert.ok(await field('date').inputValue() > today);
  assert.equal(await field('status').inputValue(), 'scheduled');
  await dialog.getByRole('button', {name:'今天', exact:true}).click();
  assert.equal(await field('date').inputValue(), today);
  assert.equal(await field('status').inputValue(), 'unknown');
  if (!supplied) {
    await field('date').fill('2025-05-01');
    await field('flightNumber').fill('ａａｌ－０００１');
    assert.equal(await field('flightNumber').inputValue(), 'AAL0001');
    const alternate = dialog.getByRole('button', { name: /改查航班 AA1.*JFK.*LAX/ });
    await alternate.waitFor();
    assert.equal(await field('flightNumber').inputValue(), 'AAL0001');
    assert.equal(await field('from').inputValue(), '');
    assert.equal(await field('registration').inputValue(), '');
    await alternate.click();
    await dialog.getByText(/已补齐空白项/).waitFor();
    assert.equal(await field('flightNumber').inputValue(), 'AA1');
    assert.equal(await field('registration').inputValue(), 'N117AN');
    assert.equal(await field('status').inputValue(), 'unknown');
    await field('date').fill('2025-04-30');
    await field('flightNumber').fill('AA1');
    await dialog.getByText('暂未收录这一天的航班。').waitFor();
    assert.equal(await field('date').inputValue(), '2025-04-30');
    assert.equal(await field('from').inputValue(), '');
    assert.equal(await field('registration').inputValue(), '');
    await dialog.getByRole('button', { name: /改查 2025-05-01.*JFK.*LAX/ }).click();
    await dialog.getByText(/已补齐空白项/).waitFor();
    assert.equal(await field('date').inputValue(), '2025-05-01');
    assert.equal(await field('status').inputValue(), 'unknown');
    await field('flightNumber').fill('AA30');
    const choices = dialog.getByRole('button', { name: /补充空白项/ });
    await choices.first().waitFor();
    assert.equal(await choices.count(), 2);
    await dialog.getByRole('button', { name: /补充空白项.*06:00/ }).click();
    assert.equal(await field('registration').inputValue(), 'N117AN');
    await dialog.locator('.flight-extras summary').click();
    await field('seat').fill('4C');
    await field('arrivalTime').fill('13:50');
    await dialog.getByRole('button', { name: /补充空白项.*09:00/ }).click();
    assert.equal(await field('registration').inputValue(), '');
    assert.equal(await field('aircraftActual').inputValue(), '');
    assert.equal(await field('aircraftPlanned').inputValue(), 'B789');
    assert.equal(await field('departureTime').inputValue(), '09:00');
    assert.equal(await field('arrivalTime').inputValue(), '13:50');
    assert.equal(await field('seat').inputValue(), '4C');
    await field('arrivalTime').fill('');
    await dialog.getByRole('button', {name:'昨天', exact:true}).click();
    assert.equal(await field('aircraftPlanned').inputValue(), '');
    assert.equal(await field('seat').inputValue(), '4C');
  }
  if (supplied) await dialog.locator('.flight-extras summary').click();
  await field('date').fill('2025-05-01');
  await field('flightNumber').fill('AA1');
  await dialog.getByText(/已补齐空白项/).waitFor();
  for (const [key, value] of Object.entries({ from: 'JFK', to: 'LAX', registration: 'N117AN',
    departureTime: '07:00', arrivalTime: '10:20', status: 'unknown',
    departureZone: supplied ? '' : 'America/New_York', arrivalZone: supplied ? '' : 'America/Los_Angeles',
    aircraftPlanned: supplied ? '' : 'A321', aircraftActual: supplied ? '' : 'A21N' })) {
    assert.equal(await field(key).inputValue(), value, key);
  }
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await field('seat').fill('4C');
  await field('flightNumber').fill('AA');
  assert.equal(await field('to').inputValue(), '');
  assert.equal(await field('seat').inputValue(), '4C');
  await field('flightNumber').fill('AA1');
  await dialog.getByText(/已补齐空白项/).waitFor();
  await field('registration').fill('N99999');
  await dialog.locator('.flight-extras summary').click();
  assert.equal(await field('registration').isVisible(), false);
  await dialog.getByRole('button', { name: '保存航班', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.getByText('航段已保存。', { exact: true }).waitFor();
  await page.reload();
  await page.getByRole('button', { name: '编辑', exact: true }).first().click();
  await dialog.getByText(/已保存的字段有冲突.*注册号/).waitFor();
  assert.equal(await field('registration').inputValue(), 'N99999');
  assert.equal(await field('status').inputValue(), 'unknown');
  page.once('dialog', prompt => prompt.accept());
  await dialog.getByRole('button', { name: /采用 注册号/ }).click();
  assert.equal(await field('registration').inputValue(), 'N117AN');
  await dialog.getByRole('button', { name: '保存航班', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.getByText('航段已保存。', { exact: true }).waitFor();
  await page.getByRole('button', { name: '编辑', exact: true }).first().click();
  await dialog.getByText(/已保存的航线与当日记录一致/).waitFor();
  assert.equal(await field('status').inputValue(), 'unknown');
  await field('registration').fill('');
  await dialog.getByRole('button', { name: '保存航班', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.getByText('航段已保存。', { exact: true }).waitFor();
  await page.getByRole('link', { name: /核验航段.*1 段可补充/ }).click();
  if (!supplied) {
    await page.getByText('计划机型 A321 → 实际机型 A21N', { exact: true }).waitFor();
    await page.getByRole('checkbox', { name: /补充.*N117AN/ }).check();
    await copyFile(flightIndex, flightIndex + '.new');
    await rename(flightIndex + '.new', flightIndex);
    page.once('dialog', prompt => prompt.accept());
    await page.getByRole('button', { name: /保存所选补充/ }).click();
    await page.getByText(/数据已更新，请重新检查后再保存/).waitFor();
    await page.getByRole('button', { name: '检查整份档案' }).click();
  }
  await page.getByRole('checkbox', { name: /补充.*N117AN/ }).check();
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出私人检查清单' }).click();
  const report = await pending;
  assert.equal(report.suggestedFilename(), 'aerion-review.private.json');
  page.once('dialog', prompt => prompt.accept());
  await page.getByRole('button', { name: /保存所选补充/ }).click();
  await page.getByText('已补充 1 段。', { exact: true }).waitFor();
  await page.goto(server.url + '/#/flights');
  await page.reload();
  await page.getByRole('button', { name: '编辑', exact: true }).first().click();
  assert.equal(await field('registration').inputValue(), 'N117AN');
  assert.equal(await field('seat').inputValue(), '4C');
  assert.equal(await field('status').inputValue(), 'unknown');
  if (!supplied) {
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await page.getByRole('button', { name: '添加航班', exact: true }).first().click();
    await field('date').fill('2025-05-02');
    await field('from').fill('JFK');
    assert.equal(await field('departureZone').inputValue(), '');
    await dialog.getByRole('button', {name: /沿用个人记录的时区.*JFK/}).click();
    assert.equal(await field('departureZone').inputValue(), 'America/New_York');
    await field('from').fill('SFO');
    assert.equal(await field('departureZone').inputValue(), '');
    await field('flightNumber').fill('AA999');
    await field('from').fill('JFK');
    await field('to').fill('LAX');
    await dialog.getByText(/未查到匹配航班/).waitFor();
    assert.equal(await field('flightNumber').inputValue(), 'AA999');
    await dialog.getByRole('button', { name: '按机场和日期查找航班' }).click();
    await dialog.getByRole('button', { name: /AA10.*07:00/ }).click();
    assert.equal(await field('flightNumber').inputValue(), 'AA10');
    await dialog.getByRole('checkbox', { name: /选入行程 JFK/ }).check();
    await dialog.getByRole('checkbox', { name: /选入行程 LAX/ }).check();
    page.once('dialog', prompt => prompt.accept());
    await dialog.getByRole('button', { name: '保存多段行程' }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.getByText('已新增 2 段。', { exact: true }).waitFor();
    await page.reload();
    await page.locator('#view .row').filter({hasText:'AA10'}).nth(1).waitFor();
    const revision = join(dir, 'updated.csv');
    await writeFile(revision, 'date,flightNumber,from,to,operation,departureTime,aircraftPlanned\n' +
      '2025-05-01,AA1,JFK,LAX,cancelled,07:00,A321\n' +
      '2025-05-01,AA22,JFK,LAX,scheduled,10:00,B789\n');
    execFileSync('python3', ['server/flight_facts.py', flightIndex + '.new', revision, '--source', 'Operator']);
    await rename(flightIndex + '.new', flightIndex);
    await page.reload();
    await page.getByRole('link', { name: /1 段取消或备降/ }).click();
    const findOther = page.getByRole('button', { name: '查找当天其他航班' });
    await findOther.click();
    const replacement = page.getByRole('button', { name: /新建记录.*AA22.*B789/ });
    await replacement.waitFor();
    await copyFile(flightIndex, flightIndex + '.new');
    await rename(flightIndex + '.new', flightIndex);
    await replacement.click();
    await page.getByText('数据有变，请重新检查航班。').waitFor();
    assert.equal(await dialog.count(), 0);
    await page.getByRole('button', { name: '检查整份档案' }).click();
    await findOther.click();
    await replacement.click();
    assert.equal(await field('flightNumber').inputValue(), 'AA22');
    assert.equal(await field('seat').inputValue(), '');
    assert.equal(await field('registration').inputValue(), '');
    assert.equal(await field('status').inputValue(), 'unknown');
    await dialog.getByRole('button', { name: '保存航班', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.goto(server.url + '/#/flights');
    await page.reload();
    for (const code of ['AA1', 'AA22'])
      await page.locator('#view .row').filter({hasText:new RegExp(code + '(?![0-9])')}).first().waitFor();
    // A change arrives while the traveller is outside Flights. Exercise a
    // real node and replacement index, including withdrawal of the alert.
    const day = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const publish = async (operation, clock = '12:00') => {
      await writeFile(revision, 'date,flightNumber,from,to,operation,departureTime,aircraftPlanned,arrivalTime,arrivalDate\n' +
        day + ',AA31,BOS,JFK,scheduled,09:30,,11:00,' + day + '\n' +
        day + ',AA32,JFK,LAX,' + operation + ',' + clock + ',B789,,\n');
      execFileSync('python3', ['server/flight_facts.py', flightIndex + '.new', revision, '--source', 'Operator']);
      await rename(flightIndex + '.new', flightIndex);
    };
    await publish('scheduled');
    await page.getByRole('button', { name: '添加航班', exact:true }).first().click();
    await field('date').fill(day);
    await field('flightNumber').fill('AA31');
    await field('from').fill('BOS');
    await field('to').fill('JFK');
    await dialog.locator('.flight-extras summary').click();
    await field('departureTime').fill('09:30');
    await field('arrivalTime').fill('11:00');
    await field('arrivalDate').fill(day);
    for (const name of ['departureZone','arrivalZone']) await field(name).fill('America/New_York');
    await field('status').selectOption('scheduled');
    await dialog.getByRole('button', { name:'保存航班', exact:true }).click();
    await dialog.waitFor({ state:'detached' });
    await page.getByText('航段已保存。', { exact:true }).waitFor();
    await page.getByRole('button', { name: '添加航班', exact: true }).first().click();
    await field('date').fill(day);
    await field('flightNumber').fill('AA32');
    await dialog.getByText(/已补齐空白项/).waitFor();
    await field('status').selectOption('scheduled');
    await dialog.locator('.flight-extras summary').click();
    await field('departureZone').fill('America/New_York');
    await dialog.getByRole('button', { name: '保存航班', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.getByText('航段已保存。', { exact: true }).waitFor();
    await page.goto(server.url + '/#/settings');
    const alerts = page.locator('#flight-alerts');
    await alerts.waitFor({ state: 'attached' });
    await publish('cancelled');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await alerts.getByText(/AA32.*航班已取消/).waitFor();
    assert.equal(await alerts.getByRole('link').getAttribute('href'), '#/verify');
    await alerts.getByRole('button', { name:'核对航班' }).click();
    assert.equal(await field('flightNumber').inputValue(), 'AA32');
    assert.equal(await field('status').inputValue(), 'scheduled');
    await dialog.getByRole('button', { name:'关闭', exact:true }).click();
    await publish('scheduled');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await alerts.waitFor({ state:'hidden' });
    await publish('scheduled', '13:30');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await alerts.getByRole('link', { name:'对照变更' }).click();
    const applySchedule = page.getByRole('button', { name:'采用新计划' });
    await page.getByText('计划出发 · 12:00 → 13:30', { exact:true }).waitFor();
    await page.getByText(/JFK.*AA31.*AA32.*60 分钟 → 150 分钟/).waitFor();
    let confirmation;
    page.once('dialog', prompt => { confirmation = prompt.message(); return prompt.dismiss(); });
    await applySchedule.click();
    assert.match(confirmation, /60 分钟 → 150 分钟/);
    await applySchedule.waitFor();
    page.once('dialog', prompt => prompt.accept());
    await applySchedule.click();
    await page.getByText('已更新航班计划。', { exact:true }).waitFor();
    await page.reload();
    await page.getByText(/已检查 .* 段/).waitFor();
    assert.equal(await applySchedule.count(), 0);
    await page.locator('article').filter({hasText:'AA32'}).getByRole('button',{name:'核对并修改'}).click();
    assert.equal(await field('departureTime').inputValue(), '13:30');
    assert.equal(await field('status').inputValue(), 'scheduled');
  }
  assert.deepEqual(errors, []);
  console.log('PASS dated lookup, blank-only fill, identity change, traveller intent, saved conflict review');
} finally {
  await browser?.close();
  await server?.close();
  await rm(dir, { recursive: true, force: true });
}
