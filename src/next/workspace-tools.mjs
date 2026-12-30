import { isConfirmed } from '../core.mjs';
// Native workspace controls. Each mount captures its own bound request and
// drops late responses when the traveller navigates or changes workspace.
export function mountTools(root, { kind, request, owner, edit, say, download, flights }) {
  function node(tag, text, cls) {
    const item = document.createElement(tag);
    if (text) item.textContent = text;
    if (cls) item.className = cls;
    return item;
  }
  const info = node('p', '', 'muted');
  info.setAttribute('role', 'status');
  const content = node('div');
  const secret = node('div');
  root.append(info, secret, content);
  let pending = false;
  const code = encodeURIComponent;
  const save = (name, data) => {
    if (root.isConnected) download('aerion-' + name + '.json', JSON.stringify(data, null, 2));
  };
  function action(label, run) {
    const button = node('button', label);
    button.type = 'button';
    button.onclick = async () => {
      if (pending || !button.isConnected) return;
      pending = button.disabled = true;
      info.textContent = say('正在处理…', 'Working…');
      try {
        const result = await run();
        if (root.isConnected) info.textContent = result || '';
      } catch {
        info.textContent = say('未能确认操作结果，请刷新后核对。', 'Could not confirm the result. Reload to check.');
      } finally { pending = button.disabled = false; }
    };
    return button;
  }
  function row(title, ...children) {
    const block = node('article', '', 'workspace-item');
    block.append(node('strong', title), ...children);
    content.append(block);
    return block;
  }
  const changes = (label, path, body, confirmText) => action(label, async () => {
    if (confirmText && !confirm(confirmText)) return;
    await request(path, body);
    await refresh();
    return say('已更新。', 'Updated.');
  });
  function account([identity, list]) {
    if (identity.github?.configured) {
      const linked = identity.identities.find(item => item.provider === 'github');
      if (linked) {
        row('GitHub · @' + linked.login, action(say('解除关联', 'Unlink GitHub'), async () => {
          if (!confirm(say('确认解除此 GitHub 账户关联？', 'Unlink this GitHub account?'))) return;
          await request('session/identity/github/unlink', {});
          if (root.isConnected) location.reload();
        }));
      } else {
        const link = node('a', say('关联 GitHub 账户', 'Link GitHub account'));
        link.href = '/api/auth/github/start?intent=link';
        content.append(link);
      }
    }
    if (!owner) return;
    const name = node('input');
    name.placeholder = say('新工作区名称', 'New workspace name');
    name.setAttribute('aria-label', name.placeholder);
    const file = node('input');
    file.type = 'file';
    file.accept = 'application/json,.json';
    file.setAttribute('aria-label', say('选择备份', 'Choose backup'));
    // proposed default, pending Owner sign-off: an export that names attachments is restored only with
    // its companion package, which this import does not send (POST /api/import/artefacts carries it).
    const create = async importing => {
      const title = name.value.trim();
      if (!title) return say('请填写新工作区名称。', 'Enter a workspace name.');
      const payload = { name: title };
      if (importing) {
        const source = file.files[0];
        if (!source || source.size > 25 * 1024 * 1024) return say('请选择 25 MB 以内的工作区备份。', 'Select a backup of up to 25 MB.');
        payload.archive = JSON.parse(await source.text());
        if (!root.isConnected) return;
      }
      try {
        await request(importing ? 'workspaces/import' : 'workspaces', payload);
      } catch (error) {
        // The node's refusal is a known outcome, so it is not reported as an unconfirmed one.
        if (!importing || error.code !== 'artefacts_required') throw error;
        return say('该导出带附件，目前只能通过 API 恢复。', 'This export carries attachments. It can currently be restored only through the API.');
      }
      if (root.isConnected) location.reload();
    };
    row(say('新建工作区', 'New workspace'), name,
      action(say('创建空白工作区', 'Create empty workspace'), () => create(false)), file,
      action(say('从备份创建', 'Create from backup'), () => create(true)));
    for (const space of list.workspaces) {
      if (space.id === list.current.id || space.role !== 'owner') continue;
      const check = node('input');
      check.placeholder = say('输入完整名称以确认', 'Enter the full name to confirm');
      check.setAttribute('aria-label', check.placeholder);
      const details = node('details');
      details.append(node('summary', say('导出并删除工作区 · ', 'Export and delete workspace · ') + space.name),
        node('p', say('系统会在服务器上备份此工作区，然后撤销会话并删除数据。', 'The server backs up this workspace, revokes sessions and deletes its data.')),
        check, action(say('导出并删除', 'Export and delete'), async () => {
          if (check.value !== space.name) return say('工作区名称不匹配。', 'Workspace name does not match.');
          if (!confirm(say('确认永久删除工作区 ', 'Permanently delete workspace ') + space.name + '?')) return;
          await request('workspaces/' + code(space.id) + '/delete', { confirm: check.value });
          if (root.isConnected) location.reload();
        }));
      content.append(details);
    }
  }
  function sync(data) {
    let cursor = 0;
    const next = action(say('导出同步包', 'Export sync bundle'), async () => {
      const bundle = await request('sync/changes?since=' + cursor);
      if (!root.isConnected) return;
      save('sync-' + cursor + '-' + bundle.cursor, bundle);
      cursor = bundle.more ? bundle.cursor : 0;
      next.textContent = cursor ? say('导出下一包', 'Export next part') : say('导出同步包', 'Export sync bundle');
      return cursor ? say('还有更多更改，请继续导出并按顺序导入。', 'Export the remaining parts and import them in order.')
        : say('已导出。同步包包含私人信息，请妥善保管。', 'Exported. Keep this private file safe.');
    });
    content.append(next);
    if (edit) {
      const upload = node('input');
      upload.type = 'file';
      upload.accept = '.json,application/json';
      upload.setAttribute('aria-label', say('选择同步包', 'Select sync bundle'));
      content.append(upload, action(say('导入同步包', 'Import sync bundle'), async () => {
        const file = upload.files[0];
        if (!file || file.size > 5 * 1024 * 1024) return say('请选择 5 MB 以内的同步包。', 'Choose a sync file up to 5 MB.');
        const bundle = JSON.parse(await file.text());
        if (bundle?.format !== 'aerion-sync-v1' || !Array.isArray(bundle.ops)) return say('文件格式不符。', 'Invalid bundle.');
        if (!root.isConnected || !confirm(say('合并以下数量的更改并刷新档案？', 'Merge changes and reload the archive? ') + bundle.ops.length)) return;
        const result = await request('sync/merge', { bundle });
        if (result.stateChanged && root.isConnected) location.reload();
        else await refresh();
        return say('已完成同步。', 'Sync complete.');
      }));
    }
    const unresolved = data.conflicts.filter(item => !item.resolved);
    content.append(node('h3', say('同步冲突', 'Sync conflicts')));
    if (!unresolved.length) content.append(node('p', say('暂无待处理的冲突。', 'No outstanding conflicts.')));
    for (const item of unresolved) {
      const value = v => v == null ? say('未填写', 'Empty') : typeof v === 'object' ? JSON.stringify(v) : String(v);
      const block = row(item.field, node('p', say('本机 · ', 'This device · ') + value(item.local)),
        node('p', say('其他设备 · ', 'Other device · ') + value(item.remote)),
        node('small', item.winner === 'remote' ? say('已采用其他设备的值', 'Using the incoming value') : say('已保留本机的值', 'Using the local value')));
      if (!edit || !(item.restorable ?? (item.field !== '__record__'))) continue;
      const path = 'sync/conflicts/' + code(item.id);
      block.append(changes(say('保留当前值', 'Keep current'), path, { action: 'keep' }),
        action(say('改用另一个值', 'Use other value'), async () => {
          if (!confirm(say('替换当前值并重新加载档案？', 'Replace this value and reload the archive?'))) return;
          await request(path, { action: 'restore' });
          if (root.isConnected) location.reload();
        }));
    }
    content.append(node('h3', say('只读同步设备', 'Read-only devices')));
    if (owner) {
      const name = node('input');
      name.maxLength = 60;
      name.placeholder = say('设备名称', 'Device name');
      name.setAttribute('aria-label', name.placeholder);
      content.append(name, action(say('创建同步令牌', 'Create sync token'), async () => {
        if (!name.value.trim()) return say('请填写设备名称。', 'Enter a device name.');
        const data = await request('sync/peers', { label: name.value.trim() });
        if (!root.isConnected) return;
        const output = node('input');
        output.readOnly = true;
        output.value = data.token;
        output.setAttribute('aria-label', say('只读同步令牌', 'Read-only sync token'));
        secret.replaceChildren(node('p', say('令牌只显示一次，可读取同步数据。请妥善保存。', 'Shown once. Keep this read-only sync token private.')),
          output, action(say('复制令牌', 'Copy token'), async () => {
            await navigator.clipboard.writeText(output.value);
            return say('已复制。', 'Copied.');
          }), action(say('隐藏令牌', 'Hide token'), () => secret.replaceChildren()));
        await refresh();
      }));
    }
    for (const peer of data.peers) {
      const block = row(peer.label, node('small', peer.revoked ? say('已撤销', 'Revoked') : say('已授权', 'Authorized')));
      if (owner && !peer.revoked) block.append(action(say('撤销令牌', 'Revoke token'), async () => {
        if (!confirm(say('撤销此设备的同步权限？', 'Revoke access for this device?'))) return;
        await request('sync/peers/' + code(peer.id) + '/revoke', {});
        secret.replaceChildren();
        await refresh();
      }));
    }
  }
  function billing(data) {
    content.append(node('p', say('用量账单用于核对每月使用情况，生成账单不会扣款。', 'Monthly statements record usage. Generating one does not charge you.')));
    if (edit) {
      const month = node('input');
      month.type = 'month';
      month.value = month.max = data.usage.month;
      month.setAttribute('aria-label', say('账单月份', 'Statement month'));
      content.append(month, action(say('生成用量账单', 'Create statement'), async () => {
        if (!month.value || !month.reportValidity()) return say('请选择月份。', 'Choose a month.');
        await request('billing/statements', { month: month.value });
        await refresh();
      }));
    }
    for (const invoice of data.invoices) {
      const path = 'billing/statements/' + code(invoice.month);
      const result = node('p');
      result.setAttribute('role', 'status');
      row(invoice.month, node('small', invoice.state === 'open' ? say('本期暂计', 'Provisional') : say('已结算', 'Closed')),
        action(say('下载账单', 'Download statement'), async () => save('statement-' + invoice.month, await request(path))),
        action(say('对账', 'Reconcile'), async () => {
          const check = await request(path + '/reconcile');
          result.textContent = check.ok ? say('对账通过', 'Statement verified') : say('账单与用量不符', 'Usage mismatch');
          if (Object.keys(check.pending || {}).length) result.append(say(' · 本期有新增用量', ' · Additional usage this month'));
        }), result);
    }
    if (!owner) return;
    const key = node('input');
    key.type = 'password';
    key.autocomplete = 'off';
    key.placeholder = say('本机模型访问密钥', 'Local model key');
    key.setAttribute('aria-label', key.placeholder);
    const block = row(say('模型访问', 'Model access'), key,
      action(say('保存密钥', 'Save key'), async () => {
        if (!key.value.trim()) return say('请填写密钥。', 'Enter a key.');
        const value = key.value.trim();
        key.value = '';
        await request('billing/key', { key: value });
        await refresh();
        return say('密钥已保存。', 'Key saved.');
      }));
    if (data.key?.configured) block.append(changes(say('撤销密钥', 'Revoke key'), 'billing/key/revoke', {},
      say('撤销后需要重新配置模型访问。继续？', 'Revoke model access for this workspace?')));
  }
  function observations(data) {
    const inputs = new Map();
    for (const [key, title] of [['origin', say('出发机场', 'Origin')], ['destination', say('到达机场', 'Destination')],
      ['carrier', say('航司', 'Airline')], ['variant', say('机型', 'Aircraft')]]) {
      const label = node('label', title);
      const input = node('input');
      input.maxLength = key === 'variant' ? 7 : 3;
      input.placeholder = key === 'variant' ? 'ICAO' : 'IATA';
      inputs.set(key, input);
      label.append(input);
      content.append(label);
    }
    const result = node('div');
    const options = () => new URLSearchParams([...inputs].map(([name, input]) =>
      [name, input.value.trim().toUpperCase()]).filter(([, value]) => value)).toString();
    for (const input of inputs.values()) input.oninput = () => result.replaceChildren();
    content.append(action(say('查询月度执行情况', 'Check monthly operations'), async () => {
      const filter = options();
      result.replaceChildren();
      const report = await request('observations/coverage?passenger=true&' + filter);
      if (!root.isConnected || options() !== filter) return;
      for (const m of report.months.filter(item => item.observations)) {
        result.append(node('p', m.month + say(' · 执行 ', ' · ') + m.departuresPerformed.toLocaleString(say('zh-CN', 'en-US')) +
          say(' 班 · 旅客 ', ' flights · ') + m.passengers.toLocaleString(say('zh-CN', 'en-US')) + say(' 人', ' passengers')));
      }
      if (!result.childNodes.length) result.append(node('p', say('这些条件下暂无历史记录。', 'No matching history.')));
    }), result);
    const months = data.months.map(entry => entry.month).sort();
    if (months.length) content.prepend(node('p', say('美国国际客运航线 · ', 'US international passenger routes · ') +
      months[0] + ' – ' + months.at(-1)));
  }
  function tripNotes(data) {
    const confirmed = flights.filter(isConfirmed);
    if (edit && confirmed.length) {
      const section = node('details');
      const flight = node('select');
      flight.setAttribute('aria-label', say('手记航段', 'Flight for trip note'));
      for (const f of confirmed) flight.add(new Option([f.date, f.flightNumber, f.from, f.to].filter(Boolean).join(' · '), f.id));
      const title = node('input');
      title.maxLength = 120;
      title.placeholder = say('标题', 'Title');
      title.setAttribute('aria-label', title.placeholder);
      const body = node('textarea');
      body.maxLength = 4000;
      body.setAttribute('aria-label', say('手记内容', 'Trip note'));
      flight.onchange = () => {
        const trip = data.trips.find(item => item.flightId === flight.value);
        title.value = trip?.title || '';
        body.value = trip?.body || '';
      };
      flight.onchange();
      section.append(node('summary', say('撰写航段手记', 'Write trip notes')),
        node('p', say('共享此航段时会一并导出手记。', 'Sharing this flight includes its trip note.')),
        flight, title, body, action(say('保存手记', 'Save note'), async () => {
          if (!title.value.trim() || !body.value.trim()) return say('请填写标题和内容。', 'Enter a title and note.');
          await request('circle/trips', { flightId: flight.value, title: title.value, body: body.value });
          await refresh();
        }));
      content.append(section);
    }
    for (const trip of data.trips) {
      const block = row(trip.title, node('p', trip.body));
      if (edit) block.append(changes(say('删除手记', 'Delete note'), 'circle/trips/' + code(trip.id) + '/delete',
        {}, say('确认删除手记？', 'Delete this note?')));
    }
    if (edit) for (const peer of data.blocks) {
      row('@' + peer.handle, changes(say('解除屏蔽', 'Unblock'), 'circle/blocks/' + code(peer.peerId) + '/unblock', {}));
    }
    if (owner && data.counts.openReports) content.append(action(say('查看待处理举报', 'Review reports'), async () => {
      const list = await request('circle/moderation');
      for (const report of list.reports.filter(item => item.status === 'open')) {
        const path = 'circle/moderation/' + code(report.id);
        row(report.handle, node('p', report.reason + ' · ' + (report.detail || '')),
          changes(say('驳回', 'Dismiss'), path, { action: 'dismiss' }),
          changes(say('屏蔽并移除', 'Block and remove'), path, { action: 'remove' }, say('确认移除？', 'Remove contact?')));
      }
    }));
  }
  function circle(data) {
    tripNotes(data);
    if (edit) {
      const upload = node('input');
      upload.type = 'file';
      upload.accept = '.json,application/json';
      const label = node('label', say('导入航空护照、关注文件或共享航段', 'Import passport, follow or shared flights'));
      label.append(upload);
      content.append(label, action(say('导入圈子文件', 'Import circle file'), async () => {
        const file = upload.files[0];
        if (!file || file.size > 512 * 1024) return say('请选择 512 KB 以内的 JSON 文件。', 'Choose a JSON file up to 512 KB.');
        const doc = JSON.parse(await file.text());
        if (!root.isConnected) return;
        const path = new Map([['aerion-passport-v4', 'passports'], ['aerion-passport-v3', 'passports'],
          ['aerion-follow-v1', 'follows'], ['aerion-logbook-v1', 'shares']]).get(doc?.format);
        if (!path) return say('无法识别此文件。', 'Unsupported file.');
        if (doc.format === 'aerion-passport-v3' && !confirm(say('这份旧护照没有签名，继续导入？', 'This passport is unsigned. Continue?'))) return;
        if (doc.format === 'aerion-passport-v4') {
          const { verifyPassportSignature } = await import('../passport-crypto.mjs');
          if (!await verifyPassportSignature(doc)) return say('签名校验失败，未导入。', 'Signature verification failed.');
          if (!root.isConnected) return;
        }
        try {
          await request('circle/' + path + '/import', { document: doc });
        } catch (error) {
          if (error.code !== 'unknown_issuer' || !error.details?.fingerprint || doc.format !== 'aerion-passport-v4') throw error;
          const prompt = error.details.rotation ? say('对方已更换签名密钥。', 'The signing key changed.')
            : say('首次导入此护照。', 'First import of this passport.');
          if (!root.isConnected || !confirm(prompt + say('请与对方核对以下指纹，确认后信任此密钥。', 'Check this fingerprint with your contact before trusting it.') +
              '\n' + error.details.fingerprint)) return say('已取消导入。', 'Import cancelled.');
          await request('circle/passports/import', { document: doc, confirmPin: true });
        }
        await refresh();
        return say('已导入圈子文件。', 'Circle file imported.');
      }));
    }
    if (!data.passports.length) content.append(node('p', say('尚未添加同行者。', 'No travel contacts yet.')));
    for (const peer of data.passports) {
      const peerId = peer.passportId;
      const block = row(peer.displayName || peer.handle, node('small', '@' + peer.handle));
      if (peer.blocked || peer.revokedAt) {
        block.append(node('small', peer.blocked ? say('已屏蔽', 'Blocked') : say('已撤销', 'Revoked')));
        continue;
      }
      if (!edit) continue;
      if (peer.follow.out !== 'accepted' && peer.follow.in !== 'accepted') {
        block.append(action(say('下载关注请求', 'Download follow request'), async () => {
          save('follow-request', await request('circle/follows/request', { peerId }));
          await refresh();
          return say('将请求文件交给对方，收到确认文件后在此导入。', 'Send the file to your contact, then import their reply here.');
        }));
      }
      const reason = node('select');
      reason.setAttribute('aria-label', say('举报原因', 'Report reason'));
      for (const [key, zh, en] of [['spam', '垃圾信息', 'Spam'], ['harassment', '骚扰', 'Harassment'],
        ['impersonation', '冒用身份', 'Impersonation'], ['privacy', '隐私', 'Privacy'], ['other', '其他', 'Other']])
        reason.add(new Option(say(zh, en), key));
      const detail = node('input');
      detail.placeholder = say('举报说明', 'Report details');
      detail.setAttribute('aria-label', detail.placeholder);
      block.append(reason, detail, action(say('提交举报', 'Report'), async () => {
        if (!confirm(say('向本工作区提交举报？', 'Submit a report to this workspace?'))) return;
        await request('circle/reports', { peerId, reason: reason.value, detail: detail.value });
        await refresh();
        return say('已提交举报。', 'Report submitted.');
      }));
      block.append(changes(say('屏蔽', 'Block'), 'circle/blocks', { peerId },
        say('屏蔽并移除关注关系？', 'Block and remove this connection?')),
        changes(say('移除护照', 'Remove passport'), 'circle/passports/delist', { peerId },
          say('移除此护照及其关注关系？', 'Remove this passport and its connections?')));
    }
    for (const follow of data.follows) {
      if (follow.state === 'revoked') continue;
      const path = 'circle/follows/' + code(follow.peerId);
      const block = row('@' + follow.handle, node('small', follow.state === 'pending' ? say('等待确认', 'Pending') : say('已确认', 'Accepted')));
      if (!edit) continue;
      if (follow.direction === 'in' && follow.state === 'pending') block.append(action(say('接受并下载确认文件', 'Accept and download reply'), async () => {
        save('follow-reply', await request(path + '/accept', {}));
        await refresh();
      }));
      block.append(changes(say('取消关注', 'Revoke follow'), path + '/revoke', { direction: follow.direction },
        say('撤销此关注关系？', 'Revoke this connection?')));
    }
    if (edit && flights.length && data.follows.some(f => f.state === 'accepted')) {
      const section = node('details');
      section.append(node('summary', say('选择要共享的航段', 'Choose flights to share')));
      const chosen = new Set();
      for (const f of flights) {
        const control = node('input');
        control.type = 'checkbox';
        control.onchange = () => control.checked ? chosen.add(f.id) : chosen.delete(f.id);
        const label = node('label');
        label.append(control, [f.date, f.flightNumber, f.from, f.to].filter(Boolean).join(' · '));
        section.append(label);
      }
      section.append(action(say('导出共享包', 'Export shared flights'), async () => {
        if (!chosen.size || !confirm(say('为已确认的关注关系导出所选航段和对应手记？', 'Export selected flights and trip notes for confirmed connections?'))) return;
        save('shared-flights', await request('circle/shares', { flightIds: [...chosen] }));
        await refresh();
      }));
      content.append(section);
    }
    for (const item of data.shares) {
      const block = row(item.direction === 'out' ? say('已共享', 'Shared') : '@' + item.handle,
        node('small', String(item.flights) + say(' 段', ' flights')));
      if (item.revokedAt) block.append(node('small', say('已撤销', 'Revoked')));
      else if (edit && item.direction === 'out') block.append(changes(say('撤销共享', 'Revoke sharing'),
        'circle/shares/' + code(item.shareId) + '/revoke', {}, say('确认撤销共享？', 'Revoke this share?')));
    }
    for (const twin of data.twins) row(say('同班同行', 'Shared flight'), node('p',
      [twin.handle, twin.date, twin.from, twin.to, twin.flightNumber].filter(Boolean).join(' · ')));
  }
  const render = { account, sync, billing, circle, observations }[kind];
  async function refresh() {
    const data = kind === 'account' ? await Promise.all([request('session/identity'), request('workspaces')])
      : await request(kind === 'observations' ? 'observations/months' : kind + '/status');
    if (!root.isConnected) return;
    content.replaceChildren();
    render(data);
  }
  refresh().catch(() => info.replaceChildren(action(say('重新加载', 'Reload'), refresh)));
}
