import { mountRecorder } from './recorder.mjs';
// Require local processing. A missing pack is reported by the local engine.
// Avoid an availability probe on open: it can block embedded browsers.
export function openDictation(target, signal, locale, mic) {
  if (signal.aborted || target.disabled || !target.isConnected) return;
  const say = (zh, en) => locale === 'en' ? en : zh;
  const lang = locale === 'en' ? 'en-US' : 'zh-CN';
  const make = (tag, text) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (tag === 'button') node.type = 'button';
    return node;
  };
  const dialog = make('dialog');
  dialog.className = 'dictation';
  dialog.setAttribute('aria-label', say('语音输入', 'Voice input'));
  const status = make('p');
  status.setAttribute('role', 'status');
  const field = make('textarea');
  field.setAttribute('aria-label', say('核对文字', 'Review text'));
  field.value = target.value;
  field.maxLength = target.maxLength;
  field.rows = 4;
  const startLabel = say('开始听写', 'Start dictation');
  const start = make('button');
  const startText = make('span', startLabel);
  start.append(mic.cloneNode(true), startText);
  const apply = make('button', say('填入文字', 'Use text'));
  const cancel = make('button', say('取消', 'Cancel'));
  const actions = make('div');
  actions.className = 'action-row';
  actions.append(start, cancel, apply);
  const host = make('section');
  host.className = 'voice-clip';
  dialog.append(make('h2', say('语音输入', 'Voice input')), host,
    make('p', say('听写使用本机中文识别，需重新说话。请核对航班号和日期。',
      'For on-device English dictation, speak again. Check flight numbers and dates.')),
    field, status, actions);
  document.body.append(dialog);
  let current, timer, checking = false, busy = false;
  const recording = mountRecorder({
    host, make, say, mic,
    blocked: () => checking || !!current,
    onBusy(value) {
      busy = value;
      start.disabled = busy || checking;
      apply.disabled = busy || !!current || !field.value.trim();
    },
  });
  const finish = (message) => {
    clearTimeout(timer);
    const old = current;
    current = null;
    field.readOnly = false;
    startText.textContent = startLabel;
    apply.disabled = !field.value.trim();
    status.textContent = message;
    old?.abort();
    recording.paint();
  };
  const dispose = () => {
    signal.removeEventListener('abort', dispose);
    document.removeEventListener('visibilitychange', hide);
    recording.clear();
    finish('');
    dialog.close();
    dialog.remove();
    field.value = '';
  };
  const hide = () => { if (document.hidden) recording.hide(); if (document.hidden && current) finish(say('听写已停止。', 'Dictation stopped.')); };
  signal.addEventListener('abort', dispose, { once: true });
  document.addEventListener('visibilitychange', hide);
  dialog.oncancel = e => { e.preventDefault(); dispose(); };
  cancel.onclick = dispose;
  field.oninput = () => { apply.disabled = busy || !!current || !field.value.trim(); };
  field.oninput();
  apply.onclick = () => {
    if (checking || busy || current || !target.isConnected || target.disabled || signal.aborted) return;
    target.value = field.value.trim();
    dispose();
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.focus();
  };
  start.disabled = true;
  dialog.showModal();
  const unavailable = say('本机听写未就绪。可在上方输入文字，或在设备设置中检查中文语音支持。',
    'On-device dictation unavailable. Type above or check English speech support in device settings.');
  const Engine = window.SpeechRecognition || window.webkitSpeechRecognition;
  const fallback = () => {
    if (!dialog.open) return;
    clearTimeout(timer);
    status.textContent = unavailable;
    start.hidden = true;
  };
  if (!window.isSecureContext || !Engine?.prototype || !('processLocally' in Engine.prototype)) return fallback();
  status.textContent = say('点击开始后才会使用麦克风。需要设备已安装中文语音包。',
    'Start to use the microphone. An installed English speech pack is required.');
  start.disabled = false;
  start.onclick = async () => {
    if (checking || busy) return;
    if (current) return finish(say('听写已取消。', 'Dictation cancelled.'));
    try {
      // An embedded recognizer can stall before it delivers an error when
      // microphone access is blocked. Check permission without requesting it.
      if (navigator.permissions?.query) {
        checking = true;
        recording.paint();
        start.disabled = true;
        status.textContent = say('检查麦克风权限…', 'Checking microphone permission…');
        const permission = await Promise.race([
          navigator.permissions.query({ name: 'microphone' }).catch(() => null),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), 2000); }),
        ]);
        clearTimeout(timer);
        checking = false;
        recording.paint();
        start.disabled = false;
        if (!dialog.open || signal.aborted || document.hidden) return;
        if (permission?.state === 'denied') {
          finish(say('未获麦克风权限，请检查浏览器设置。', 'Check microphone permissions in browser settings.'));
          return;
        }
      }
      const engine = new Engine();
      engine.lang = lang;
      engine.processLocally = true;
      if (engine.processLocally !== true) return fallback();
      current = engine;
      recording.paint();
      field.readOnly = true;
      apply.disabled = true;
      startText.textContent = say('取消听写', 'Cancel dictation');
      status.textContent = say('正在聆听，请说一句话…', 'Listening for one phrase…');
      const retry = say('没有识别到语音，请重试或手动输入。', 'No speech recognized. Retry or type above.');
      engine.onresult = event => {
        if (engine !== current || !dialog.open) return;
        const text = event.results[0]?.[0]?.transcript?.trim();
        if (!text) return finish(retry);
        const next = [field.value.trim(), text].filter(Boolean).join(target.tagName === 'TEXTAREA' ? '\n' : ' ');
        if (next.length > field.maxLength) return finish(say('超过字数限制，原文已保留。', 'Too long. Original text preserved.'));
        field.value = next;
        finish(say('请核对文字。', 'Review the transcript.'));
      };
      engine.onerror = e => {
        if (current !== engine) return;
        if (e.error === 'language-not-supported' || e.error === 'service-not-allowed') {
          finish(unavailable);
          return fallback();
        }
        finish(e.error === 'not-allowed'
          ? say('未获麦克风权限，请检查浏览器设置。', 'Check microphone permissions in browser settings.') : retry);
      };
      engine.onend = () => { if (current === engine) finish(retry); };
      timer = setTimeout(() => finish(retry), 30000);
      engine.start();
    } catch {
      checking = false;
      start.disabled = false;
      finish(unavailable);
    }
  };
}
