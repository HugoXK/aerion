// What a traveller is shown when a request failed: the id of that request and
// the operator's own links. Nothing here is invented — a node that configured
// no link says so — and a link is rendered only for an https or mailto address,
// whatever the node answered. Loaded on demand: an error is rare, and the
// first paint does not wait for it.

const ID = /^[A-Za-z0-9._-]{8,64}$/;
const LINK = /^(?:https:\/\/|mailto:)/i;

/**
 * The parts of a support line: plain text first, then the operator's links.
 * `failed` is false on a gate that only asks for a sign-in: there the links
 * stand alone, and a node without links shows nothing at all.
 */
export function supportParts({ requestId = '', support = '', statusPage = '', failed = true } = {}) {
  const links = [];
  if (LINK.test(support)) links.push({ label: '联系支持', href: support });
  if (LINK.test(statusPage)) links.push({ label: '服务状态', href: statusPage });
  const text = [];
  if (failed) {
    if (ID.test(requestId)) text.push('请求编号：' + requestId);
    if (!links.length) text.push('这个节点没有配置支持链接。');
  }
  return { text, links };
}

/** Fill a support line, as text and links only. */
export function renderSupport(node, details) {
  if (!node) return;
  const { text, links } = supportParts(details);
  node.replaceChildren(document.createTextNode(text.join(' ')));
  for (const [index, link] of links.entries()) {
    node.append(document.createTextNode(index || text.length ? ' · ' : ''));
    const anchor = document.createElement('a');
    anchor.href = link.href;
    anchor.textContent = link.label;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    node.append(anchor);
  }
  node.hidden = !(text.length || links.length);
}

/** Hide a support line: the node answered again. */
export function clearSupport(node) {
  if (!node) return;
  node.replaceChildren();
  node.hidden = true;
}

// The line of the app shell. A failure shows it; only a request that began
// after the failure may clear it, because one that was already on its way when
// another failed proves nothing about the node.
let lastProblem = 0;

/** Show the line after a failure, or clear it once a later request answered. */
export function line(node, name, detail = {}) {
  const sequence = detail.sequence || 0;
  if (name === 'aerion-problem') {
    if (sequence > lastProblem) lastProblem = sequence;
    renderSupport(node, detail);
  } else if (sequence > lastProblem) clearSupport(node);
}
