/**
 * 近 4 季（或近 12 個月）現金股利與股息殖利率計算模組
 * - 季配息：往前取最近 4 季除息金額加總
 * - 半年配：往前取最近 2 次除息金額加總
 * - 年配息：往前取最近 1 次除息金額
 * - 不配息 / 累計型：0
 */

export const DIVIDEND_BASELINES = {
  '006208': {
    freqLabel: '半年配',
    periods: 2,
    payouts: [
      { exDate: '2026-07-16', amount: 4.75 },
      { exDate: '2026-11-17', amount: 3.88 },
    ],
  },
  '00878': {
    freqLabel: '季配',
    periods: 4,
    payouts: [
      { exDate: '2026-02-26', amount: 0.42 },
      { exDate: '2026-05-19', amount: 0.66 },
      { exDate: '2026-08-18', amount: 1.01 },
      { exDate: '2026-11-17', amount: 1.25 },
    ],
  },
  '00919': {
    freqLabel: '季配',
    periods: 4,
    payouts: [
      { exDate: '2026-03-17', amount: 0.78 },
      { exDate: '2026-06-16', amount: 1.00 },
      { exDate: '2026-09-16', amount: 1.10 },
      { exDate: '2026-12-16', amount: 1.25 },
    ],
  },
  '00924': {
    freqLabel: '不配息',
    periods: 0,
    payouts: [],
  },
  '00935': {
    freqLabel: '半年配',
    periods: 2,
    payouts: [
      { exDate: '2026-03-17', amount: 1.20 },
      { exDate: '2026-09-16', amount: 1.83 },
    ],
  },
  '00981A': {
    freqLabel: '季配',
    periods: 4,
    payouts: [
      { exDate: '2026-03-17', amount: 0.41 },
      { exDate: '2026-06-16', amount: 0.63 },
      { exDate: '2026-09-16', amount: 0.63 },
      { exDate: '2026-12-16', amount: 0.47 },
    ],
  },
  '00985A': {
    freqLabel: '不配息',
    periods: 0,
    payouts: [],
  },
  '2330': {
    freqLabel: '季配',
    periods: 4,
    payouts: [
      { exDate: '2026-03-17', amount: 6.00 },
      { exDate: '2026-06-11', amount: 6.00 },
      { exDate: '2026-09-16', amount: 7.00 },
      { exDate: '2026-12-10', amount: 7.00 },
    ],
  },
  '2480': {
    freqLabel: '年配',
    periods: 1,
    payouts: [
      { exDate: '2026-06-16', amount: 7.80 },
    ],
  },
  '00713': {
    freqLabel: '季配',
    periods: 4,
    payouts: [
      { exDate: '2026-03-20', amount: 0.78 },
      { exDate: '2026-06-22', amount: 1.00 },
      { exDate: '2026-09-21', amount: 1.25 },
      { exDate: '2026-12-21', amount: 1.25 },
    ],
  },
  '00982A': {
    freqLabel: '季配',
    periods: 4,
    payouts: [
      { exDate: '2026-02-26', amount: 0.377 },
      { exDate: '2026-05-19', amount: 0.64 },
      { exDate: '2026-08-18', amount: 0.64 },
      { exDate: '2026-11-17', amount: 0.78 },
    ],
  },
  '1519': {
    freqLabel: '年配',
    periods: 1,
    payouts: [
      { exDate: '2026-08-05', amount: 11.00 },
    ],
  },
};

export function computeHoldingDividend(holding, code, liveQuote) {
  const isFund = (holding.account || '').includes('基金') || (holding.tradeType || '').includes('基金');
  if (isFund) {
    return {
      freqLabel: '不配息',
      periods: 0,
      dps: 0,
      annualDividend: 0,
      yieldOnMarket: 0,
      yieldOnCost: 0,
      detailText: '累計型基金（不配現金息）',
    };
  }

  const base = code ? DIVIDEND_BASELINES[code] : null;
  const payoutMap = new Map();

  if (base && Array.isArray(base.payouts)) {
    for (const p of base.payouts) {
      payoutMap.set(p.exDate, p.amount);
    }
  }

  // 若即時端點有抓到更新的除息紀錄，以較新的除息月份合併去重
  if (liveQuote && Array.isArray(liveQuote.dividends)) {
    for (const d of liveQuote.dividends) {
      if (!d || !d.exDate || !(d.amount > 0)) continue;
      const ym = d.exDate.slice(0, 7);
      const existsSameMonth = Array.from(payoutMap.keys()).some((k) => k.slice(0, 7) === ym);
      if (!existsSameMonth) {
        payoutMap.set(d.exDate, Number(d.amount));
      }
    }
  }

  const freqLabel = base ? base.freqLabel : (payoutMap.size >= 3 ? '季配' : payoutMap.size === 2 ? '半年配' : payoutMap.size === 1 ? '年配' : '無配息紀錄');
  const periods = base ? base.periods : Math.min(4, payoutMap.size);

  if (periods === 0 || payoutMap.size === 0) {
    return {
      freqLabel,
      periods: 0,
      dps: 0,
      annualDividend: 0,
      yieldOnMarket: 0,
      yieldOnCost: 0,
      detailText: freqLabel === '不配息' ? '不配息（資本利得累積）' : '尚無近一年除息資料',
    };
  }

  const sorted = Array.from(payoutMap.entries())
    .map(([exDate, amount]) => ({ exDate, amount }))
    .sort((a, b) => a.exDate.localeCompare(b.exDate));

  const recent = sorted.slice(-periods);
  const dps = Number(recent.reduce((s, p) => s + p.amount, 0).toFixed(4));
  const annualDividend = Math.round(holding.shares * dps);
  const yieldOnMarket = holding.marketPrice > 0 ? Number(((dps / holding.marketPrice) * 100).toFixed(2)) : 0;
  const yieldOnCost = holding.cost > 0 ? Number(((annualDividend / holding.cost) * 100).toFixed(2)) : 0;
  const detailText = `${freqLabel}近${recent.length}次：` + recent.map((p) => `${p.exDate}: $${p.amount}`).join(' | ');

  return {
    freqLabel,
    periods: recent.length,
    dps,
    annualDividend,
    yieldOnMarket,
    yieldOnCost,
    detailText,
  };
}
