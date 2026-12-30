import { t } from './messages.mjs';
import { imageAccepted } from './selection.mjs';

// The boarding-pass scan surface shared by home and Capture. The host owns
// the one file picker; this module never opens one. Everything after a File
// arrives belongs here: the capability probe, on-device detection, the
// per-leg year confirmation and the local preview. One generation per
// image, so a replaced or removed file leaves no object URL, no bitmap and
// no candidate behind. The raw barcode, passenger name and booking
// reference are never rendered: only leg counts, years and typed errors.

function node(tag, text, cls) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (cls) element.className = cls;
  return element;
}

function action(label, run) {
  const b = node('button', label);
  b.type = 'button';
  b.onclick = run;
  return b;
}

export function mountBoardingScan({
  archive,
  signal,
  writable,
  isCurrent = () => true,
  onRemove,
  onManual,
  onParsed,
  onClearCandidates,
  camera = false,
  borrowPreviewUrl = () => '',
}) {
  const message = node('p', t('正在检查设备支持…'), 'muted pass-scan-status');
  message.setAttribute('role', 'status');
  message.setAttribute('aria-live', 'polite');
  const preview = node('img', undefined, 'pass-scan-preview');
  preview.alt = t('所选登机牌图片的本地预览');
  preview.hidden = true;
  const alert = node('p', undefined, 'pass-scan-error');
  alert.setAttribute('role', 'alert');
  alert.hidden = true;
  const yearsRow = node('div', undefined, 'pass-scan-years');
  const review = action(t('核对登机牌'), () => reviewPass());
  const retry = action(t('重试'), () => retryScan());
  const remove = action(t('移除'), () => removeFile());
  const manual = action(t('手动录入'), () => onManual?.());
  const bar = node('div', undefined, 'action-row');
  bar.append(review);
  const controls = node('div', undefined, 'action-row pass-scan-controls');
  controls.append(retry, remove, manual);
  const element = node('div', undefined, 'pass-scan');
  element.append(message, preview, alert, yearsRow, bar, controls);

  // One generation per accepted image: every async step carries the number
  // it started with and its result is dropped when the image was replaced,
  // removed, the page changed or the visit ended.
  let generation = 0;
  let held = null; // the File the host handed in
  // The preview URL is either borrowed from the host's selection — which
  // owns its lifetime — or created here and tracked in ownedPreviewUrl.
  let previewUrl = '';
  let ownedPreviewUrl = '';
  let supported = null; // null until probed; [] means capability missing
  let disposed = false;
  let probing = false;
  let scanning = false; // scan() in flight; a replace or remove may abort it
  let parsing = false; // archive.parse in flight; nothing may replace it
  let pass = null; // { count, parse } from scan()
  let yearInputs = [];
  let error = '';
  let mod = null;
  let probePromise = null;

  const stale = (gen) => disposed || gen !== generation || Boolean(signal?.aborted) || !isCurrent();

  function createPreviewUrl(file) {
    try {
      ownedPreviewUrl = URL.createObjectURL(file);
    } catch {
      // Without an object URL the scan still runs; only the preview is gone.
      ownedPreviewUrl = '';
    }
    return ownedPreviewUrl;
  }

  function disposePreview() {
    // A borrowed URL belongs to the host's selection: dropping the reference
    // must not revoke it. A URL this surface created is revoked here, and
    // only here, exactly once.
    if (ownedPreviewUrl) {
      try {
        URL.revokeObjectURL(ownedPreviewUrl);
      } catch {}
      ownedPreviewUrl = '';
    }
    previewUrl = '';
  }

  async function probe() {
    probing = true;
    draw();
    try {
      mod ??= await import('./boarding-pass.mjs');
      supported = await mod.formats();
      if (camera && supported.length && writable() && !disposed) {
        const picker = node('input');
        picker.type = 'file';
        picker.accept = 'image/png,image/jpeg,image/webp';
        picker.setAttribute('capture', 'environment');
        picker.setAttribute('aria-label', t('登机牌图片'));
        picker.onchange = () => {
          const file = picker.files[0];
          picker.value = '';
          if (file && writable()) handleFile(file);
        };
        element.append(picker);
      }
    } catch {
      // No detector or no API at all: the manual path stays open.
      supported = [];
    } finally {
      probing = false;
      draw();
    }
  }

  const ensureProbed = () => {
    if (supported !== null) return Promise.resolve();
    probePromise ??= probe();
    return probePromise;
  };

  function yearInput(index) {
    const year = node('input');
    year.inputMode = 'numeric';
    year.maxLength = 4;
    year.autocomplete = 'off';
    year.setAttribute('aria-label', t('第 ') + (index + 1) + t(' 段出发年份'));
    return year;
  }

  async function detect(file, gen) {
    scanning = true;
    error = '';
    draw();
    try {
      const result = await mod.scan(file, supported);
      if (stale(gen)) return;
      pass = result;
      yearInputs = Array.from({ length: pass.count }, (_, i) => yearInput(i));
    } catch (e) {
      // scan() throws typed Errors with the interface's own words: the
      // size/media rule, an unclear crop, or a malformed barcode.
      if (!stale(gen)) error = e?.name === 'Error' ? e.message : t('识别失败，请裁剪图片或手动录入。');
    } finally {
      if (gen === generation) scanning = false;
      if (!stale(gen)) draw();
    }
  }

  // The only place archive.parse({ pass, years }) runs: the traveller has
  // filled every leg's year and pressed the review button. Until then the
  // barcode never leaves this surface.
  async function reviewPass() {
    if (!pass || scanning || parsing || !writable()) return;
    parsing = true;
    error = '';
    draw();
    const gen = generation;
    try {
      const years = yearInputs.map((input) => input.value.trim());
      await archive.parse({ pass, years }, () => !stale(gen));
      if (stale(gen)) return;
      onParsed?.(archive.preview);
    } catch (e) {
      if (!stale(gen)) error = e?.name === 'Error' ? e.message : t('识别失败，请裁剪图片或手动录入。');
    } finally {
      if (gen === generation) parsing = false;
      if (!stale(gen)) draw();
    }
  }

  function handleFile(file) {
    if (!file || parsing || disposed || signal?.aborted) return;
    if (!writable()) {
      message.textContent = t('当前无法编辑档案。');
      return;
    }
    generation++;
    const gen = generation;
    scanning = false;
    // The host may already hold an object URL for this file when its composer
    // made the selection: borrow it and create none. When it does not — the
    // Capture page has no selection — this surface creates and owns exactly
    // one URL itself, revoked on the next image, on removal and on dispose.
    disposePreview();
    if (imageAccepted(file)) previewUrl = borrowPreviewUrl() || createPreviewUrl(file);
    pass = null;
    yearInputs = [];
    error = '';
    held = file;
    // Replacing the image withdraws the old candidates: the host clears the
    // preview this draft produced, and only that draft's.
    onClearCandidates?.();
    if (!imageAccepted(file)) {
      error = t('请选择 8 MB 以内的 PNG、JPEG 或 WebP。');
      draw();
      return;
    }
    const go = () => {
      if (stale(gen)) return;
      if (supported?.length) detect(file, gen);
      else draw();
    };
    ensureProbed().then(go);
    draw();
  }

  // Selection changes come from the host too. Invalidate pending work
  // without calling back into owner.clear() or revoking its borrowed URL.
  function release() {
    if (!held) return;
    generation++;
    scanning = false;
    parsing = false;
    disposePreview();
    held = null;
    pass = null;
    yearInputs = [];
    error = '';
    onClearCandidates?.();
    draw();
  }

  function removeFile() {
    if (parsing) return;
    release();
    onRemove?.();
  }

  function retryScan() {
    if (disposed || scanning || parsing || probing || !imageAccepted(held)) return;
    if (supported === null || supported.length === 0) {
      // Re-probe the capability: a browser can expose the detector late.
      supported = null;
      probePromise = null;
      const gen = generation;
      ensureProbed().then(() => {
        if (stale(gen)) return;
        if (held && imageAccepted(held) && supported?.length) detect(held, gen);
        else draw();
      });
      draw();
      return;
    }
    if (held && imageAccepted(held)) detect(held, generation);
    else draw();
  }

  const dispose = () => {
    disposed = true;
    generation++;
    scanning = parsing = false;
    disposePreview();
    preview.removeAttribute('src');
    preview.hidden = true;
    yearsRow.replaceChildren();
    element.hidden = true;
    held = null;
    pass = null;
    yearInputs = [];
  };
  signal?.addEventListener?.('abort', dispose, { once: true });

  function draw() {
    if (disposed) return;
    if (!writable()) {
      message.textContent = t('当前无法编辑档案。');
      alert.textContent = '';
      alert.hidden = true;
      preview.removeAttribute('src');
      preview.hidden = true;
      yearsRow.replaceChildren();
      yearsRow.hidden = true;
      bar.hidden = true;
      controls.hidden = true;
      return;
    }
    message.textContent =
      probing || supported === null
        ? t('正在检查设备支持…')
        : supported.length === 0
          ? t('设备不支持登机牌条码，请粘贴行程或手动录入。')
          : scanning
            ? t('正在读取条码…')
            : pass
              ? t('识别到 ') + pass.count + t(' 段航段，请填写出发年份后核对。')
              : t('仅在设备上识别 ') + supported.join('、') + t('。图片、姓名和订座记录编号不会保存。');
    alert.textContent = error;
    alert.hidden = !error;
    if (previewUrl) {
      if (preview.getAttribute('src') !== previewUrl) preview.setAttribute('src', previewUrl);
      preview.hidden = false;
    } else {
      preview.removeAttribute('src');
      preview.hidden = true;
    }
    yearsRow.replaceChildren();
    if (pass) {
      yearInputs.forEach((year, i) => {
        const label = node('label', t('第 ') + (i + 1) + t(' 段出发年份'));
        const route = pass.routes[i];
        const caption = node('small', route.from + ' → ' + route.to + ' · ' + route.carrier + ' ' + route.number);
        const date = node('small');
        date.setAttribute('aria-live', 'polite');
        const update = () => {
          const value = year.value.trim();
          try {
            date.textContent = value ? mod.departureDate(route.day, value) : '';
            year.removeAttribute('aria-invalid');
          } catch (e) {
            date.textContent = e.message;
            year.setAttribute('aria-invalid', 'true');
          }
        };
        year.oninput = update;
        update();
        label.append(caption, year, date);
        yearsRow.append(label);
      });
    }
    yearsRow.hidden = !pass;
    review.disabled = parsing || !writable();
    bar.hidden = !pass;
    // Retry and remove are pointless without a file to work on; manual
    // entry stays reachable whenever an image is in play.
    controls.hidden = !held;
    retry.disabled = scanning || parsing || probing || !imageAccepted(held);
    remove.disabled = parsing;
    manual.disabled = parsing;
  }

  if (writable()) ensureProbed();
  draw();
  return { element, handleFile, release, remove: removeFile, dispose, isBusy: () => scanning || parsing };
}
