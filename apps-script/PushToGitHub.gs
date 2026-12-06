/**
 * 台股投資組合互動儀表板 — Google Apps Script 自動推送與即時報價端點（方案 B+）
 *
 * 功能：
 * 1. 監控指定 Google Drive 資料夾內所有 .csv 檔案，以 Base64 編碼分批（每批 < 40KB）
 *    透過 GitHub repository_dispatch (event_type: "csv_sync") 推送至 GitHub Actions。
 * 2. 提供 doGet(e) 網頁應用程式端點（驗證 ?key=<SYNC_KEY>）：
 *    - 預設 action=sync：觸發檢查並推送雲端硬碟新 CSV。
 *    - action=quotes&codes=2330,00878,...&names=台積電,...：透過證交所 MIS / Yahoo Finance / TWSE OpenAPI
 *      即時抓取最新股價（不回傳任何個人持股部位，含 30 秒快取避免頻率過高）。
 *
 * 預設 Google Drive 資料夾 ID 已填入您的「證券」資料夾：
 * 19dI0en945YtF3HP1iL3Y19G2kx5Bs-rl
 */

const DEFAULT_DRIVE_FOLDER_ID = '19dI0en945YtF3HP1iL3Y19G2kx5Bs-rl';
const MAX_BATCH_BYTES = 36000; // 保留安全餘裕，確保整批 JSON Payload < 40KB

function saveConfigOnce() {
  const props = PropertiesService.getScriptProperties();

  const config = {
    GITHUB_OWNER: 'chousyjohny-spec',
    GITHUB_REPO: 'taiwan-stock-dashboard',
    GITHUB_TOKEN: 'github_pat_XXXXXXXXXXXXX',
    DRIVE_FOLDER_ID: DEFAULT_DRIVE_FOLDER_ID,
  };

  if (!config.GITHUB_OWNER || config.GITHUB_TOKEN.includes('XXXXX')) {
    throw new Error('請先將 saveConfigOnce() 內的 GITHUB_OWNER、GITHUB_REPO 與 GITHUB_TOKEN 換成您的真實資訊！');
  }

  props.setProperties(config, false);

  if (!props.getProperty('SYNC_KEY')) {
    initSyncKey();
  }

  Logger.log('✅ 設定已儲存至 Script Properties！SYNC_KEY 已就緒。');
}

function initSyncKey() {
  const props = PropertiesService.getScriptProperties();
  const rawBytes = [];
  for (let i = 0; i < 24; i++) {
    rawBytes.push(Math.floor(Math.random() * 256));
  }
  const syncKey = Utilities.base64EncodeWebSafe(rawBytes).replace(/=+$/, '');
  props.setProperty('SYNC_KEY', syncKey);

  let serviceUrl = '';
  try {
    serviceUrl = ScriptApp.getService().getUrl() || '';
  } catch (_) {
    serviceUrl = '';
  }

  Logger.log('🔑 新的 SYNC_KEY：' + syncKey);
  if (serviceUrl) {
    Logger.log('🔗 完整 SYNC_WEBHOOK_URL（請存入 GitHub Secret）：' + serviceUrl + '?key=' + syncKey);
  } else {
    Logger.log('ℹ️ 請先「部署 → 新增部署作業 → 網頁應用程式」，取得 /exec 網址後加上 ?key=' + syncKey);
  }
  return syncKey;
}

function syncNewCsvToGitHub() {
  return syncCsvFilesInternal_(false);
}

function pushAllCsvToGitHub() {
  return syncCsvFilesInternal_(true);
}

function enableAutoSyncEvery15Min() {
  disableAutoSync();
  ScriptApp.newTrigger('syncNewCsvToGitHub')
    .timeBased()
    .everyMinutes(15)
    .create();
  Logger.log('⏰ 已啟用每 15 分鐘自動檢查並推送新 CSV');
}

function enableAutoSyncHourly() {
  disableAutoSync();
  ScriptApp.newTrigger('syncNewCsvToGitHub')
    .timeBased()
    .everyHours(1)
    .create();
  Logger.log('⏰ 已啟用每小時自動檢查並推送新 CSV');
}

function disableAutoSync() {
  const triggers = ScriptApp.getProjectTriggers();
  for (const t of triggers) {
    if (t.getHandlerFunction() === 'syncNewCsvToGitHub') {
      ScriptApp.deleteTrigger(t);
    }
  }
  Logger.log('🛑 已移除自動同步排程');
}

/**
 * 網頁應用程式端點：
 * 1) 預設 (?key=...)：觸發雲端硬碟 CSV 檢查與推送
 * 2) ?key=...&action=quotes&codes=2330,00878&names=台積電,國泰永續高股息：即時查詢最新台股報價
 */
function doGet(e) {
  try {
    const props = PropertiesService.getScriptProperties();
    const expectedKey = props.getProperty('SYNC_KEY');
    const providedKey = (e && e.parameter && e.parameter.key) ? String(e.parameter.key).trim() : '';

    if (!expectedKey || !providedKey || providedKey !== expectedKey) {
      return jsonResponse_({ ok: false, error: 'Unauthorized' });
    }

    const action = (e && e.parameter && e.parameter.action) ? String(e.parameter.action).trim() : 'sync';

    if (action === 'quotes') {
      const codesRaw = (e.parameter.codes || '').split(',').map(s => s.trim()).filter(Boolean);
      const namesRaw = (e.parameter.names || '').split(',').map(s => s.trim()).filter(Boolean);
      const quotesResult = fetchTaiwanLiveQuotes_(codesRaw, namesRaw);
      return jsonResponse_({
        ok: true,
        action: 'quotes',
        fetchedAt: new Date().toISOString(),
        quotes: quotesResult.quotes,
        source: quotesResult.source,
      });
    }

    const forceAll = e && e.parameter && e.parameter.all === '1';
    const result = syncCsvFilesInternal_(forceAll);

    return jsonResponse_({
      ok: true,
      action: 'sync',
      dispatched: result.dispatched,
      fileCount: result.fileCount,
      batchCount: result.batchCount,
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: err && err.message ? err.message : 'Request failed',
    });
  }
}

function fetchTaiwanLiveQuotes_(codes, names) {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'tw_quotes_' + codes.join('_').slice(0, 120) + '_' + names.join('_').slice(0, 80);
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (_) {
      // ignore invalid cache
    }
  }

  const quotes = {}; // key: code or name -> { code, name, price, prevClose, changePct, time, source }
  const wantedCodes = new Set(codes);

  // 若有傳入名稱但尚未對應代號，先嘗試透過 TWSE OpenAPI 找出代號與收盤價
  let twseOpenMap = null;
  if (names.length > 0 || wantedCodes.size === 0) {
    twseOpenMap = fetchTwseOpenApiMap_();
    for (const nm of names) {
      const hit = twseOpenMap.byName[nm];
      if (hit && hit.code) {
        wantedCodes.add(hit.code);
      }
    }
  }

  const codeList = Array.from(wantedCodes).slice(0, 40);

  // 1. 優先嘗試 TWSE MIS 即時盤中報價（上市 tse + 上櫃 otc）
  let misHitCount = 0;
  if (codeList.length > 0) {
    try {
      const channels = [];
      for (const c of codeList) {
        channels.push('tse_' + c + '.tw');
        channels.push('otc_' + c + '.tw');
      }
      const misUrl = 'https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=' +
        encodeURIComponent(channels.join('|')) + '&json=1&delay=0';
      const resp = UrlFetchApp.fetch(misUrl, {
        muteHttpExceptions: true,
        headers: {
          'User-Agent': 'Mozilla/5.0',
          'Referer': 'https://mis.twse.com.tw/',
        },
      });
      if (resp.getResponseCode() === 200) {
        const json = JSON.parse(resp.getContentText());
        const arr = json && json.msgArray ? json.msgArray : [];
        for (const item of arr) {
          const code = String(item.c || '').trim();
          if (!code) continue;
          const prevClose = parseNum_(item.y);
          const lastTrade = parseNum_(item.z);
          const ask = parseFirstOrderBook_(item.a);
          const bid = parseFirstOrderBook_(item.b);
          const price = lastTrade > 0 ? lastTrade : (prevClose > 0 ? prevClose : (bid > 0 ? bid : ask));
          if (price > 0) {
            const changePct = prevClose > 0 ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : 0;
            quotes[code] = {
              code: code,
              name: String(item.n || '').trim(),
              price: price,
              prevClose: prevClose,
              changePct: changePct,
              time: (item.d && item.t) ? (item.d + ' ' + item.t) : '',
              isRealtime: lastTrade > 0,
              source: 'TWSE_MIS',
            };
            misHitCount++;
          }
        }
      }
    } catch (_) {
      // Fallback below
    }
  }

  // 2. 針對尚未取得即時價的標的，改用 Yahoo Finance v8 Chart API
  const missingCodes = codeList.filter(c => !quotes[c]);
  for (const code of missingCodes) {
    const yfQuote = fetchYahooQuote_(code + '.TW') || fetchYahooQuote_(code + '.TWO');
    if (yfQuote) {
      quotes[code] = yfQuote;
    }
  }

  // 3. 最後以 TWSE OpenAPI / TPEX OpenAPI 收盤價補齊剩餘標的
  const stillMissing = codeList.filter(c => !quotes[c]);
  if (stillMissing.length > 0) {
    if (!twseOpenMap) twseOpenMap = fetchTwseOpenApiMap_();
    for (const code of stillMissing) {
      const hit = twseOpenMap.byCode[code];
      if (hit && hit.price > 0) {
        quotes[code] = hit;
      }
    }
  }

  // 4. 附加 TWSE TWT48U_ALL 最新預告/近期除息現金股利（快取 1 小時）
  const divMap = fetchTwseDividendsMap_();
  for (const code of codeList) {
    if (quotes[code] && divMap[code]) {
      quotes[code].dividends = divMap[code];
    }
  }

  const out = {
    quotes: quotes,
    source: misHitCount > 0 ? 'TWSE_MIS' : 'TWSE_OPENAPI_YAHOO',
  };
  try {
    cache.put(cacheKey, JSON.stringify(out), 30);
  } catch (_) {}
  return out;
}

function fetchTwseDividendsMap_() {
  const cache = CacheService.getScriptCache();
  const cached = cache.get('twse_twt48u_div_map');
  if (cached) {
    try { return JSON.parse(cached); } catch (_) {}
  }
  const map = {};
  try {
    const resp = UrlFetchApp.fetch('https://openapi.twse.com.tw/v1/exchangeReport/TWT48U_ALL', { muteHttpExceptions: true });
    if (resp.getResponseCode() === 200) {
      const rows = JSON.parse(resp.getContentText());
      if (Array.isArray(rows)) {
        for (const r of rows) {
          const code = String(r.Code || '').trim();
          const cash = parseNum_(r.CashDividend);
          const rocDate = String(r.Date || '').trim();
          if (!code || cash <= 0 || rocDate.length < 7) continue;
          const y = parseInt(rocDate.slice(0, rocDate.length - 4), 10) + 1911;
          const m = rocDate.slice(-4, -2);
          const d = rocDate.slice(-2);
          const exDate = y + '-' + m + '-' + d;
          if (!map[code]) map[code] = [];
          map[code].push({ exDate: exDate, amount: cash });
        }
      }
    }
    cache.put('twse_twt48u_div_map', JSON.stringify(map), 3600);
  } catch (_) {}
  return map;
}

function fetchYahooQuote_(symbol) {
  try {
    const url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol) + '?interval=1d&range=5d';
    const resp = UrlFetchApp.fetch(url, {
      muteHttpExceptions: true,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (resp.getResponseCode() !== 200) return null;
    const data = JSON.parse(resp.getContentText());
    const meta = data && data.chart && data.chart.result && data.chart.result[0] && data.chart.result[0].meta;
    if (!meta || !meta.regularMarketPrice) return null;
    const price = Number(meta.regularMarketPrice);
    const prevClose = Number(meta.chartPreviousClose || meta.previousClose || price);
    const changePct = prevClose > 0 ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : 0;
    const cleanCode = symbol.replace(/\.(TW|TWO)$/, '');
    return {
      code: cleanCode,
      name: String(meta.shortName || cleanCode),
      price: price,
      prevClose: prevClose,
      changePct: changePct,
      time: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : '',
      isRealtime: true,
      source: 'YAHOO',
    };
  } catch (_) {
    return null;
  }
}

function fetchTwseOpenApiMap_() {
  const byCode = {};
  const byName = {};
  const endpoints = [
    { url: 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL', type: 'TWSE' },
    { url: 'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes', type: 'TPEX' },
  ];

  for (const ep of endpoints) {
    try {
      const resp = UrlFetchApp.fetch(ep.url, { muteHttpExceptions: true });
      if (resp.getResponseCode() !== 200) continue;
      const rows = JSON.parse(resp.getContentText());
      if (!Array.isArray(rows)) continue;
      for (const r of rows) {
        const code = String(r.Code || r.SecuritiesCompanyCode || '').trim();
        const name = String(r.Name || r.CompanyName || '').trim();
        const price = parseNum_(r.ClosingPrice || r.Close);
        if (!code || price <= 0) continue;
        const changeVal = parseNum_(r.Change);
        const prevClose = price - changeVal;
        const changePct = prevClose > 0 ? Number(((changeVal / prevClose) * 100).toFixed(2)) : 0;
        const entry = {
          code: code,
          name: name,
          price: price,
          prevClose: prevClose,
          changePct: changePct,
          time: String(r.Date || ''),
          isRealtime: false,
          source: ep.type,
        };
        byCode[code] = entry;
        if (name) byName[name] = entry;
      }
    } catch (_) {}
  }
  return { byCode: byCode, byName: byName };
}

function parseFirstOrderBook_(bookStr) {
  if (!bookStr) return 0;
  const first = String(bookStr).split('_')[0];
  return parseNum_(first);
}

function parseNum_(val) {
  if (val === null || val === undefined) return 0;
  const s = String(val).replace(/,/g, '').trim();
  if (!s || s === '-' || s === '--') return 0;
  const n = parseFloat(s);
  return isNaN(n) ? 0 : n;
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function syncCsvFilesInternal_(forceAll) {
  const props = PropertiesService.getScriptProperties();
  const owner = props.getProperty('GITHUB_OWNER');
  const repo = props.getProperty('GITHUB_REPO');
  const token = props.getProperty('GITHUB_TOKEN');
  const folderId = props.getProperty('DRIVE_FOLDER_ID') || DEFAULT_DRIVE_FOLDER_ID;

  if (!owner || !repo || !token) {
    throw new Error('尚未設定 GITHUB_OWNER / GITHUB_REPO / GITHUB_TOKEN，請先執行 saveConfigOnce()。');
  }

  let pushedIds = [];
  if (!forceAll) {
    try {
      pushedIds = JSON.parse(props.getProperty('PUSHED_FILE_IDS') || '[]');
    } catch (_) {
      pushedIds = [];
    }
  }
  const pushedSet = new Set(pushedIds);

  const folder = DriveApp.getFolderById(folderId);
  const filesIter = folder.getFiles();
  const pendingFiles = [];

  while (filesIter.hasNext()) {
    const file = filesIter.next();
    const name = file.getName();
    if (!name.toLowerCase().endsWith('.csv')) continue;

    const fileId = file.getId();
    if (!forceAll && pushedSet.has(fileId)) continue;

    const bytes = file.getBlob().getBytes();
    const base64 = Utilities.base64Encode(bytes);

    pendingFiles.push({
      id: fileId,
      name: name,
      modifiedTime: file.getLastUpdated().toISOString(),
      base64: base64,
    });
  }

  if (pendingFiles.length === 0) {
    Logger.log('ℹ️ 沒有偵測到新的 CSV 檔案。');
    return { dispatched: false, fileCount: 0, batchCount: 0 };
  }

  pendingFiles.sort((a, b) => a.name.localeCompare(b.name));

  const batches = [];
  let currentBatch = [];
  let currentBytes = 0;

  for (const item of pendingFiles) {
    const itemSize = JSON.stringify({
      name: item.name,
      modifiedTime: item.modifiedTime,
      base64: item.base64,
    }).length;

    if (itemSize > MAX_BATCH_BYTES) {
      throw new Error('單一 CSV 編碼後超過 40KB 限制，無法透過 repository_dispatch 傳送：' + item.name);
    }

    if (currentBatch.length > 0 && currentBytes + itemSize > MAX_BATCH_BYTES) {
      batches.push(currentBatch);
      currentBatch = [];
      currentBytes = 0;
    }

    currentBatch.push(item);
    currentBytes += itemSize;
  }
  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  const dispatchUrl = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo) + '/dispatches';

  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b];
    const payload = {
      event_type: 'csv_sync',
      client_payload: {
        batchIndex: b + 1,
        totalBatches: batches.length,
        triggeredAt: new Date().toISOString(),
        files: batch.map(f => ({
          name: f.name,
          modifiedTime: f.modifiedTime,
          base64: f.base64,
        })),
      },
    };

    const resp = UrlFetchApp.fetch(dispatchUrl, {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    });

    const code = resp.getResponseCode();
    if (code < 200 || code >= 300) {
      throw new Error('GitHub dispatch 失敗 (' + code + ')：' + resp.getContentText());
    }

    for (const f of batch) {
      pushedSet.add(f.id);
    }

    if (b < batches.length - 1) {
      Utilities.sleep(1500);
    }
  }

  props.setProperty('PUSHED_FILE_IDS', JSON.stringify(Array.from(pushedSet)));
  Logger.log('✅ 已成功推送 ' + pendingFiles.length + ' 份 CSV（共 ' + batches.length + ' 批）至 GitHub！');

  return {
    dispatched: true,
    fileCount: pendingFiles.length,
    batchCount: batches.length,
  };
}
