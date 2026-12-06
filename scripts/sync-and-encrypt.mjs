#!/usr/bin/env node
/**
 * 零外部依賴的端到端加密同步腳本 (Node.js v20/22)
 * 使用原生 node:crypto：PBKDF2-SHA256 (210,000 次迭代) + AES-256-GCM
 * 與瀏覽器 Web Crypto API 100% 相容（ciphertext 末尾串接 16-byte AuthTag）
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ENC_FILE_PATH = path.join(ROOT_DIR, 'web', 'data', 'portfolio.enc.json');

const KDF_ITERATIONS = 210000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 32;
const TAG_BYTES = 16;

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

async function fetchBulkMarketQuotes(holdingNames) {
  const result = { quotes: {}, fetchedAt: null };
  if (!holdingNames || holdingNames.length === 0) return result;

  const byCode = new Map();
  const byName = new Map();
  const endpoints = [
    { url: 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL', source: 'TWSE' },
    { url: 'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes', source: 'TPEX' },
  ];

  for (const ep of endpoints) {
    try {
      const resp = await fetch(ep.url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(12000),
      });
      if (!resp.ok) continue;
      const rows = await resp.json();
      if (!Array.isArray(rows)) continue;
      for (const r of rows) {
        const code = String(r.Code || r.SecuritiesCompanyCode || '').trim();
        const name = String(r.Name || r.CompanyName || '').trim();
        const price = parseNum(r.ClosingPrice || r.Close);
        if (!code || price <= 0) continue;
        const changeVal = parseNum(r.Change);
        const prevClose = price - changeVal;
        const changePct = prevClose > 0 ? Number(((changeVal / prevClose) * 100).toFixed(2)) : 0;
        const entry = {
          code,
          name,
          price,
          prevClose,
          changePct,
          time: String(r.Date || ''),
          isRealtime: false,
          source: ep.source,
        };
        byCode.set(code, entry);
        if (name) byName.set(name, entry);
      }
    } catch {
      // 外部 API 暫時異常時略過，不影響主流程
    }
  }

  for (const stockName of holdingNames) {
    const mappedCode = STOCK_NAME_TO_CODE[stockName];
    const entry = (mappedCode && byCode.get(mappedCode)) || byName.get(stockName);
    if (entry) {
      result.quotes[stockName] = entry;
      if (mappedCode) result.quotes[mappedCode] = entry;
    }
  }

  if (Object.keys(result.quotes).length > 0) {
    result.fetchedAt = new Date().toISOString();
  }
  return result;
}

function deriveKey(password, salt) {
  return crypto.pbkdf2Sync(password, salt, KDF_ITERATIONS, KEY_BYTES, 'sha256');
}

function decryptPayload(encObj, password) {
  const salt = Buffer.from(encObj.salt, 'base64');
  const iv = Buffer.from(encObj.iv, 'base64');
  const combined = Buffer.from(encObj.data, 'base64');
  if (combined.length <= TAG_BYTES) {
    throw new Error('加密資料長度異常，無法解密');
  }
  const ciphertext = combined.subarray(0, combined.length - TAG_BYTES);
  const authTag = combined.subarray(combined.length - TAG_BYTES);
  const iterations = Number(encObj.iterations) || KDF_ITERATIONS;
  const key = crypto.pbkdf2Sync(password, salt, iterations, KEY_BYTES, 'sha256');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const plainBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plainBuf.toString('utf8'));
}

function encryptPayload(plainObj, password) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const key = deriveKey(password, salt);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(plainObj), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const combined = Buffer.concat([ciphertext, authTag]);

  return {
    version: 1,
    empty: false,
    updatedAt: plainObj.updatedAt,
    snapshotCount: Array.isArray(plainObj.snapshots) ? plainObj.snapshots.length : 0,
    kdf: 'PBKDF2-SHA256',
    iterations: KDF_ITERATIONS,
    alg: 'AES-256-GCM',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    data: combined.toString('base64'),
  };
}

function decodeCsvBuffer(buf) {
  let text = '';
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    text = buf.subarray(3).toString('utf8');
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      text = new TextDecoder('big5').decode(buf);
    }
  }
  // 若 UTF-8 合法但出現亂碼或不含常見中文字，嘗試 Big5
  if (text.includes('\uFFFD') || (!text.includes('股票') && !text.includes('名稱') && !text.includes('股數'))) {
    try {
      const big5Text = new TextDecoder('big5').decode(buf);
      if (big5Text.includes('股票') || big5Text.includes('名稱') || big5Text.includes('股數')) {
        text = big5Text;
      }
    } catch {
      // Ignore if Big5 decoder is unavailable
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

function extractSnapshotTime(fileName, fallbackIso) {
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
  const dt = fallbackIso ? new Date(fallbackIso) : new Date();
  const valid = Number.isNaN(dt.getTime()) ? new Date() : dt;
  const pad = (n) => String(n).padStart(2, '0');
  const tw = new Date(valid.getTime() + 8 * 3600 * 1000);
  const y = tw.getUTCFullYear();
  const m = pad(tw.getUTCMonth() + 1);
  const d = pad(tw.getUTCDate());
  const hh = pad(tw.getUTCHours());
  const mm = pad(tw.getUTCMinutes());
  const ss = pad(tw.getUTCSeconds());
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

function parseBrokerCsv(csvText, fileName, modifiedTime) {
  const grid = parseCsvGrid(csvText);
  if (grid.length < 2) {
    throw new Error(`CSV 內容不足：${fileName}`);
  }

  // 尋找表頭列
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

  const { iso, label } = extractSnapshotTime(fileName, modifiedTime);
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

function collectIncomingFiles() {
  const incoming = [];

  // 1. 讀取 GitHub repository_dispatch payload
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (eventPath && fs.existsSync(eventPath)) {
    const eventData = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
    const payloadFiles = eventData?.client_payload?.files;
    if (Array.isArray(payloadFiles)) {
      for (const f of payloadFiles) {
        if (!f?.name || !f?.base64) continue;
        incoming.push({
          name: path.basename(f.name),
          modifiedTime: f.modifiedTime || new Date().toISOString(),
          buffer: Buffer.from(f.base64, 'base64'),
        });
      }
    }
  }

  // 2. 支援命令列 --csv <filePath> 本地測試
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--csv' && args[i + 1]) {
      const p = path.resolve(args[i + 1]);
      if (fs.existsSync(p)) {
        const stat = fs.statSync(p);
        incoming.push({
          name: path.basename(p),
          modifiedTime: stat.mtime.toISOString(),
          buffer: fs.readFileSync(p),
        });
      }
      i++;
    }
  }

  return incoming;
}

async function main() {
  const password = process.env.DASHBOARD_PASSWORD;
  if (!password) {
    throw new Error('缺少環境變數 DASHBOARD_PASSWORD（請在 GitHub Secrets 設定）。');
  }

  const webhookUrl = (process.env.SYNC_WEBHOOK_URL || '').trim();

  let state = {
    version: 1,
    updatedAt: null,
    syncWebhookUrl: '',
    snapshots: [],
    latestQuotes: {},
    quotesUpdatedAt: null,
  };

  if (fs.existsSync(ENC_FILE_PATH)) {
    const rawEnc = JSON.parse(fs.readFileSync(ENC_FILE_PATH, 'utf8'));
    if (rawEnc && !rawEnc.empty && rawEnc.data) {
      state = decryptPayload(rawEnc, password);
      if (!Array.isArray(state.snapshots)) state.snapshots = [];
    }
  }

  const incomingFiles = collectIncomingFiles().filter((f) => !f.name.includes('的副本'));
  const snapshotMap = new Map();
  for (const snap of state.snapshots) {
    if ((snap.fileName || '').includes('的副本')) continue;
    const acct = snap.account || inferAccount(snap.fileName, '');
    const key = `${acct}|${snap.snapshotTime}`;
    snapshotMap.set(key, { ...snap, account: acct });
  }

  let addedOrUpdated = 0;
  for (const item of incomingFiles) {
    const csvText = decodeCsvBuffer(item.buffer);
    const parsed = parseBrokerCsv(csvText, item.name, item.modifiedTime);
    const key = `${parsed.account}|${parsed.snapshotTime}`;
    snapshotMap.set(key, parsed);
    addedOrUpdated++;
  }

  // 依快照時間由舊到新排序
  const mergedSnapshots = Array.from(snapshotMap.values()).sort((a, b) => {
    const tA = new Date(a.snapshotTime).getTime() || 0;
    const tB = new Date(b.snapshotTime).getTime() || 0;
    if (tA !== tB) return tA - tB;
    return (a.fileName || '').localeCompare(b.fileName || '');
  });

  // 取得最新一期（跨所有帳戶）持股名稱清單，並以全市場批次 API 更新加密收盤報價
  const latestByAcct = new Map();
  for (const snap of mergedSnapshots) {
    latestByAcct.set(snap.account || '證券台股', snap);
  }
  const holdingNames = Array.from(latestByAcct.values()).flatMap((s) => s.holdings.map((h) => h.name));
  const bulkQuotes = await fetchBulkMarketQuotes(holdingNames);

  // 若仍為空殼且完全沒有新檔與 webhook，不強制覆寫空殼
  if (mergedSnapshots.length === 0 && !webhookUrl && fs.existsSync(ENC_FILE_PATH)) {
    const existing = JSON.parse(fs.readFileSync(ENC_FILE_PATH, 'utf8'));
    if (existing.empty) {
      console.log('ℹ️ 尚無 CSV 且未設定 SYNC_WEBHOOK_URL，保持空殼狀態。');
      return;
    }
  }

  const nextState = {
    version: 1,
    updatedAt: new Date().toISOString(),
    syncWebhookUrl: webhookUrl || state.syncWebhookUrl || '',
    snapshots: mergedSnapshots,
    latestQuotes: Object.keys(bulkQuotes.quotes).length > 0 ? bulkQuotes.quotes : (state.latestQuotes || {}),
    quotesUpdatedAt: bulkQuotes.fetchedAt || state.quotesUpdatedAt || null,
  };

  const encrypted = encryptPayload(nextState, password);
  fs.mkdirSync(path.dirname(ENC_FILE_PATH), { recursive: true });
  fs.writeFileSync(ENC_FILE_PATH, JSON.stringify(encrypted, null, 2) + '\n', 'utf8');

  console.log(`✅ 加密同步完成：處理 ${addedOrUpdated} 份新 CSV，累計 ${mergedSnapshots.length} 期快照${bulkQuotes.fetchedAt ? '（已更新市場收盤報價）' : ''}。`);
}

main();
