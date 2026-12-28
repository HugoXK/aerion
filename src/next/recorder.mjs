// A clip belongs to one open dialog. Only an explicit download leaves memory.
export function mountRecorder({ host, make, say, mic, blocked, onBusy, acquire = () => navigator.mediaDevices.getUserMedia({ audio: true }) }) {
  const record = make('button');
  record.className = 'record-toggle';
  const label = make('span');
  record.append(mic, label);
  const play = make('button');
  const save = make('button', say('下载', 'Download'));
  const remove = make('button', say('删除', 'Delete'));
  const note = make('p');
  note.setAttribute('role', 'status');
  const controls = make('div');
  controls.className = 'action-row';
  controls.append(record, play, save, remove);
  host.append(controls, note);
  const ready = say('录音最多 2 分钟，仅供本机试听。关闭后清除，请先下载需要保留的录音。',
    'Record up to 2 minutes for local playback. Download before closing to keep a copy.');
  const failure = say('无法录音，请检查麦克风权限和设备。', 'Recording unavailable. Check microphone access and device.');
  const supported = Boolean(window.isSecureContext && navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  let stream, recorder, clip, interval, player, audio, generation = 0, pending = false;
  function paint(message) {
    record.disabled = pending || !supported || blocked() || !!clip;
    label.textContent = pending ? say('等待授权', 'Waiting') : recorder ? say('停止录音', 'Stop recording') : say('开始录音', 'Record');
    record.setAttribute('aria-pressed', String(!!recorder));
    play.hidden = save.hidden = remove.hidden = !clip;
    play.textContent = player ? say('停止试听', 'Stop playback') : say('试听', 'Play');
    if (message !== undefined) note.textContent = message;
  }
  function release() {
    clearInterval(interval);
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
  }
  function stopPlayback() {
    player?.stop();
    player = null;
    if (audio) audio.close().catch(() => {});
    audio = null;
  }
  function clear(message = ready) {
    generation++;
    const old = recorder;
    recorder = null;
    pending = false;
    if (old?.state === 'recording') old.stop();
    release();
    stopPlayback();
    clip = null;
    onBusy(false);
    paint(message);
  }
  function stop() {
    if (recorder?.state !== 'recording') return;
    recorder.stop();
    release();
    record.disabled = true;
  }
  record.onclick = async () => {
    if (recorder) return stop();
    if (blocked() || pending || clip || !supported) return;
    const request = ++generation;
    pending = true;
    onBusy(true);
    paint(say('允许使用麦克风以开始录音。', 'Allow microphone access to record.'));
    try {
      const input = await acquire();
      if (request !== generation || !host.isConnected || document.hidden) {
        input.getTracks().forEach(track => track.stop());
        return;
      }
      stream = input;
      const active = recorder = new MediaRecorder(input);
      const chunks = [];
      active.ondataavailable = e => {
        if (generation === request && e.data.size) chunks.push(e.data);
      };
      active.onerror = () => { if (generation === request) clear(failure); };
      active.onstop = () => {
        if (generation !== request) return;
        release();
        recorder = null;
        if (!chunks.length) return clear(failure);
        clip = new Blob(chunks, { type: active.mimeType || chunks[0].type });
        onBusy(false);
        paint(ready);
      };
      active.start();
      pending = false;
      const since = performance.now();
      const tick = () => {
        const seconds = Math.floor((performance.now() - since) / 1000);
        if (seconds >= 120) return stop();
        paint(say('录音中 ', 'Recording ') + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'));
      };
      tick();
      interval = setInterval(tick, 250);
    } catch {
      if (generation === request) clear(failure);
    }
  };
  play.onclick = async () => {
    if (player) {
      stopPlayback();
      onBusy(false);
      return paint(ready);
    }
    if (!clip || audio || blocked()) return;
    onBusy(true);
    const request = generation;
    try {
      const context = audio = new AudioContext();
      await context.resume();
      const buffer = await context.decodeAudioData(await clip.arrayBuffer());
      if (request !== generation || audio !== context) return;
      const source = player = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.onended = () => {
        if (source !== player) return;
        player = null;
        stopPlayback();
        onBusy(false);
        paint(ready);
      };
      source.start();
      paint();
    } catch {
      if (generation !== request) return;
      stopPlayback();
      onBusy(false);
      paint(say('无法试听，可下载原始录音。', 'Playback unavailable. Download the recording instead.'));
    }
  };
  save.onclick = () => {
    if (!clip) return;
    const a = make('a');
    a.href = URL.createObjectURL(clip);
    a.download = 'aerion-voice.' + (clip.type.includes('mp4') ? 'm4a' : clip.type.includes('ogg') ? 'ogg' : 'webm');
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  };
  remove.onclick = () => clear();
  paint(supported ? ready : say('当前环境不支持录音。请使用 HTTPS 和支持录音的浏览器。', 'Recording needs HTTPS and a compatible browser.'));
  return {
    clear, paint,
    hide() {
      if (pending) clear();
      if (recorder) stop();
      if (audio) {
        stopPlayback();
        onBusy(false);
        paint();
      }
    },
  };
}
