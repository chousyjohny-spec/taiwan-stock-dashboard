import { decryptPortfolio } from './crypto.js';
import { decodeCsvFile, parseBrokerCsvText, exportSnapshotCsvBom } from './csv-parser.js';
import { computeHoldingDividend } from './dividends.js';
import {
  destroyAllCharts,
  renderAllocationChart,
  renderPerformanceBarChart,
  renderHistoryChart,
  renderStockHistoryChart,
} from './charts.js';

const STORAGE_PWD_KEY = 'tw_portfolio_pwd_v1';
const ENC_DATA_URL = './data/portfolio.enc.json';

const STOCK_NAME_TO_CODE = {
  '富邦台50': '006208',
  '國泰永續高股息': '00878',
  '群益台灣精選高息': '00919',
  '復華S&P500成長': '00924',
  '野村臺灣新科技50': '00935',
  '主動統一台股增長': '00981A',
  '主動野村台灣50': '00985A',
  '台積電': '2330',
  '敦陽科': '2480',
  '元大台灣高息低波': '00713',
  '主動群益台灣強棒': '00982A',
  '華城': '1519',
};

const state = {
  mode: 'locked', // 'locked' | 'cloud' | 'offline'
  password: '',
  encMeta: null,
  updatedAt: null,
  syncWebhookUrl: '',
  snapshots: [],
  selectedAccount: 'all', // 'all' | '證券台股' | '鉅亨買基金' | ...
  selectedIndex: 0,
  activeTab: 'overview',
  privacyMask: false,
  priceMode: 'live',     // 'live' | 'csv'
  autoQuoteEnabled: true,
  liveQuotes: {},        // code or name -> { code, name, price, prevClose, changePct, time, isRealtime, source }
  quotesUpdatedAt: null,
  quotesSource: '',
  quoteTimer: null,
  barMode: 'pnl',        // 'pnl' | 'return'
  lineMode: 'valueCost', // 'valueCost' | 'pnl' | 'return'
  holdingsSearch: '',
  holdingsFilter: 'all', // 'all' | 'gain' | 'loss'
  sortKey: 'marketValue',
  sortAsc: false,
  selectedStock: '',
  pollTimer: null,
};

const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtMoney(val, showSign = false) {
  if (state.privacyMask) return '••••••';
  const n = Math.round(Number(val) || 0);
  const absStr = Math.abs(n).toLocaleString('zh-TW');
  if (n < 0) return `-NT$ ${absStr}`;
  if (showSign && n > 0) return `+NT$ ${absStr}`;
  return `NT$ ${absStr}`;
}

function fmtNum(val, digits = 0, showSign = false) {
  const n = Number(val) || 0;
  const formatted = Math.abs(n).toLocaleString('zh-TW', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  if (n < 0) return `-${formatted}`;
  if (showSign && n > 0) return `+${formatted}`;
  return formatted;
}

function fmtShares(val, showSign = false) {
  const n = Number(val) || 0;
  const maxFrac = Number.isInteger(n) ? 0 : 3;
  const formatted = Math.abs(n).toLocaleString('zh-TW', {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxFrac,
  });
  if (n < 0) return `-${formatted}`;
  if (showSign && n > 0) return `+${formatted}`;
  return formatted;
}

function fmtPct(val, showSign = false) {
  const n = Number(val) || 0;
  const absStr = Math.abs(n).toFixed(2);
  if (n < 0) return `-${absStr}%`;
  if (showSign && n > 0) return `+${absStr}%`;
  return `${absStr}%`;
}

function signClass(val) {
  const n = Number(val) || 0;
  if (n > 0) return 'up';
  if (n < 0) return 'down';
  return '';
}

function showBanner(msg, isError = false) {
  const el = $('sync-banner');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.classList.remove('hidden');
}

function hideBanner() {
  $('sync-banner').classList.add('hidden');
}

function isTaiwanTradingHours() {
  const now = new Date();
  const tw = new Date(now.getTime() + 8 * 3600 * 1000);
  const day = tw.getUTCDay(); // 1-5 = Mon-Fri
  if (day === 0 || day === 6) return false;
  const mins = tw.getUTCHours() * 60 + tw.getUTCMinutes();
  return mins >= 8 * 60 + 55 && mins <= 13 * 60 + 40;
}

function resolveStockCode(holding) {
  if (!holding) return '';
  if (holding.code && String(holding.code).trim()) return String(holding.code).trim();
  if (STOCK_NAME_TO_CODE[holding.name]) return STOCK_NAME_TO_CODE[holding.name];
  if (state.liveQuotes[holding.name]?.code) return state.liveQuotes[holding.name].code;
  return '';
}

function lookupQuoteForHolding(holding) {
  const code = resolveStockCode(holding);
  if (code && state.liveQuotes[code]) return state.liveQuotes[code];
  if (state.liveQuotes[holding.name]) return state.liveQuotes[holding.name];
  return null;
}

function aggregateHoldings(holdings) {
  const map = new Map();
  for (const h of holdings || []) {
    const code = resolveStockCode(h);
    const key = code || h.name;
    let grp = map.get(key);
    if (!grp) {
      grp = {
        ...h,
        code,
        accounts: [],
        lotCount: 0,
        shares: 0,
        marketValue: 0,
        cost: 0,
        estPnL: 0,
        totalPnL: 0,
        annualDividend: 0,
        _refPrice: Number(h.marketPrice) || 0,
        _maxValForPrice: -1,
      };
      map.set(key, grp);
    }
    const acct = h.account || '證券台股';
    if (!grp.accounts.includes(acct)) grp.accounts.push(acct);
    grp.lotCount += 1;
    grp.shares += Number(h.shares) || 0;
    grp.marketValue += Number(h.marketValue) || 0;
    grp.cost += Number(h.cost) || 0;
    grp.estPnL += Number(h.estPnL) || 0;
    grp.totalPnL += Number(h.totalPnL ?? h.estPnL) || 0;
    grp.annualDividend += Number(h.annualDividend) || 0;

    if ((Number(h.marketValue) || 0) >= grp._maxValForPrice && Number(h.marketPrice) > 0) {
      grp._maxValForPrice = Number(h.marketValue) || 0;
      grp._refPrice = Number(h.marketPrice);
      if (h.quoteSource) grp.quoteSource = h.quoteSource;
      if (h.dayChangePct !== undefined && h.dayChangePct !== null) grp.dayChangePct = h.dayChangePct;
    }
    if (!grp.dps && h.dps > 0) {
      grp.dps = h.dps;
      grp.freqLabel = h.freqLabel;
      grp.divDetailText = h.divDetailText;
    }
  }

  return Array.from(map.values()).map((g) => {
    const returnRate = g.cost > 0 ? Number(((g.estPnL / g.cost) * 100).toFixed(2)) : 0;
    const avgPrice = g.shares > 0 ? g.cost / g.shares : g.avgPrice;
    const marketPrice = g._refPrice || (g.shares > 0 ? g.marketValue / g.shares : 0);
    const yieldOnMarket = g.marketValue > 0 ? Number(((g.annualDividend / g.marketValue) * 100).toFixed(2)) : 0;
    const yieldOnCost = g.cost > 0 ? Number(((g.annualDividend / g.cost) * 100).toFixed(2)) : 0;
    return {
      ...g,
      account: g.accounts.join(' + '),
      avgPrice,
      marketPrice,
      returnRate,
      yieldOnMarket,
      yieldOnCost,
    };
  });
}

function renderCodeCell(code) {
  return code
    ? `<span class="code-badge">${esc(code)}</span>`
    : `<span class="code-empty">-</span>`;
}

function renderAccountBadges(h) {
  const list = Array.isArray(h.accounts) && h.accounts.length > 0
    ? h.accounts
    : [h.account || '證券台股'];
  return `<div class="acct-badges">${list.map((a) => `<span class="badge badge-hold">${esc(a)}</span>`).join('')}</div>`;
}

function inferAccount(snap) {
  if (snap.account) return snap.account;
  if (/鉅亨|基金|anue/i.test(snap.fileName || '')) return '鉅亨買基金';
  if (/元大|yuanta/i.test(snap.fileName || '')) return '元大證券';
  if (/凱基|kgi/i.test(snap.fileName || '')) return '凱基證券';
  return '證券台股';
}

function getDistinctAccounts() {
  const set = new Set();
  for (const s of state.snapshots) {
    set.add(inferAccount(s));
  }
  return Array.from(set);
}

function getAccountScopedSnapshots() {
  const cleaned = state.snapshots
    .filter((s) => !(s.fileName || '').includes('的副本'))
    .map((s) => {
      const acct = inferAccount(s);
      return {
        ...s,
        account: acct,
        holdings: (s.holdings || []).map((h) => ({
          ...h,
          account: h.account || acct,
          code: resolveStockCode(h),
        })),
      };
    });

  if (state.selectedAccount !== 'all') {
    return cleaned.filter((s) => s.account === state.selectedAccount);
  }

  // 「全部帳戶合併」：按時間順序推進，每個時間點彙整各帳戶當下最新已知快照
  const byTime = [...cleaned].sort((a, b) => {
    const tA = new Date(a.snapshotTime).getTime() || 0;
    const tB = new Date(b.snapshotTime).getTime() || 0;
    return tA !== tB ? tA - tB : (a.fileName || '').localeCompare(b.fileName || '');
  });

  const latestPerAcct = new Map();
  const combinedTimeline = [];

  for (const s of byTime) {
    latestPerAcct.set(s.account, s);
    const activeSnaps = Array.from(latestPerAcct.values());
    const mergedHoldings = activeSnaps.flatMap((x) => x.holdings);
    const totalMarketValue = mergedHoldings.reduce((sum, h) => sum + h.marketValue, 0);
    const totalCost = mergedHoldings.reduce((sum, h) => sum + h.cost, 0);
    const totalPnL = mergedHoldings.reduce((sum, h) => sum + h.estPnL, 0);
    const totalReturnRate = totalCost > 0 ? Number(((totalPnL / totalCost) * 100).toFixed(2)) : 0;

    combinedTimeline.push({
      id: `combined_${s.snapshotTime}`,
      fileName: activeSnaps.map((x) => x.fileName).join(' + '),
      account: '全部帳戶合併',
      snapshotTime: s.snapshotTime,
      dateLabel: activeSnaps.length > 1
        ? `${s.dateLabel} (全${activeSnaps.length}帳戶)`
        : `${s.dateLabel} (${s.account})`,
      holdings: mergedHoldings,
      summary: {
        totalMarketValue,
        totalCost,
        totalPnL,
        totalReturnRate,
        marginCash: activeSnaps.reduce((sum, x) => sum + (x.summary?.marginCash || 0), 0),
        interest: activeSnaps.reduce((sum, x) => sum + (x.summary?.interest || 0), 0),
      },
    });
  }
  return combinedTimeline;
}

function applyLiveQuotesToSnapshot(snap, isLatestFlag) {
  if (!snap) return null;
  const useLive = state.priceMode === 'live' && isLatestFlag && Object.keys(state.liveQuotes).length > 0;

  let matched = 0;
  const updatedHoldings = snap.holdings.map((h) => {
    const code = resolveStockCode(h);
    const q = lookupQuoteForHolding(h);
    let nextH = { ...h, code, dayChangePct: null };

    if (useLive && q && q.price > 0) {
      matched++;
      const marketPrice = Number(q.price);
      const marketValue = Math.round(h.shares * marketPrice);
      const estPnL = marketValue - h.cost;
      const returnRate = h.cost > 0 ? Number(((estPnL / h.cost) * 100).toFixed(2)) : 0;
      nextH = {
        ...nextH,
        marketPrice,
        marketValue,
        estPnL,
        totalPnL: estPnL,
        returnRate,
        dayChangePct: q.changePct ?? null,
        quoteSource: q.source || '',
      };
    }

    const divInfo = computeHoldingDividend(nextH, code, q);
    return {
      ...nextH,
      freqLabel: divInfo.freqLabel,
      dps: divInfo.dps,
      annualDividend: divInfo.annualDividend,
      yieldOnMarket: divInfo.yieldOnMarket,
      yieldOnCost: divInfo.yieldOnCost,
      divDetailText: divInfo.detailText,
    };
  });

  const totalMarketValue = updatedHoldings.reduce((s, h) => s + h.marketValue, 0);
  const totalCost = updatedHoldings.reduce((s, h) => s + h.cost, 0);
  const totalPnL = updatedHoldings.reduce((s, h) => s + h.estPnL, 0);
  const totalReturnRate = totalCost > 0 ? Number(((totalPnL / totalCost) * 100).toFixed(2)) : 0;
  const totalAnnualDividend = updatedHoldings.reduce((s, h) => s + (h.annualDividend || 0), 0);
  const portfolioYieldMarket = totalMarketValue > 0 ? Number(((totalAnnualDividend / totalMarketValue) * 100).toFixed(2)) : 0;
  const portfolioYieldCost = totalCost > 0 ? Number(((totalAnnualDividend / totalCost) * 100).toFixed(2)) : 0;

  return {
    ...snap,
    isLiveApplied: useLive && matched > 0,
    holdings: updatedHoldings,
    summary: {
      ...snap.summary,
      totalMarketValue,
      totalCost,
      totalPnL,
      totalReturnRate,
      totalAnnualDividend,
      portfolioYieldMarket,
      portfolioYieldCost,
    },
  };
}

function getEffectiveSnapshots() {
  const scoped = getAccountScopedSnapshots();
  return scoped.map((s, idx) => {
    if (idx !== scoped.length - 1 || state.priceMode !== 'live') return s;
    return applyLiveQuotesToSnapshot(s, true);
  });
}

async function fetchEncryptedJson() {
  const resp = await fetch(`${ENC_DATA_URL}?t=${Date.now()}`, { cache: 'no-store' });
  if (!resp.ok) throw new Error(`讀取加密檔案失敗 (${resp.status})`);
  return resp.json();
}

async function initLockScreen() {
  try {
    const enc = await fetchEncryptedJson();
    state.encMeta = enc;
    if (enc.empty) {
      $('enc-status-box').textContent = '狀態：等待首次雲端同步（目前為安全空殼，可使用下方本機載入 CSV 預覽）。';
    } else {
      const updated = enc.updatedAt ? new Date(enc.updatedAt).toLocaleString('zh-TW') : '-';
      const cnt = enc.snapshotCount ?? '?';
      $('enc-status-box').textContent = `狀態：已就緒・加密快照 ${cnt} 期（最後更新 ${updated}）`;
    }

    const savedPwd = localStorage.getItem(STORAGE_PWD_KEY);
    if (savedPwd && !enc.empty) {
      $('password-input').value = savedPwd;
      $('remember-device').checked = true;
      await attemptUnlock(savedPwd, true);
    }
  } catch (err) {
    $('enc-status-box').textContent = `狀態：無法讀取雲端資料（${err.message}），可直接載入本機 CSV 預覽。`;
  }
}

async function attemptUnlock(password, remember) {
  const errEl = $('unlock-error');
  errEl.classList.add('hidden');
  $('btn-unlock').disabled = true;
  $('btn-unlock').textContent = '解密中…';

  try {
    const enc = await fetchEncryptedJson();
    const decrypted = await decryptPortfolio(enc, password);
    if (!Array.isArray(decrypted.snapshots)) {
      decrypted.snapshots = [];
    }

    state.mode = 'cloud';
    state.password = password;
    state.updatedAt = decrypted.updatedAt || enc.updatedAt;
    state.syncWebhookUrl = decrypted.syncWebhookUrl || '';
    state.snapshots = decrypted.snapshots;
    state.liveQuotes = decrypted.latestQuotes || {};
    state.quotesUpdatedAt = decrypted.quotesUpdatedAt || null;
    state.quotesSource = Object.keys(state.liveQuotes).length > 0 ? 'ENCRYPTED_CACHE' : '';
    state.selectedAccount = 'all';
    state.selectedIndex = Math.max(0, getAccountScopedSnapshots().length - 1);

    if (remember) {
      localStorage.setItem(STORAGE_PWD_KEY, password);
    } else {
      localStorage.removeItem(STORAGE_PWD_KEY);
    }

    enterDashboard();
    if (state.syncWebhookUrl) {
      refreshLiveQuotes(true);
      startQuoteAutoRefresh();
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
    localStorage.removeItem(STORAGE_PWD_KEY);
  } finally {
    $('btn-unlock').disabled = false;
    $('btn-unlock').textContent = '🔓 解鎖終端';
  }
}

function enterDashboard() {
  $('lock-screen').classList.add('hidden');
  $('dashboard-view').classList.remove('hidden');
  renderAll();
}

function lockTerminal() {
  stopPolling();
  stopQuoteAutoRefresh();
  destroyAllCharts();
  localStorage.removeItem(STORAGE_PWD_KEY);
  state.mode = 'locked';
  state.password = '';
  state.snapshots = [];
  state.liveQuotes = {};
  state.quotesUpdatedAt = null;
  state.syncWebhookUrl = '';
  $('password-input').value = '';
  $('remember-device').checked = false;
  hideBanner();
  $('dashboard-view').classList.add('hidden');
  $('lock-screen').classList.remove('hidden');
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function stopQuoteAutoRefresh() {
  if (state.quoteTimer) {
    clearInterval(state.quoteTimer);
    state.quoteTimer = null;
  }
}

function startQuoteAutoRefresh() {
  stopQuoteAutoRefresh();
  state.quoteTimer = setInterval(() => {
    if (!state.autoQuoteEnabled || state.mode !== 'cloud' || !state.syncWebhookUrl) return;
    if (isTaiwanTradingHours()) {
      refreshLiveQuotes(true);
    }
  }, 60000);
}

async function refreshLiveQuotes(silent = false) {
  if (!state.syncWebhookUrl) {
    if (!silent) showBanner('尚未設定雲端 Webhook，無法抓取即時股價。', true);
    return;
  }

  const latestAll = getAccountScopedSnapshots();
  const latestSnap = latestAll[latestAll.length - 1];
  if (!latestSnap || latestSnap.holdings.length === 0) return;

  const codes = [];
  const names = [];
  for (const h of latestSnap.holdings) {
    const mapped = STOCK_NAME_TO_CODE[h.name];
    if (mapped) codes.push(mapped);
    else names.push(h.name);
  }

  const btn = $('btn-refresh-quotes');
  btn.disabled = true;
  if (!silent) showBanner('正在抓取台股最新市價（TWSE / Yahoo / OpenAPI）…');

  try {
    const sep = state.syncWebhookUrl.includes('?') ? '&' : '?';
    const url = `${state.syncWebhookUrl}${sep}action=quotes&codes=${encodeURIComponent(codes.join(','))}&names=${encodeURIComponent(names.join(','))}`;
    const resp = await fetch(url, { method: 'GET' });
    const res = await resp.json();
    if (!res.ok) throw new Error(res.error || '報價端點回傳失敗');

    if (res.quotes && Object.keys(res.quotes).length > 0) {
      state.liveQuotes = { ...state.liveQuotes, ...res.quotes };
      state.quotesUpdatedAt = res.fetchedAt || new Date().toISOString();
      state.quotesSource = res.source || 'LIVE';
      renderAll();
      if (!silent) {
        showBanner(`📈 已更新最新股價（來源：${state.quotesSource}，共 ${Object.keys(res.quotes).length} 檔）。`);
      }
    } else if (!silent) {
      showBanner('目前無法取得新報價，維持既有價格顯示。', true);
    }
  } catch (err) {
    if (!silent) showBanner(`更新股價失敗：${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
}

async function triggerCloudSync() {
  if (!state.syncWebhookUrl) {
    showBanner('尚未設定雲端同步端點（SYNC_WEBHOOK_URL），請先依 README 完成 GitHub Secret 與 Apps Script 部署。', true);
    return;
  }

  const btn = $('btn-cloud-sync');
  btn.disabled = true;
  showBanner('正在呼叫 Google Apps Script 檢查雲端硬碟新 CSV…');

  try {
    const resp = await fetch(state.syncWebhookUrl, { method: 'GET' });
    const res = await resp.json();

    if (!res.ok) {
      throw new Error(res.error || 'Apps Script 回傳失敗');
    }

    if (!res.dispatched) {
      showBanner('雲端硬碟目前沒有新的 CSV 檔案（資料已是最新）。');
      btn.disabled = false;
      return;
    }

    showBanner(`已偵測到 ${res.fileCount} 份新 CSV（${res.batchCount} 批），GitHub Actions 正在加密並更新網頁，每 5 秒自動檢查…`);
    const prevUpdatedAt = state.updatedAt;
    let attempts = 0;
    const maxAttempts = 36;

    stopPolling();
    state.pollTimer = setInterval(async () => {
      attempts++;
      try {
        const enc = await fetchEncryptedJson();
        if (enc.updatedAt && enc.updatedAt !== prevUpdatedAt && !enc.empty) {
          stopPolling();
          const decrypted = await decryptPortfolio(enc, state.password);
          state.updatedAt = decrypted.updatedAt || enc.updatedAt;
          state.syncWebhookUrl = decrypted.syncWebhookUrl || state.syncWebhookUrl;
          state.snapshots = decrypted.snapshots || [];
          if (decrypted.latestQuotes) {
            state.liveQuotes = { ...decrypted.latestQuotes, ...state.liveQuotes };
          }
          state.selectedIndex = Math.max(0, getAccountScopedSnapshots().length - 1);
          renderAll();
          refreshLiveQuotes(true);
          showBanner(`✅ 雲端同步完成！已載入最新快照（共 ${state.snapshots.length} 期）。`);
          btn.disabled = false;
          return;
        }
      } catch {
        // 繼續下一次輪詢
      }

      if (attempts >= maxAttempts) {
        stopPolling();
        showBanner('等待 GitHub Pages 更新逾時（超過 3 分鐘），請稍後手動重新整理頁面查看。', true);
        btn.disabled = false;
      }
    }, 5000);
  } catch (err) {
    showBanner(`同步失敗：${err.message}`, true);
    btn.disabled = false;
  }
}

async function handleLocalCsvFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  try {
    const map = new Map();
    for (const s of state.snapshots) {
      map.set(s.fileName || s.id, s);
    }

    for (const file of files) {
      const text = await decodeCsvFile(file);
      const parsed = parseBrokerCsvText(text, file.name, file.lastModified);
      map.set(parsed.fileName, parsed);
    }

    const merged = Array.from(map.values()).sort((a, b) => {
      const tA = new Date(a.snapshotTime).getTime() || 0;
      const tB = new Date(b.snapshotTime).getTime() || 0;
      return tA !== tB ? tA - tB : (a.fileName || '').localeCompare(b.fileName || '');
    });

    if (state.mode === 'locked') state.mode = 'offline';
    state.snapshots = merged;
    state.selectedIndex = Math.max(0, getAccountScopedSnapshots().length - 1);
    enterDashboard();
    showBanner(`📂 已載入 ${files.length} 份本機 CSV，目前共 ${merged.length} 期快照（僅於瀏覽器記憶體預覽）。`);
  } catch (err) {
    alert(`CSV 解析失敗：${err.message}`);
  }
}

function currentSnapshot() {
  const scoped = getAccountScopedSnapshots();
  if (scoped.length === 0) return null;
  const idx = Math.min(state.selectedIndex, scoped.length - 1);
  const base = scoped[idx] || scoped[scoped.length - 1];
  return applyLiveQuotesToSnapshot(base, idx === scoped.length - 1);
}

function renderAll() {
  const accounts = getDistinctAccounts();
  const acctSel = $('account-select');
  acctSel.innerHTML = `<option value="all" ${state.selectedAccount === 'all' ? 'selected' : ''}>全部帳戶合併 (${accounts.length}帳戶)</option>` +
    accounts.map((a) => `<option value="${esc(a)}" ${state.selectedAccount === a ? 'selected' : ''}>${esc(a)}</option>`).join('');

  const scoped = getAccountScopedSnapshots();
  if (state.selectedIndex >= scoped.length) {
    state.selectedIndex = Math.max(0, scoped.length - 1);
  }

  const snap = currentSnapshot();

  const modeLabel = state.mode === 'offline' ? '本機離線預覽模式' : '雲端 AES-256-GCM 加密模式';
  const quoteText = snap?.isLiveApplied && state.quotesUpdatedAt
    ? `・⚡ 最新股價 ${new Date(state.quotesUpdatedAt).toLocaleTimeString('zh-TW')}`
    : (state.updatedAt ? `・CSV 更新 ${new Date(state.updatedAt).toLocaleString('zh-TW')}` : '');
  $('sync-meta-line').textContent = `${modeLabel}${quoteText}`;

  const sel = $('snapshot-select');
  sel.innerHTML = '';
  if (scoped.length === 0) {
    const opt = document.createElement('option');
    opt.textContent = '尚無快照資料';
    sel.appendChild(opt);
  } else {
    for (let i = scoped.length - 1; i >= 0; i--) {
      const s = scoped[i];
      const opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = `${s.dateLabel} (${s.holdings.length}檔)`;
      if (i === state.selectedIndex) opt.selected = true;
      sel.appendChild(opt);
    }
  }

  $('btn-cloud-sync').classList.toggle('hidden', state.mode === 'offline');
  $('btn-refresh-quotes').classList.toggle('hidden', state.mode === 'offline');
  $('btn-export-csv').disabled = !snap;
  $('btn-privacy').classList.toggle('active', state.privacyMask);
  $('btn-privacy').textContent = state.privacyMask ? '🙈 顯示金額' : '👁️ 隱私遮罩';

  $('price-mode-group').querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.priceMode);
  });

  if (!snap) {
    renderEmptyKpis();
    destroyAllCharts();
    return;
  }

  renderKpis(snap);
  renderOverviewTab(snap);
  renderHoldingsTab(snap);
  renderDiffTab();
  renderStockHistoryTab();
}

function renderEmptyKpis() {
  ['kpi-market-value', 'kpi-cost', 'kpi-pnl', 'kpi-dividend', 'kpi-winloss', 'kpi-top-name'].forEach((id) => {
    $(id).textContent = '-';
  });
  ['kpi-market-sub', 'kpi-cost-sub', 'kpi-return', 'kpi-dividend-sub', 'kpi-best', 'kpi-top-share'].forEach((id) => {
    $(id).textContent = '尚無資料';
  });
}

function renderKpis(snap) {
  const {
    totalMarketValue,
    totalCost,
    totalPnL,
    totalReturnRate,
    totalAnnualDividend = 0,
    portfolioYieldMarket = 0,
    portfolioYieldCost = 0,
  } = snap.summary;
  const holdings = snap.holdings;
  const aggregated = aggregateHoldings(holdings);

  $('kpi-market-value').textContent = fmtMoney(totalMarketValue);
  $('kpi-market-sub').textContent = snap.isLiveApplied
    ? `⚡ 即時市價重算（基準：${snap.dateLabel}）`
    : `📄 CSV 快照時間：${snap.dateLabel}`;

  $('kpi-cost').textContent = fmtMoney(totalCost);
  $('kpi-cost-sub').textContent = aggregated.length === holdings.length
    ? `共 ${aggregated.length} 檔持股部位`
    : `共 ${aggregated.length} 檔標的（合計 ${holdings.length} 筆帳戶部位）`;

  const pnlEl = $('kpi-pnl');
  pnlEl.textContent = fmtMoney(totalPnL, true);
  pnlEl.className = `kpi-value tabular ${signClass(totalPnL)}`;

  const retEl = $('kpi-return');
  retEl.textContent = `報酬率 ${fmtPct(totalReturnRate, true)}`;
  retEl.className = `kpi-sub tabular ${signClass(totalReturnRate)}`;

  const divEl = $('kpi-dividend');
  divEl.textContent = fmtMoney(totalAnnualDividend);
  divEl.className = `kpi-value tabular ${totalAnnualDividend > 0 ? 'up' : ''}`;
  const monthlyAvg = Math.round(totalAnnualDividend / 12);
  $('kpi-dividend-sub').textContent = `現值殖利率 ${portfolioYieldMarket.toFixed(2)}%｜月均 ${fmtMoney(monthlyAvg)}（成本 ${portfolioYieldCost.toFixed(2)}%）`;

  const wins = aggregated.filter((h) => h.estPnL > 0).length;
  const losses = aggregated.filter((h) => h.estPnL < 0).length;
  $('kpi-winloss').textContent = `${wins} 勝 / ${losses} 負`;

  const best = [...aggregated].sort((a, b) => b.estPnL - a.estPnL)[0];
  $('kpi-best').textContent = best
    ? `最佳：${best.name} (${fmtMoney(best.estPnL, true)})`
    : '-';

  const top = [...aggregated].sort((a, b) => b.marketValue - a.marketValue)[0];
  $('kpi-top-name').textContent = top ? top.name : '-';
  const topPct = top && totalMarketValue > 0 ? (top.marketValue / totalMarketValue) * 100 : 0;
  $('kpi-top-share').textContent = top ? `佔比 ${topPct.toFixed(2)}% (${fmtMoney(top.marketValue)})` : '-';
}

function renderOverviewTab(snap) {
  const effectiveSnaps = getEffectiveSnapshots();
  const aggregated = aggregateHoldings(snap.holdings);
  renderAllocationChart($('chart-allocation'), aggregated, state.privacyMask);
  renderPerformanceBarChart($('chart-bar'), aggregated, state.barMode, state.privacyMask);
  renderHistoryChart($('chart-history'), effectiveSnaps, state.lineMode, state.privacyMask);

  const totalVal = snap.summary.totalMarketValue || aggregated.reduce((s, h) => s + h.marketValue, 0);
  const sorted = [...aggregated].sort((a, b) => b.marketValue - a.marketValue);
  const tbody = $('overview-quick-table').querySelector('tbody');
  tbody.innerHTML = sorted.map((h) => {
    const weight = totalVal > 0 ? (h.marketValue / totalVal) * 100 : 0;
    const cls = signClass(h.estPnL);
    const chgHtml = h.dayChangePct !== null && h.dayChangePct !== undefined
      ? `<span class="day-chg ${signClass(h.dayChangePct)}">${fmtPct(h.dayChangePct, true)}</span>`
      : '';
    return `
      <tr>
        <td class="tabular">${renderCodeCell(h.code)}</td>
        <td><strong>${esc(h.name)}</strong></td>
        <td>${renderAccountBadges(h)}</td>
        <td class="num">${fmtShares(h.shares)}</td>
        <td class="num">${fmtNum(h.marketPrice, 2)}${chgHtml}</td>
        <td class="num">${fmtMoney(h.marketValue)}</td>
        <td class="num">${weight.toFixed(2)}%</td>
        <td class="num ${cls}">${fmtMoney(h.estPnL, true)}</td>
        <td class="num ${cls}">${fmtPct(h.returnRate, true)}</td>
        <td class="num" title="${esc(h.divDetailText)}">${h.annualDividend > 0 ? fmtMoney(h.annualDividend) : '-'}</td>
        <td class="num" title="${esc(h.divDetailText)}">${h.yieldOnMarket > 0 ? fmtPct(h.yieldOnMarket) : '-'}</td>
      </tr>
    `;
  }).join('');
}

function renderHoldingsTab(snap) {
  const totalVal = snap.summary.totalMarketValue || snap.holdings.reduce((s, h) => s + h.marketValue, 0);
  const query = state.holdingsSearch.trim().toLowerCase();

  let list = snap.holdings.map((h) => ({
    ...h,
    code: resolveStockCode(h),
    weight: totalVal > 0 ? (h.marketValue / totalVal) * 100 : 0,
  }));

  if (query) {
    list = list.filter(
      (h) =>
        (h.code || '').toLowerCase().includes(query) ||
        h.name.toLowerCase().includes(query) ||
        h.tradeType.toLowerCase().includes(query) ||
        (h.account || '').toLowerCase().includes(query)
    );
  }
  if (state.holdingsFilter === 'gain') {
    list = list.filter((h) => h.estPnL > 0);
  } else if (state.holdingsFilter === 'loss') {
    list = list.filter((h) => h.estPnL < 0);
  }

  const key = state.sortKey;
  const dir = state.sortAsc ? 1 : -1;
  list.sort((a, b) => {
    const va = a[key];
    const vb = b[key];
    if (typeof va === 'string') return va.localeCompare(vb, 'zh-Hant') * dir;
    return (va - vb) * dir;
  });

  $('holdings-count-tag').textContent = `顯示 ${list.length} / ${snap.holdings.length} 檔`;

  const ths = $('holdings-detail-table').querySelectorAll('thead th[data-sort]');
  ths.forEach((th) => {
    const base = th.dataset.label || th.textContent.replace(/[▲▼\s]+$/g, '');
    th.dataset.label = base;
    if (th.dataset.sort === state.sortKey) {
      th.textContent = `${base} ${state.sortAsc ? '▲' : '▼'}`;
    } else {
      th.textContent = base;
    }
  });

  const tbody = $('holdings-detail-table').querySelector('tbody');
  tbody.innerHTML = list.map((h) => {
    const cls = signClass(h.estPnL);
    const chgHtml = h.dayChangePct !== null && h.dayChangePct !== undefined
      ? `<span class="day-chg ${signClass(h.dayChangePct)}">${fmtPct(h.dayChangePct, true)}</span>`
      : '';
    const pillCls = h.dps > 0 ? 'div-pill' : 'div-pill none';
    const dpsCell = h.dps > 0
      ? `<span class="${pillCls}">${esc(h.freqLabel)}</span>$${fmtNum(h.dps, 2)}`
      : `<span class="${pillCls}">${esc(h.freqLabel)}</span>`;
    return `
      <tr>
        <td class="tabular">${renderCodeCell(h.code)}</td>
        <td><strong>${esc(h.name)}</strong></td>
        <td><span class="badge badge-hold">${esc(h.account || '證券台股')}</span></td>
        <td class="num">${fmtShares(h.shares)}</td>
        <td>${esc(h.tradeType)}</td>
        <td class="num">${fmtNum(h.avgPrice, 2)}</td>
        <td class="num">${fmtNum(h.marketPrice, 2)}${chgHtml}</td>
        <td class="num">${fmtMoney(h.marketValue)}</td>
        <td class="num">${fmtMoney(h.cost)}</td>
        <td class="num ${cls}">${fmtMoney(h.estPnL, true)}</td>
        <td class="num ${cls}">${fmtPct(h.returnRate, true)}</td>
        <td class="num" title="${esc(h.divDetailText)}">${dpsCell}</td>
        <td class="num ${h.annualDividend > 0 ? 'up' : ''}" title="${esc(h.divDetailText)}">${h.annualDividend > 0 ? fmtMoney(h.annualDividend) : '-'}</td>
        <td class="num" title="成本殖利率 ${fmtPct(h.yieldOnCost)}｜${esc(h.divDetailText)}">${h.yieldOnMarket > 0 ? fmtPct(h.yieldOnMarket) : '-'}</td>
        <td class="num">${h.weight.toFixed(2)}%</td>
      </tr>
    `;
  }).join('');

  const sumVal = list.reduce((s, h) => s + h.marketValue, 0);
  const sumCost = list.reduce((s, h) => s + h.cost, 0);
  const sumPnL = list.reduce((s, h) => s + h.estPnL, 0);
  const sumRet = sumCost > 0 ? (sumPnL / sumCost) * 100 : 0;
  const sumDiv = list.reduce((s, h) => s + (h.annualDividend || 0), 0);
  const sumYield = sumVal > 0 ? (sumDiv / sumVal) * 100 : 0;
  const sumWeight = list.reduce((s, h) => s + h.weight, 0);
  const sumCls = signClass(sumPnL);

  $('holdings-detail-table').querySelector('tfoot').innerHTML = `
    <tr>
      <td>篩選合計</td>
      <td>-</td>
      <td>-</td>
      <td class="num">-</td>
      <td>-</td>
      <td class="num">-</td>
      <td class="num">-</td>
      <td class="num">${fmtMoney(sumVal)}</td>
      <td class="num">${fmtMoney(sumCost)}</td>
      <td class="num ${sumCls}">${fmtMoney(sumPnL, true)}</td>
      <td class="num ${sumCls}">${fmtPct(sumRet, true)}</td>
      <td class="num">-</td>
      <td class="num ${sumDiv > 0 ? 'up' : ''}">${fmtMoney(sumDiv)}</td>
      <td class="num">${fmtPct(sumYield)}</td>
      <td class="num">${sumWeight.toFixed(2)}%</td>
    </tr>
  `;
}

function renderDiffTab() {
  const effectiveSnaps = getEffectiveSnapshots();
  const idx = state.selectedIndex;
  const curr = effectiveSnaps[idx];
  const prev = idx > 0 ? effectiveSnaps[idx - 1] : null;

  if (!curr || !prev) {
    $('diff-period-label').textContent = curr ? `目前僅有 ${curr.dateLabel} 單期快照` : '-';
    $('diff-badges').innerHTML = '';
    $('diff-empty-state').classList.remove('hidden');
    $('diff-table-wrap').classList.add('hidden');
    return;
  }

  $('diff-empty-state').classList.add('hidden');
  $('diff-table-wrap').classList.remove('hidden');
  $('diff-period-label').textContent = `前期：${prev.dateLabel}  →  本期：${curr.dateLabel}`;

  const prevAgg = aggregateHoldings(prev.holdings);
  const currAgg = aggregateHoldings(curr.holdings);
  const prevMap = new Map(prevAgg.map((h) => [h.name, h]));
  const currMap = new Map(currAgg.map((h) => [h.name, h]));
  const allNames = Array.from(new Set([...currMap.keys(), ...prevMap.keys()]));

  const counts = { new: 0, add: 0, reduce: 0, exit: 0, hold: 0 };
  const rows = allNames.map((name) => {
    const p = prevMap.get(name);
    const c = currMap.get(name);
    const code = (c && c.code) || (p && p.code) || resolveStockCode({ name });
    const pShares = p ? p.shares : 0;
    const cShares = c ? c.shares : 0;
    const dShares = cShares - pShares;
    const dVal = (c ? c.marketValue : 0) - (p ? p.marketValue : 0);
    const dPnL = (c ? c.estPnL : 0) - (p ? p.estPnL : 0);

    let statusKey = 'hold';
    let statusLabel = '持股不變';
    let badgeCls = 'badge-hold';

    if (!p && c) {
      statusKey = 'new'; statusLabel = '新增買進'; badgeCls = 'badge-new';
    } else if (p && !c) {
      statusKey = 'exit'; statusLabel = '已出清'; badgeCls = 'badge-exit';
    } else if (dShares > 0) {
      statusKey = 'add'; statusLabel = '加碼'; badgeCls = 'badge-add';
    } else if (dShares < 0) {
      statusKey = 'reduce'; statusLabel = '減碼'; badgeCls = 'badge-reduce';
    }
    counts[statusKey]++;

    return { name, code, statusKey, statusLabel, badgeCls, pShares, cShares, dShares, dVal, dPnL };
  });

  const order = { new: 0, add: 1, reduce: 2, exit: 3, hold: 4 };
  rows.sort((a, b) => order[a.statusKey] - order[b.statusKey] || Math.abs(b.dVal) - Math.abs(a.dVal));

  $('diff-badges').innerHTML = `
    <span class="badge badge-new">新增 ${counts.new}</span>
    <span class="badge badge-add">加碼 ${counts.add}</span>
    <span class="badge badge-reduce">減碼 ${counts.reduce}</span>
    <span class="badge badge-exit">已出清 ${counts.exit}</span>
    <span class="badge badge-hold">不變 ${counts.hold}</span>
  `;

  $('diff-table').querySelector('tbody').innerHTML = rows.map((r) => `
    <tr>
      <td>${r.code ? `${renderCodeCell(r.code)} ` : ''}<strong>${esc(r.name)}</strong></td>
      <td><span class="badge ${r.badgeCls}">${r.statusLabel}</span></td>
      <td class="num">${fmtShares(r.pShares)}</td>
      <td class="num">${fmtShares(r.cShares)}</td>
      <td class="num ${signClass(r.dShares)}">${fmtShares(r.dShares, true)}</td>
      <td class="num ${signClass(r.dVal)}">${fmtMoney(r.dVal, true)}</td>
      <td class="num ${signClass(r.dPnL)}">${fmtMoney(r.dPnL, true)}</td>
    </tr>
  `).join('');
}

function renderStockHistoryTab() {
  const effectiveSnaps = getEffectiveSnapshots();
  const namesSet = new Set();
  for (const s of effectiveSnaps) {
    for (const h of s.holdings) namesSet.add(h.name);
  }
  const names = Array.from(namesSet);
  if (names.length === 0) return;

  if (!state.selectedStock || !namesSet.has(state.selectedStock)) {
    state.selectedStock = names[0];
  }

  const formatStockOptLabel = (n) => {
    const code = STOCK_NAME_TO_CODE[n] || '';
    return code ? `${code} ${n}` : n;
  };

  const sel = $('stock-history-select');
  sel.innerHTML = names.map((n) => `<option value="${esc(n)}" ${n === state.selectedStock ? 'selected' : ''}>${esc(formatStockOptLabel(n))}</option>`).join('');

  $('stock-chips').innerHTML = names.map((n) => `
    <button type="button" class="chip-btn ${n === state.selectedStock ? 'active' : ''}" data-stock="${esc(n)}">${esc(formatStockOptLabel(n))}</button>
  `).join('');

  const series = [];
  for (const s of effectiveSnaps) {
    const matches = s.holdings.filter((h) => h.name === state.selectedStock);
    if (matches.length > 0) {
      const summed = aggregateHoldings(matches)[0];
      series.push({ dateLabel: s.dateLabel, ...summed });
    }
  }

  renderStockHistoryChart($('chart-stock-history'), series);

  $('stock-history-table').querySelector('tbody').innerHTML = [...series].reverse().map((p) => {
    const cls = signClass(p.estPnL);
    return `
      <tr>
        <td class="tabular">${esc(p.dateLabel)}</td>
        <td class="num">${fmtShares(p.shares)}</td>
        <td class="num">${fmtNum(p.avgPrice, 2)}</td>
        <td class="num">${fmtNum(p.marketPrice, 2)}</td>
        <td class="num">${fmtMoney(p.cost)}</td>
        <td class="num">${fmtMoney(p.marketValue)}</td>
        <td class="num ${cls}">${fmtMoney(p.estPnL, true)}</td>
        <td class="num ${cls}">${fmtPct(p.returnRate, true)}</td>
      </tr>
    `;
  }).join('');
}

function bindEvents() {
  $('unlock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pwd = $('password-input').value;
    if (!pwd) return;
    await attemptUnlock(pwd, $('remember-device').checked);
  });

  $('btn-lock-preview-csv').addEventListener('click', () => $('csv-file-input').click());
  $('btn-import-csv').addEventListener('click', () => $('csv-file-input').click());

  $('csv-file-input').addEventListener('change', async (e) => {
    await handleLocalCsvFiles(e.target.files);
    e.target.value = '';
  });

  $('account-select').addEventListener('change', (e) => {
    state.selectedAccount = e.target.value || 'all';
    state.selectedIndex = Math.max(0, getAccountScopedSnapshots().length - 1);
    renderAll();
  });

  $('snapshot-select').addEventListener('change', (e) => {
    state.selectedIndex = Number(e.target.value) || 0;
    renderAll();
  });

  $('price-mode-group').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    state.priceMode = btn.dataset.mode;
    renderAll();
  });

  $('btn-refresh-quotes').addEventListener('click', () => refreshLiveQuotes(false));

  $('auto-quote-toggle').addEventListener('change', (e) => {
    state.autoQuoteEnabled = e.target.checked;
    if (state.autoQuoteEnabled) {
      refreshLiveQuotes(true);
      startQuoteAutoRefresh();
    } else {
      stopQuoteAutoRefresh();
    }
  });

  $('btn-cloud-sync').addEventListener('click', triggerCloudSync);

  $('btn-privacy').addEventListener('click', () => {
    state.privacyMask = !state.privacyMask;
    renderAll();
  });

  $('btn-export-csv').addEventListener('click', () => {
    const snap = currentSnapshot();
    if (snap) exportSnapshotCsvBom(snap);
  });

  $('btn-lock').addEventListener('click', lockTerminal);

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      state.activeTab = target;
      document.querySelectorAll('.tab-btn').forEach((b) => {
        const active = b.dataset.tab === target;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      document.querySelectorAll('.tab-panel').forEach((p) => {
        p.classList.toggle('hidden', p.id !== `tab-${target}`);
      });
    });
  });

  $('bar-mode-group').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    state.barMode = btn.dataset.mode;
    $('bar-mode-group').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    const snap = currentSnapshot();
    if (snap) renderPerformanceBarChart($('chart-bar'), snap.holdings, state.barMode, state.privacyMask);
  });

  $('line-mode-group').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    state.lineMode = btn.dataset.mode;
    $('line-mode-group').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderHistoryChart($('chart-history'), getEffectiveSnapshots(), state.lineMode, state.privacyMask);
  });

  $('holdings-search').addEventListener('input', (e) => {
    state.holdingsSearch = e.target.value;
    const snap = currentSnapshot();
    if (snap) renderHoldingsTab(snap);
  });

  $('holdings-filter-group').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    state.holdingsFilter = btn.dataset.filter;
    $('holdings-filter-group').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    const snap = currentSnapshot();
    if (snap) renderHoldingsTab(snap);
  });

  $('holdings-detail-table').querySelector('thead').addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sort]');
    if (!th) return;
    const key = th.dataset.sort;
    if (state.sortKey === key) {
      state.sortAsc = !state.sortAsc;
    } else {
      state.sortKey = key;
      state.sortAsc = key === 'name' || key === 'tradeType';
    }
    const snap = currentSnapshot();
    if (snap) renderHoldingsTab(snap);
  });

  $('stock-history-select').addEventListener('change', (e) => {
    state.selectedStock = e.target.value;
    renderStockHistoryTab();
  });

  $('stock-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip-btn');
    if (!chip) return;
    state.selectedStock = chip.dataset.stock;
    renderStockHistoryTab();
  });
}

bindEvents();
initLockScreen();
