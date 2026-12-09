/* 財務規劃分析師 計算引擎 v0.1 — 依 SPEC_v0_1.md r4（LOCKED）。純函式，瀏覽器與 node 共用。
   所有報表由原始資料即時計算，不儲存衍生值（§4.3）。缺資料一律回 null＋原因，不補 0。 */
(function (root) {
  'use strict';
  const VAL_KINDS = ['invest', 'property', 'other_asset'];   // 需要 net_in、計算投資與資產損益（§3.4）
  const MAX_N = 600;

  function addMonths(m, k) {
    const [y, mo] = m.split('-').map(Number);
    const t = y * 12 + (mo - 1) + k;
    return Math.floor(t / 12) + '-' + String(t % 12 + 1).padStart(2, '0');
  }
  const prevMonth = m => addMonths(m, -1);

  // R6：週→月 = 每週 × 52 ÷ 12，四捨五入到元
  const weeklyToMonthly = w => Math.round(w * 52 / 12);

  function activeIn(acc, m) {
    if (acc.opened_month && m < acc.opened_month) return false;
    if (acc.archived_month && m >= acc.archived_month) return false;
    return true;
  }

  // §3.9：把固定項目展開成某月的 flows 草稿（不寫入，由使用者確認）
  function recurringFor(items, m) {
    return (items || []).filter(it => (!it.from_month || m >= it.from_month) && (!it.to_month || m <= it.to_month))
      .map(it => ({
        type: it.type, group: it.group, category: it.name, essential: it.type === 'expense' ? !!it.essential : undefined,
        amount: it.freq === 'weekly' ? weeklyToMonthly(it.amount) : it.amount,
        status: 'estimated', note: it.freq === 'weekly' ? '每週 ' + it.amount + ' × 52 ÷ 12' : '', recurring_id: it.id
      }));
  }

  function flowTotals(rec) {
    const fl = (rec && rec.flows) || [];
    let income = 0, regularIncome = 0, expense = 0, essential = 0, unclassified = false;
    for (const f of fl) {
      const a = Number(f.amount) || 0;
      if (f.type === 'income') { income += a; if (f.group !== '非經常') regularIncome += a; }
      else if (f.type === 'expense') {
        expense += a;
        if (f.essential === true) essential += a; else if (f.essential !== false) unclassified = true;
      }
    }
    return { income, regularIncome, expense, essential, unclassified, hasFlows: fl.length > 0 };
  }

  // 回傳某月某帳戶的月底餘額；未填 → null
  function bal(rec, id) {
    const b = rec && rec.balances && rec.balances[id];
    if (!b || b.status === 'missing' || b.balance === null || b.balance === undefined || b.balance === '') return null;
    return Number(b.balance);
  }

  function monthSummary(state, m) {
    const accounts = state.accounts || [], months = state.months || {};
    const rec = months[m], prev = months[prevMonth(m)];
    const allMonths = Object.keys(months).sort();
    const out = { month: m, warnings: [], valuationByAccount: {} };
    if (!rec) { out.status = 'empty'; return out; }

    const act = accounts.filter(a => activeIn(a, m));
    out.missingAccounts = act.filter(a => bal(rec, a.id) === null).map(a => a.id);
    out.complete = out.missingAccounts.length === 0;

    let assets = 0, liabilities = 0; const alloc = {};
    for (const a of act) {
      const v = bal(rec, a.id); if (v === null) continue;
      if (a.kind === 'liability') liabilities += v;
      else { assets += v; alloc[a.kind] = (alloc[a.kind] || 0) + v; if (v < 0) out.warnings.push({ code: 'negative_balance', account: a.id }); }
    }
    Object.assign(out, { assets, liabilities, nw: assets - liabilities });
    out.allocation = assets > 0 ? Object.fromEntries(Object.entries(alloc).map(([k, v]) => [k, v / assets])) : null;
    out.debtRatio = assets === 0 ? null : liabilities / assets;

    const t = flowTotals(rec);
    Object.assign(out, { income: t.income, regularIncome: t.regularIncome, expense: t.expense, surplus: t.income - t.expense });
    out.savingsRate = t.regularIncome === 0 ? null : (t.regularIncome - t.expense) / t.regularIncome;

    // 緊急預備金（§4.2）
    let liquid = 0;
    for (const a of act) if (a.liquid && (a.kind === 'cash' || a.kind === 'invest')) { const v = bal(rec, a.id); if (v !== null) liquid += v; }
    const ess = [], tags = new Set();
    for (let k = 0; k < 3; k++) {
      const r = months[addMonths(m, -k)]; const ft = flowTotals(r);
      if (!r || !ft.hasFlows) { tags.add('資料不足'); continue; }
      if (ft.unclassified) { tags.add('暫估'); ess.push(ft.expense); } else ess.push(ft.essential);
    }
    const avg = ess.length ? ess.reduce((x, y) => x + y, 0) / ess.length : 0;
    out.emergencyMonths = ess.length && avg > 0 ? liquid / avg : null;
    out.emergencyTags = [...tags];

    // F3（§4.1）
    if (m === allMonths[0]) { out.status = 'base'; return out; }
    if (!prev) { out.status = 'no_prev'; return out; }
    if (!out.complete) { out.status = 'incomplete'; return out; }
    const prevAct = accounts.filter(a => activeIn(a, prevMonth(m)));
    if (prevAct.some(a => bal(prev, a.id) === null)) { out.status = 'prev_incomplete'; return out; }
    const ps = monthSummary(state, prevMonth(m));
    let val = 0;
    for (const a of act) {
      if (!VAL_KINDS.includes(a.kind) || !activeIn(a, prevMonth(m))) continue;   // 新帳戶當月視為基準（§3.7）
      const b = rec.balances[a.id];
      const v = bal(rec, a.id) - bal(prev, a.id) - (Number(b && b.net_in) || 0);
      out.valuationByAccount[a.id] = v; val += v;
    }
    out.valuation = val;
    out.dNW = out.nw - ps.nw;
    out.residual = out.dNW - out.surplus - val;
    out.residualFlag = Math.abs(out.residual) > Math.max(1000, out.income * 0.02);   // R1
    out.status = 'ok';
    return out;
  }

  // §5.1 目標試算：月底投入，逐月迭代
  function projectGoal(V0, P, annual, target) {
    if (V0 >= target) return { status: 'reached', n: 0 };
    const r = Math.pow(1 + annual, 1 / 12) - 1;
    let V = V0, last = V0;
    for (let n = 1; n <= MAX_N; n++) {
      last = V; V = V * (1 + r) + P;
      if (V >= target) return { status: 'month', n, value: V };
      if (V < 0) return { status: 'depleted', n, value: V };
    }
    const never = (P <= 0 && r <= 0) || V - last <= 0 || (r < 0 && P / -r < target);
    return { status: never ? 'impossible' : 'not_within', n: MAX_N, value: V };
  }
  const projectThree = (V0, P, base, target) => ({ zero: projectGoal(V0, P, 0, target), base: projectGoal(V0, P, base, target), stress: projectGoal(V0, P, -0.03, target) });

  // §5.3 停止工作：勾選帳戶合計 B，每月支出 E＋本金 D，不計報酬
  function stopWork(B, E, D) {
    const out = (E || 0) + (D || 0);
    if (out <= 0) return { status: 'never' };
    if (B <= 0) return { status: 'depleted', n: 0 };
    return { status: 'depleted', n: Math.ceil(B / out) };
  }

  const api = { addMonths, prevMonth, weeklyToMonthly, recurringFor, monthSummary, projectGoal, projectThree, stopWork, MAX_N };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.FinEngine = api;
})(typeof window !== 'undefined' ? window : this);
