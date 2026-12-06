/**
 * 台股投資組合互動追蹤儀表板 — Google Apps Script 自動推送腳本（方案 B）
 *
 * 功能：
 * 1. 監控指定 Google Drive 資料夾內所有 .csv 檔案，以 Base64 編碼分批（每批 < 40KB）
 *    透過 GitHub repository_dispatch (event_type: "csv_sync") 推送至 GitHub Actions。
 * 2. 提供 doGet(e) 網頁應用程式端點（驗證 ?key=<SYNC_KEY>，絕不回傳任何持股個資），
 *    供前端儀表板「🔄 同步雲端 CSV」一鍵觸發。
 *
 * 預設 Google Drive 資料夾 ID 已填入您的「證券」資料夾：
 * 19dI0en945YtF3HP1iL3Y19G2kx5Bs-rl
 */

const DEFAULT_DRIVE_FOLDER_ID = '19dI0en945YtF3HP1iL3Y19G2kx5Bs-rl';
const MAX_BATCH_BYTES = 36000; // 保留安全餘裕，確保整批 JSON Payload < 40KB

/**
 * 【首次設定請先編輯並執行一次】
 * 將您的 GitHub 帳號、Repo 名稱與 Fine-grained Token 寫入 Script Properties。
 * 建議完成後把下方 Token 改回空字串再儲存，避免明文留在編輯器。
 */
function saveConfigOnce() {
  const props = PropertiesService.getScriptProperties();

  const config = {
    GITHUB_OWNER: 'chousyjohny-spec',
    GITHUB_REPO: 'taiwan-stock-dashboard',     // 您的 GitHub Repo 名稱
    GITHUB_TOKEN: 'github_pat_XXXXXXXXXXXXX',  // 僅勾選 Contents: Read and write 的 Fine-grained Token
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

/**
 * 產生或重設隨機 SYNC_KEY（用於網頁一鍵同步驗證）
 * 執行後請在紀錄中複製完整 Webhook URL，填入 GitHub Secret：SYNC_WEBHOOK_URL
 */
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

/**
 * 僅推送尚未同步過的新 CSV 檔案到 GitHub
 */
function syncNewCsvToGitHub() {
  return syncCsvFilesInternal_(false);
}

/**
 * 強制重新推送資料夾內所有 CSV 檔案（用於首次建置或重建歷史）
 */
function pushAllCsvToGitHub() {
  return syncCsvFilesInternal_(true);
}

/**
 * 開啟每 15 分鐘自動同步排程
 */
function enableAutoSyncEvery15Min() {
  disableAutoSync();
  ScriptApp.newTrigger('syncNewCsvToGitHub')
    .timeBased()
    .everyMinutes(15)
    .create();
  Logger.log('⏰ 已啟用每 15 分鐘自動檢查並推送新 CSV');
}

/**
 * 開啟每小時自動同步排程
 */
function enableAutoSyncHourly() {
  disableAutoSync();
  ScriptApp.newTrigger('syncNewCsvToGitHub')
    .timeBased()
    .everyHours(1)
    .create();
  Logger.log('⏰ 已啟用每小時自動檢查並推送新 CSV');
}

/**
 * 關閉所有自動同步排程
 */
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
 * 網頁應用程式端點：供前端儀表板「🔄 同步雲端 CSV」按鈕觸發
 * 嚴格驗證 ?key=<SYNC_KEY>，且絕不回傳任何持股個資
 */
function doGet(e) {
  try {
    const props = PropertiesService.getScriptProperties();
    const expectedKey = props.getProperty('SYNC_KEY');
    const providedKey = (e && e.parameter && e.parameter.key) ? String(e.parameter.key).trim() : '';

    if (!expectedKey || !providedKey || providedKey !== expectedKey) {
      return jsonResponse_({ ok: false, error: 'Unauthorized' });
    }

    const forceAll = e && e.parameter && e.parameter.all === '1';
    const result = syncCsvFilesInternal_(forceAll);

    return jsonResponse_({
      ok: true,
      dispatched: result.dispatched,
      fileCount: result.fileCount,
      batchCount: result.batchCount,
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: err && err.message ? err.message : 'Sync failed',
    });
  }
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

  // 依檔名由舊到新排序
  pendingFiles.sort((a, b) => a.name.localeCompare(b.name));

  // 依大小分批，每批 < 40KB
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

    // 多批推送之間稍作間隔，確保 GitHub Actions 依序排隊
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
