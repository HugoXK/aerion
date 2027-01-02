import { tripCard } from '../share-card.mjs';
import { loadAnnualAssets, pngFromSvg } from './annual.mjs';

export async function previewTrip({legs, airports, parent, say, el, button, signal, downloadText}) {
  const assets = await loadAnnualAssets();
  const active = () => !signal.aborted && parent.isConnected;
  if (!active()) return;
  const image = el('img');
  image.alt = say('旅行回顾卡预览','Trip card preview');
  image.width = 1200;
  image.height = 630;
  image.style.cssText = 'width:100%;height:auto';
  const label = el('label'), toggle = el('input');
  toggle.type = 'checkbox';
  toggle.style.cssText = 'width:1.25rem;min-height:1.25rem';
  label.append(toggle, say(' 在卡片上显示机场代码',' Show airport codes on the card'));
  let svg;
  function render() {
    svg = tripCard(legs, airports, {...assets, includeAirports:toggle.checked, english:say(false,true)});
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }
  toggle.onchange = render;
  render();
  const tools = el('div',undefined,'action-row');
  tools.append(button(say('下载图片','Download PNG'), async () => {
    const snapshot = svg;
    await pngFromSvg(svg,'aerion-trip.png',el,() => active() && snapshot === svg);
  }), button(say('下载矢量图','Download SVG'), () => {
    if (active()) downloadText('aerion-trip.svg',svg,'image/svg+xml');
  }));
  parent.replaceChildren(image,label,tools);
}
