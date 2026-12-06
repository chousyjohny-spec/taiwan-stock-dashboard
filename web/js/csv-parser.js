/**
 * 瀏覽器端券商 CSV 解析與 UTF-8 BOM 匯出模組
 * 兼容 UTF-8（含 BOM）與 Big5 編碼、千分位逗號、% 符號與檔尾合計列
 */

export async function decodeCsvFile(file) {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let text = '';

  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    text = new TextDecoder('utf-8').decode(bytes.subarray(3));
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      text = new TextDecoder('big5').decode(bytes);
    }
  }

  if (text.includes('\uFFFD') || (!text.includes('股票') && !text.includes('名稱') && !text.includes('股數'))) {
    try {
      const big5Text = new TextDecoder('big5').decode(bytes);
      if (big5Text.includes('股票') || big5Text.includes('名稱') || big5Text.includes('股數')) {
        text = big5Text;
      }
    } catch {
      // Ignore if Big5 is unavailable
    }
  }

  return text.replace(/^\uFEFF/, '');
}

function parseCsvGrid(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

function parseNum(raw) {
  if (raw === null || raw === undefined) return 0;
  const cleaned = String(raw).trim().replace(/,/g, '').replace(/\s+/g, '');
  if (!cleaned || cleaned === '-') return 0;
  if (cleaned.endsWith('%')) {
    const val = Number.parseFloat(cleaned.slice(0, -1));
    return Number.isFinite(val) ? Number(val.toFixed(4)) : 0;
  }
  const val = Number.parseFloat(cleaned);
  return Number.isFinite(val) ? val : 0;
}

function extractSnapshotTime(fileName, lastModifiedMs) {
  const m14 = fileName.match(/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/);
  if (m14) {
    const [, y, m, d, hh, mm, ss] = m14;
    return {
      iso: `${y}-${m}-${d}T${hh}:${mm}:${ss}+08:00`,
      label: `${y}-${m}-${d} ${hh}:${mm}`,
    };
  }
  const m8 = fileName.match(/(\d{4})[-_]?(\d{2})[-_]?(\d{2})/);
  if (m8) {
    const [, y, m, d] = m8;
    return {
      iso: `${y}-${m}-${d}T00:00:00+08:00`,
      label: `${y}-${m}-${d}`,
    };
  }
  const dt = lastModifiedMs ? new Date(lastModifiedMs) : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const y = dt.getFullYear();
  const m = pad(dt.getMonth() + 1);
  const d = pad(dt.getDate());
  const hh = pad(dt.getHours());
  const mm = pad(dt.getMinutes());
  const ss = pad(dt.getSeconds());
  return {
    iso: `${y}-${m}-${d}T${hh}:${mm}:${ss}+08:00`,
    label: `${y}-${m}-${d} ${hh}:${mm}`,
  };
}

function findHeaderIndex(headers, candidates, fallbackIdx) {
  for (const cand of candidates) {
    const idx = headers.findIndex((h) => h.includes(cand));
    if (idx !== -1) return idx;
  }
  return fallbackIdx;
}

function inferAccount(fileName, explicitAccount) {
  if (explicitAccount && explicitAccount.trim()) return explicitAccount.trim();
  if (/鉅亨|基金|anue/i.test(fileName || '')) return '鉅亨買基金';
  if (/元大|yuanta/i.test(fileName || '')) return '元大證券';
  if (/凱基|kgi/i.test(fileName || '')) return '凱基證券';
  return '證券台股';
}

export function parseBrokerCsvText(csvText, fileName, lastModifiedMs) {
  const grid = parseCsvGrid(csvText);
  if (grid.length < 2) {
    throw new Error(`CSV 內容不足：${fileName}`);
  }

  let headerRowIdx = grid.findIndex(
    (r) => r.some((c) => c.includes('股票') || c.includes('名稱') || c.includes('股名')) &&
           r.some((c) => c.includes('股數') || c.includes('現值') || c.includes('市價'))
  );
  if (headerRowIdx === -1) headerRowIdx = 0;

  const headers = grid[headerRowIdx];
  const col = {
    name: findHeaderIndex(headers, ['股票名稱', '標的名稱', '股名', '商品名稱'], 0),
    shares: findHeaderIndex(headers, ['股數', '庫存股數', '持有股數'], 1),
    totalPnL: findHeaderIndex(headers, ['總損益'], 2),
    tradeType: findHeaderIndex(headers, ['交易別', '交易種類'], 3),
    avgPrice: findHeaderIndex(headers, ['成交均價', '平均成本', '成本均價'], 4),
    marketPrice: findHeaderIndex(headers, ['市價', '現價', '收盤價'], 5),
    marketValue: findHeaderIndex(headers, ['現值', '預估現值', '市值'], 6),
    cost: findHeaderIndex(headers, ['付出成本', '總成本', '投資成本', '成本'], 7),
    estPnL: findHeaderIndex(headers, ['預估損益', '未實現損益', '損益'], 8),
    returnRate: findHeaderIndex(headers, ['報酬率', '獲利率', '損益率'], 9),
    currency: findHeaderIndex(headers, ['幣別'], 10),
    account: findHeaderIndex(headers, ['帳戶別', '帳戶', '券商'], -1),
    code: findHeaderIndex(headers, ['股票代碼', '股票代號', '證券代號', '代號', '代碼'], -1),
  };

  const holdings = [];
  const rawSummary = {};

  for (let i = headerRowIdx + 1; i < grid.length; i++) {
    const r = grid[i];
    const first = (r[0] || '').trim();
    if (!first) continue;

    const isFooter =
      first.startsWith('總') ||
      first.startsWith('合計') ||
      first.startsWith('總計') ||
      r.length < 6;

    if (isFooter) {
      for (let j = 0; j + 1 < r.length; j += 2) {
        const k = (r[j] || '').trim();
        const v = (r[j + 1] || '').trim();
        if (k) rawSummary[k] = parseNum(v);
      }
      continue;
    }

    const name = (r[col.name] || '').trim();
    if (!name) continue;

    const shares = parseNum(r[col.shares]);
    const cost = parseNum(r[col.cost]);
    const marketValue = parseNum(r[col.marketValue]);
    const estPnL = col.estPnL < r.length ? parseNum(r[col.estPnL]) : marketValue - cost;
    const totalPnL = col.totalPnL < r.length ? parseNum(r[col.totalPnL]) : estPnL;
    let returnRate = col.returnRate < r.length ? parseNum(r[col.returnRate]) : 0;
    if (returnRate === 0 && cost > 0 && estPnL !== 0) {
      returnRate = Number(((estPnL / cost) * 100).toFixed(2));
    }

    const explicitAcct = col.account !== -1 && col.account < r.length ? r[col.account] : '';
    const explicitCode = col.code !== -1 && col.code < r.length ? (r[col.code] || '').trim() : '';
    holdings.push({
      code: explicitCode,
      name,
      shares,
      totalPnL,
      tradeType: (r[col.tradeType] || '現股').trim(),
      avgPrice: parseNum(r[col.avgPrice]),
      marketPrice: parseNum(r[col.marketPrice]),
      marketValue,
      cost,
      estPnL,
      returnRate,
      currency: (r[col.currency] || '台幣').trim(),
      account: inferAccount(fileName, explicitAcct),
    });
  }

  const calcCost = holdings.reduce((s, h) => s + h.cost, 0);
  const calcVal = holdings.reduce((s, h) => s + h.marketValue, 0);
  const calcPnL = holdings.reduce((s, h) => s + h.estPnL, 0);

  const totalCost = rawSummary['總成本'] ?? calcCost;
  const totalMarketValue = rawSummary['總預估現值'] ?? calcVal;
  const totalPnL = rawSummary['總預估損益'] ?? calcPnL;
  const totalReturnRate =
    rawSummary['總報酬率'] ??
    (totalCost > 0 ? Number(((totalPnL / totalCost) * 100).toFixed(2)) : 0);

  const { iso, label } = extractSnapshotTime(fileName, lastModifiedMs);
  const account = holdings[0]?.account || inferAccount(fileName, '');

  return {
    id: fileName,
    fileName,
    account,
    snapshotTime: iso,
    dateLabel: label,
    holdings,
    summary: {
      totalMarketValue,
      totalCost,
      totalPnL,
      totalReturnRate,
      marginCash: rawSummary['總融資現金'] ?? 0,
      interest: rawSummary['總利息'] ?? 0,
    },
  };
}

export function exportSnapshotCsvBom(snapshot) {
  const headers = ['股票名稱', '股數', '總損益', '交易別', '成交均價', '市價', '現值', '付出成本', '預估損益', '報酬率', '幣別'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;

  const lines = [headers.join(',')];
  for (const h of snapshot.holdings) {
    lines.push([
      esc(h.name),
      esc(h.shares),
      esc(h.totalPnL),
      esc(h.tradeType),
      esc(h.avgPrice),
      esc(h.marketPrice),
      esc(h.marketValue),
      esc(h.cost),
      esc(h.estPnL),
      esc(`${h.returnRate}%`),
      esc(h.currency),
    ].join(','));
  }

  lines.push(`總預估損益,${esc(snapshot.summary.totalPnL)},總報酬率,${esc(`${snapshot.summary.totalReturnRate}%`)}`);
  lines.push(`總預估現值,${esc(snapshot.summary.totalMarketValue)},總成本,${esc(snapshot.summary.totalCost)}`);

  // UTF-8 BOM
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = snapshot.fileName || `portfolio_${snapshot.dateLabel}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
