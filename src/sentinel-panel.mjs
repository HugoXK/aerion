// Bind requests to the session that mounted this settings panel.
export function mountWatches(host, request, airports, say) {
  const make = (tag, text = '', id = '') => {
    const item = document.createElement(tag);
    item.textContent = text;
    if (id) item.id = id;
    return item;
  };
  const status = make('p', '', 'sentinel-status');
  status.setAttribute('role', 'status');
  const watches = make('ul', '', 'sentinel-watch-list');
  const devices = make('ul', '', 'sentinel-push-list');
  const inbox = make('div');
  const form = make('form');
  const airport = make('input');
  airport.required = true;
  airport.pattern = '[a-zA-Z]{3}';
  airport.placeholder = 'IATA';
  airport.maxLength = 3;
  const type = make('input');
  type.maxLength = 20;
  const field = (text, input) => {
    const label = make('label', text);
    label.append(input);
    return label;
  };
  const submit = make('button', say('添加关注', 'Add watch'));
  form.className = 'action-row';
  form.append(field(say('机场代码', 'Airport code'), airport),
    field(say('机型代码（留空关注新增航司）', 'Aircraft code (leave blank for new carriers)'), type), submit);
  const call = (path, body) => request('sentinel/' + path, body);
  const date = value => new Date(value).toLocaleString(say('zh-CN', 'en-US'));
  let busy = false;
  async function perform(task) {
    if (busy || !host.isConnected) return;
    busy = true;
    host.setAttribute('aria-busy', 'true');
    status.textContent = say('正在更新…', 'Updating…');
    host.querySelectorAll('button,input').forEach(item => { item.disabled = true; });
    try {
      status.textContent = await task();
      await refresh();
    } catch {
      status.textContent = say('无法确认更新结果，请刷新后核对。', 'Could not confirm the update. Refresh to check.');
    } finally {
      busy = false;
      host.removeAttribute('aria-busy');
      host.querySelectorAll('button,input').forEach(item => { item.disabled = false; });
    }
  }
  function action(text, task) {
    const button = make('button', text);
    button.type = 'button';
    button.onclick = () => perform(task);
    return button;
  }
  form.onsubmit = event => {
    event.preventDefault();
    const code = airport.value.toUpperCase();
    if (!airports.has(code)) {
      status.textContent = say('请检查机场代码。', 'Check the airport code.');
      return;
    }
    const target = type.value.trim().toUpperCase();
    const filter = { airport: code };
    if (target) filter.target = target;
    perform(async () => {
      await call('watches', { type: target ? 'aircraft_type' : 'new_carrier', filter });
      form.reset();
      return say('已添加关注。', 'Watch added.');
    });
  };
  function row(watch) {
    const { airport, origin, destination, target } = watch.filter;
    const route = airport || [origin || '…', destination || '…'].join(' → ');
    const label = target || (watch.type === 'offer' ? say('票价', 'Fare') : say('新增航司', 'New carriers'));
    const item = make('li', route + ' · ' + label);
    const path = 'watches/' + encodeURIComponent(watch.id);
    if (watch.lastRunAt) item.append(make('p', say('上次检查 ', 'Last checked ') + date(watch.lastRunAt)));
    if (watch.lastError) item.append(make('p', say('上次检查失败，请重试。', 'Last check failed. Try again.')));
    const actions = make('div');
    actions.className = 'action-row';
    actions.append(action(say('立即检查', 'Check now'), async () => {
      const result = await call(path + '/run', {});
      if (result.notifications.length) return say('有新发现，请查看下方消息。', 'New findings below.');
      return ['error', 'failed', 'unavailable', 'ignored'].includes(result.outcome)
        ? say('暂时无法核实变化。', 'Changes could not be verified.') : say('暂无新消息。', 'No new findings.');
    }), action(watch.enabled ? say('暂停', 'Pause') : say('恢复', 'Resume'), async () => {
      await call(path + '/update', { enabled: !watch.enabled });
      return watch.enabled ? say('已暂停。', 'Paused.') : say('已恢复。', 'Resumed.');
    }), action(say('删除关注', 'Delete watch'), async () => {
      if (!confirm(say('删除关注和相关通知？', 'Delete the watch and its notifications?'))) return '';
      await call(path + '/delete', {});
      return say('已删除关注。', 'Watch deleted.');
    }));
    item.append(actions);
    return item;
  }
  async function refresh() {
    const [list, subs, messages] = await Promise.all([
      call('watches'), call('push/subscriptions'), call('notifications?limit=10'),
    ]);
    if (!host.isConnected) return;
    watches.replaceChildren(...list.watches.map(row));
    inbox.replaceChildren(...messages.notifications.map(message => make('p', message.body)));
    devices.replaceChildren();
    for (const device of subs.subscriptions) {
      const item = make('li', date(device.created) + ' · ' + say('失败 ' + device.failureCount + ' 次', 'Failures ' + device.failureCount));
      item.append(action(say('移除', 'Remove'), async () => {
        if (!confirm(say('停止向此设备推送？', 'Stop sending to this device?'))) return '';
        await call('push/subscriptions/' + encodeURIComponent(device.id) + '/delete', {});
        return say('已停止推送。', 'Delivery stopped.');
      }));
      devices.append(item);
    }
    if (!devices.children.length) devices.append(make('li', say('尚未注册推送设备。', 'No devices registered.')));
  }
  const enable = action(say('启用 Web Push 通知', 'Enable Web Push'), async () => {
    if (!window.PushManager || !navigator.serviceWorker || !window.Notification)
      return say('当前浏览器不支持推送。', 'Push is unavailable in this browser.');
    if (Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted')
      return say('请在浏览器设置中允许通知。', 'Allow notifications in browser settings.');
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration?.active) return say('请刷新页面后重试。', 'Reload and try again.');
    const key = await call('push/key');
    if (!host.isConnected) return '';
    const bytes = atob(key.publicKey.replace(/-/g, '+').replace(/_/g, '/'));
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true, applicationServerKey: Uint8Array.from(bytes, c => c.charCodeAt(0)),
    });
    if (!host.isConnected) return '';
    await call('push/subscriptions', subscription.toJSON());
    return say('已在本设备注册 Web Push。', 'Push enabled on this device.');
  });
  enable.id = 'sentinel-push-enable';
  host.id = 'sentinel-panel';
  host.append(make('p', say('根据历史航线记录的更新提醒你发现机型或新航司。实时航变请向航司确认。',
    'Track aircraft and new carriers in published route history. Check live changes with the airline.')),
    form, status, watches, inbox, make('p', say('启用后，节点将通过浏览器的推送服务发送加密通知。',
      'Encrypted alerts will be sent through the push service selected by your browser.')), enable, devices,
    action(say('刷新关注', 'Refresh watches'), async () => ''));
  perform(async () => '');
}
