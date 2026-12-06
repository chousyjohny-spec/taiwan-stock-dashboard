# 台股投資組合互動追蹤儀表板 (TWSE Portfolio Terminal)

一套**零建置、端到端 AES-256-GCM 加密、免費部署於 GitHub Pages** 的個人台股追蹤 Web App。  
您的 Google 雲端硬碟 CSV 會由 Google Apps Script 自動分批推送至 GitHub Actions，經過 PBKDF2-SHA256 + AES-256-GCM 加密後才寫入 `web/data/portfolio.enc.json`；Git 歷史與公開網頁**全程零明文**，只有輸入密碼才能在瀏覽器本地解密還原圖表。

---

## 專案目錄結構

```text
taiwan-stock-dashboard/
├── .github/workflows/
│   └── sync-and-deploy.yml      # GitHub Actions 自動加密與部署 Pages
├── apps-script/
│   └── PushToGitHub.gs          # Google Apps Script 主動推送與 Webhook 端點
├── scripts/
│   └── sync-and-encrypt.mjs     # 零依賴 Node.js 加密管線 (PBKDF2 + AES-256-GCM)
├── web/
│   ├── index.html               # 深色科技感金融終端機介面
│   ├── css/style.css
│   ├── js/
│   │   ├── app.js               # 狀態管理、輪詢、隱私遮罩、四大分頁
│   │   ├── crypto.js            # 瀏覽器 Web Crypto API 本地解密
│   │   ├── csv-parser.js        # UTF-8 / Big5 券商 CSV 解析與匯出
│   │   └── charts.js            # Chart.js 互動圖表
│   └── data/
│       └── portfolio.enc.json   # 初始安全空殼（僅存加密後密文）
├── .gitignore                   # 禁止任何明文 *.csv 進版控
└── README.md
```

---

## 一步步完整建置教學（本機免裝 Node.js / Git 也可完成）

### 步驟 1：建立 GitHub Public Repository 並上傳檔案

> 免費版 GitHub Pages 需要使用 **Public Repo**；請放心，因為 `.gitignore` 已禁止任何明文 `.csv` 上傳，且實際資料都是以 **AES-256-GCM** 加密後才寫入 Repo。

1. 登入 GitHub，點右上角 **`+`** → **New repository**。
2. 取名例如 `taiwan-stock-dashboard`，選擇 **Public**，點 **Create repository**。
3. 在 Repo 頁面點 **uploading an existing file**（或用 Git 推送），將本專案的所有檔案與資料夾（包含隱藏資料夾 `.github/` 與 `.gitignore`）上傳並 Commit 到 `main` 分支。

---

### 步驟 2：建立最小權限 Fine-grained Token

為了讓 Google Apps Script 可以把雲端硬碟的 CSV 推送到 GitHub Actions：

1. 點 GitHub 右上角頭像 → **Settings** → 左側最下方 **Developer settings**。
2. 展開 **Personal access tokens** → **Fine-grained tokens** → **Generate new token**。
3. 填寫設定：
   - **Token name**：例如 `stock-csv-sync`
   - **Expiration**：建議選 90 天或自訂到期日
   - **Repository access**：選 **Only select repositories** → 勾選剛建立的 `taiwan-stock-dashboard`
   - **Permissions → Repository permissions**：找到 **Contents**，改為 **Read and write**（其餘維持 No access）。
4. 點 **Generate token**，立刻複製並妥善保存（`github_pat_...`）。

---

### 步驟 3：設定 GitHub Pages

1. 回到您的 Repo → 上方 **Settings** → 左側 **Pages**。
2. 在 **Build and deployment → Source** 下拉選單選擇 **GitHub Actions**。

---

### 步驟 4：設定 Google Apps Script 並部署網頁應用程式

本專案的 `apps-script/PushToGitHub.gs` 已預先填入您的 Google 雲端硬碟「證券」資料夾 ID（`19dI0en945YtF3HP1iL3Y19G2kx5Bs-rl`）：

1. 開啟 [Google Apps Script](https://script.google.com/) → 點 **新專案**。
2. 將 `apps-script/PushToGitHub.gs` 的全部內容複製貼上覆蓋編輯區，按 **儲存**。
3. 修改 `saveConfigOnce()` 裡的三個欄位：
   - `GITHUB_OWNER`：您的 GitHub 帳號名稱
   - `GITHUB_REPO`：`taiwan-stock-dashboard`
   - `GITHUB_TOKEN`：步驟 2 產生的 `github_pat_...`
4. 上方函式選單選擇 **`saveConfigOnce`** → 點 **執行**（依提示授權存取 Google Drive 與外部連線）。
   > 完成後建議把程式碼裡的 `GITHUB_TOKEN` 字串改回空字串再存檔，避免 Token 明文留在編輯器（值已安全存入 `ScriptProperties`）。
5. 部署為網頁應用程式（供儀表板「一鍵同步」按鈕呼叫）：
   - 點右上角 **部署** → **新增部署作業**。
   - 類型齒輪選擇 **網頁應用程式**。
   - **執行身分**：選 **我**
   - **誰可以存取**：選 **所有人**（放心，端點有 `?key=<SYNC_KEY>` 隨機密鑰驗證，且不會回傳任何持股個資）。
   - 按 **部署** 後，複製產生的 **網頁應用程式網址**（結尾為 `/exec`）。
6. 回到 Apps Script 編輯器，執行一次 **`initSyncKey`**，打開下方執行紀錄，複製 **`SYNC_KEY`**，並組合出完整網址：
   `https://script.google.com/macros/s/您的部署ID/exec?key=您的SYNC_KEY`
7. （選用）設定自動定時檢查雲端硬碟新 CSV：執行 **`enableAutoSyncEvery15Min`**（每 15 分鐘）或 **`enableAutoSyncHourly`**（每小時）。

---

### 步驟 5：設定 GitHub Secrets

1. 回到 GitHub Repo → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**。
2. 新增以下兩個 Secrets：
   - **`DASHBOARD_PASSWORD`**：您要用來解鎖儀表板的密碼（建議 12 碼以上英文數字混合）。
   - **`SYNC_WEBHOOK_URL`**：步驟 4 組合好的完整 `/exec?key=...` 網址。

---

### 步驟 6：執行首次全量同步並開啟儀表板！

1. 回到 Google Apps Script 編輯器，上方函式選 **`pushAllCsvToGitHub`** → 點 **執行**。
2. 切換到 GitHub Repo 的 **Actions** 分頁，您會看到 **Sync and Deploy Stock Dashboard** 自動開始執行：
   - 解密（首次從空殼建立）→ 解析 CSV → PBKDF2 + AES-256-GCM 加密 → 自動 Commit `web/data/portfolio.enc.json` → 部署到 GitHub Pages。
3. 部署完成後，在 **Settings → Pages**（或 Actions 執行結果）點擊您的 GitHub Pages 網址，輸入 `DASHBOARD_PASSWORD` 即可解鎖使用！

---

## 日常使用與本機測試

- **日常更新**：只要把券商匯出的新 `證券未實現彙總*.csv` 丟進 Google 雲端硬碟「證券」資料夾，等待排程自動同步，或在網頁儀表板按 **「🔄 同步雲端 CSV」**（網頁會自動每 5 秒偵測更新並重新解密刷新）。
- **離線立即預覽**：還沒設定好 GitHub 前，也可以直接把 `web/` 放上任何靜態伺服器（或開啟頁面），點鎖定頁的 **「📂 本機載入 CSV 立即預覽（可多選）」** 測試所有圖表、排序與前後期異動功能。
