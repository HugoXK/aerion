import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPTURE,
  CAPTURE_INPUT_SELECTOR,
  captureCopy,
  captureDifferences,
  compareStyles,
} from '../scripts/design-matrix.mjs';

// The capture route draws a boarding-pass image input only when the device can
// read a barcode (#243). These tests pin the decision the visual gate makes:
// the expectation follows the device capability, never the presence of the
// control, and every way the page can disagree with it is named.

const SUPPORTED = ['pdf417', 'aztec', 'qr_code', 'data_matrix'];
const STYLES = {
  color: 'rgb(233, 240, 243)',
  backgroundColor: 'rgb(16, 36, 54)',
  borderColor: 'rgb(48, 74, 96)',
  padding: '9px 12px',
  display: 'inline-block',
};

const control = (overrides = {}) => ({
  accept: CAPTURE.accept,
  label: captureCopy('zh').label,
  visible: true,
  ...overrides,
});

const state = (overrides = {}) => ({
  panel: true,
  status: '仅在设备上识别 pdf417、aztec、qr_code、data_matrix。图片、姓名和订座记录编号不会保存。',
  controls: [control()],
  manualPath: true,
  ...overrides,
});

const unsupportedState = (overrides = {}, locale = 'zh') => state({
  status: captureCopy(locale).fallback,
  controls: [],
  ...overrides,
});

test('the selector matches the boarding-pass input and nothing else', () => {
  assert.equal(CAPTURE_INPUT_SELECTOR, 'input[type="file"][accept="image/png,image/jpeg,image/webp"]');
});

test('the copy is the product\'s own, in both locales', () => {
  const zh = captureCopy('zh');
  const en = captureCopy('en');
  assert.equal(zh.label, '登机牌图片');
  assert.equal(en.label, 'Boarding pass image');
  assert.equal(zh.checking, '正在检查设备支持…');
  assert.equal(en.checking, 'Checking device support…');
  assert.match(en.fallback, /^Barcode detection is unavailable\./);
});

test('a supporting device with the labelled control and the reviewed styles shows no difference', () => {
  assert.deepEqual(captureDifferences({
    locale: 'zh', supported: SUPPORTED, state: state(), styles: STYLES, expected: STYLES,
  }), []);
});

test('a supporting device without the control is a difference', () => {
  const differences = captureDifferences({
    locale: 'zh', supported: SUPPORTED, state: state({ controls: [] }), styles: null, expected: STYLES,
  });
  assert.equal(differences.length, 1);
  assert.match(differences[0], /expected exactly one boarding-pass image input, found 0/);
});

test('a supporting device with two controls is a difference', () => {
  const differences = captureDifferences({
    locale: 'zh', supported: SUPPORTED, state: state({ controls: [control(), control()] }),
    styles: STYLES, expected: STYLES,
  });
  assert.match(differences[0], /expected exactly one boarding-pass image input, found 2/);
});

test('an unlabelled control is a difference', () => {
  const differences = captureDifferences({
    locale: 'zh', supported: SUPPORTED, state: state({ controls: [control({ label: '' })] }),
    styles: STYLES, expected: STYLES,
  });
  assert.match(differences[0], /labelled ""/);
});

test('a control the product hides is a difference', () => {
  const differences = captureDifferences({
    locale: 'zh', supported: SUPPORTED, state: state({ controls: [control({ visible: false })] }),
    styles: STYLES, expected: STYLES,
  });
  assert.match(differences[0], /not visible/);
});

test('a changed colour on a supporting device is a difference that names the property', () => {
  const differences = captureDifferences({
    locale: 'zh', supported: SUPPORTED, state: state(),
    styles: { ...STYLES, backgroundColor: 'rgb(1, 2, 3)' }, expected: STYLES,
  });
  assert.equal(differences.length, 1);
  assert.match(differences[0], /capture-boarding-pass-input \(backgroundColor: "rgb\(16, 36, 54\)" -> "rgb\(1, 2, 3\)"\)/);
});

test('a device that reads no barcode must not be offered the scanner', () => {
  const differences = captureDifferences({
    locale: 'zh', supported: [], state: unsupportedState({ controls: [control()] }),
    styles: STYLES, expected: STYLES,
  });
  assert.match(differences[0], /1 boarding-pass image input\(s\) on a device that reads no barcode/);
});

test('a device that reads no barcode must be told to paste or type', () => {
  const differences = captureDifferences({
    locale: 'zh', supported: [], state: unsupportedState({ status: '正在检查设备支持…' }),
    styles: null, expected: STYLES,
  });
  // The unsettled check is reported first and nothing else is judged.
  assert.equal(differences.length, 1);
  assert.match(differences[0], /has not settled/);
  const missing = captureDifferences({
    locale: 'zh', supported: [], state: unsupportedState({ status: '设备支持登机牌条码。' }),
    styles: null, expected: STYLES,
  });
  assert.match(missing[0], /the fallback guidance reads/);
});

test('a device that reads no barcode must keep the manual path', () => {
  const differences = captureDifferences({
    locale: 'en', supported: [], state: unsupportedState({ manualPath: false }, 'en'),
    styles: null, expected: STYLES,
  });
  assert.deepEqual(differences, ['the manual paste path is missing or disabled']);
});

test('a device that reads barcodes must not be shown the fallback guidance', () => {
  const differences = captureDifferences({
    locale: 'zh', supported: SUPPORTED, state: state({ status: captureCopy('zh').fallback }),
    styles: STYLES, expected: STYLES,
  });
  assert.match(differences[0], /shown the fallback guidance/);
});

test('a missing boarding-pass panel is a difference and nothing else is judged', () => {
  const differences = captureDifferences({
    locale: 'zh', supported: SUPPORTED, state: state({ panel: false }), styles: null, expected: STYLES,
  });
  assert.deepEqual(differences, ['the boarding-pass panel is missing']);
});

test('an unrelated input is never mistaken for the boarding-pass control', () => {
  // The .ics / .pkpass file input of the capture panel keeps its own accept
  // list, so it is not the control this gate measures.
  const differences = captureDifferences({
    locale: 'zh',
    supported: [],
    state: unsupportedState({ controls: [{ accept: '.ics,.pkpass', label: '导入 .ics 日历或 .pkpass 登机牌文件', visible: true }] }),
    styles: null,
    expected: STYLES,
  });
  assert.deepEqual(differences, []);
});

test('the style comparison names a selector that appears or disappears', () => {
  const json = JSON.stringify(STYLES);
  assert.deepEqual(compareStyles({ input: STYLES }, {}), [`input: undefined -> ${json}`]);
  assert.deepEqual(compareStyles({}, { input: STYLES }), [`input: ${json} -> undefined`]);
  assert.deepEqual(compareStyles({ input: STYLES }, { input: STYLES }), []);
});
