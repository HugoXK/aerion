// Experience-goal planner panel. Dynamically imported from the research route,
// so the first-visit bundle stays under its budget.
//
// The panel never invents a price or a schedule: it renders only what the node
// returned, and says so when no offer provider is configured.
import { api } from './workspace-api.mjs';

const node = (tag, text, cls) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (cls) element.className = cls;
  return element;
};

/** Text for one price record. An unavailable or unknown price shows no amount. */
export function formatPrice(price) {
  if (!price || price.available !== true || price.status !== 'ok') {
    if (price?.status === 'not_configured') return '价格未知（未配置报价提供方）';
    if (price?.status === 'expired') return '报价已过期，不可用';
    if (price?.status === 'unavailable') return '报价当前不可用';
    return '价格未知';
  }
  if (price.amount === null || price.amount === undefined || !price.source || !price.retrievedAt || !price.expiresAt) {
    return '价格信息不完整，不显示';
  }
  return price.amount + ' ' + price.currency + ' · 来源 ' + price.source + ' · 检索于 ' + price.retrievedAt + ' · 有效至 ' + price.expiresAt;
}

export function planSummary(plan) {
  const offers = plan?.offers || {};
  const candidates = Array.isArray(plan?.candidates) ? plan.candidates : [];
  const pareto = Array.isArray(plan?.pareto) ? plan.pareto : [];
  const offersLine = offers.status === 'ok'
    ? '报价已重新核验；只有 available 的报价才显示金额。'
    : '未配置报价提供方：只显示本地观测候选，不显示任何报价。';
  return {
    offersLine,
    candidateCount: candidates.length,
    paretoCount: pareto.length,
    frontLine: 'Pareto 前沿返回 ' + pareto.length + ' 项，不返回唯一“最佳”行程。',
  };
}

function renderPlan(plan, root, status, badge) {
  root.replaceChildren();
  const summary = planSummary(plan);
  badge.textContent = plan?.offers?.status === 'ok' ? '报价：已核验' : '报价：未配置';
  status.textContent = summary.candidateCount
    ? '找到 ' + summary.candidateCount + ' 条本地观测候选。' + summary.offersLine + summary.frontLine
    : '没有找到候选。' + summary.offersLine;
  const meta = node('p', '数据：' + (plan?.pack?.datasetId || 'Unknown') + ' · ' + (plan?.pack?.semantics || 'Unknown') + ' · 覆盖月份 ' + ((plan?.pack?.matchingMonths || []).join('、') || '无'), 'muted');
  root.append(meta);
  for (const candidate of plan?.candidates || []) {
    const card = node('article', undefined, 'plan-candidate');
    card.dataset.candidate = candidate.id;
    card.dataset.verdict = candidate.verdict;
    const route = candidate.segments.map(segment => segment.origin + '→' + segment.destination).join(' → ');
    card.append(node('h3', (candidate.carriers || []).join('/') + ' · ' + route + ' · 中转 ' + candidate.connections, 'plan-route'));
    card.append(node('p', '观测月份 ' + candidate.months.join('、') + ' · 机型 ' + ((candidate.aircraftTypes || []).join('、') || 'Unknown') + ' · 已执行 ' + candidate.observedDepartures + ' 班', 'muted'));
    const checks = (candidate.constraints || []).map(item => item.kind + '：' + (item.status === 'satisfied' ? '满足' : item.status === 'violated' ? '违反' : '未知')).join(' · ');
    card.append(node('p', '约束：' + checks, 'muted'));
    const price = node('p', formatPrice(candidate.price), 'plan-price');
    price.dataset.available = String(candidate.price?.available === true);
    card.append(price);
    card.append(node('p', candidate.pareto ? '在 Pareto 前沿中' : '被前沿支配', 'muted'));
    root.append(card);
  }
}

export function mountGoalPlanner() {
  const form = document.getElementById('goal-planner-form');
  if (!form || form.dataset.wired === 'true') return;
  form.dataset.wired = 'true';
  const status = document.getElementById('goal-planner-status');
  const root = document.getElementById('goal-planner-results');
  const badge = document.getElementById('goal-planner-offers');
  form.onsubmit = async event => {
    event.preventDefault();
    const data = new FormData(form);
    const goal = {
      origin: String(data.get('origin') || '').trim().toUpperCase(),
      dateFrom: String(data.get('dateFrom') || ''),
      dateTo: String(data.get('dateTo') || ''),
      maxConnections: Number(data.get('maxConnections') || 0),
      newCarrier: data.get('newCarrier') === 'on',
    };
    const destination = String(data.get('destination') || '').trim().toUpperCase();
    if (destination) goal.destination = destination;
    if (String(data.get('budget') || '').trim()) goal.budget = Number(data.get('budget'));
    if (String(data.get('currency') || '').trim()) goal.currency = String(data.get('currency')).trim().toUpperCase();
    if (!window.aerionService) {
      root.replaceChildren();
      status.textContent = '未连接节点：此浏览器无法读取固定观测数据，也不会显示任何报价。';
      badge.textContent = '报价：未配置';
      return;
    }
    status.textContent = '正在规划…';
    try {
      const plan = await api('plan', { goal });
      renderPlan(plan, root, status, badge);
    } catch (error) {
      root.replaceChildren();
      status.textContent = '规划失败：' + (error.message || '未知错误');
    }
  };
}
