/**
 * 瀏覽器端 Web Crypto API 解密模組
 * 對應 scripts/sync-and-encrypt.mjs：
 * PBKDF2-SHA256 (210,000 次迭代) + AES-256-GCM (12-byte IV, 16-byte trailing AuthTag)
 */

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export async function decryptPortfolio(encObj, password) {
  if (!encObj || encObj.empty || !encObj.data) {
    throw new Error('尚無雲端加密資料，請先完成首次雲端同步或載入本機 CSV 預覽。');
  }
  if (!window.crypto?.subtle) {
    throw new Error('此瀏覽器環境不支援 Web Crypto API（需 HTTPS 或 localhost）。');
  }

  const encoder = new TextEncoder();
  const keyMaterial = await window.crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );

  const iterations = Number(encObj.iterations) || 210000;
  const salt = base64ToBytes(encObj.salt);
  const iv = base64ToBytes(encObj.iv);
  const cipherPlusTag = base64ToBytes(encObj.data);

  const key = await window.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );

  try {
    const plainBuffer = await window.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      cipherPlusTag
    );
    const jsonText = new TextDecoder('utf-8').decode(plainBuffer);
    return JSON.parse(jsonText);
  } catch {
    throw new Error('密碼錯誤或加密檔案損毀，無法解密。');
  }
}
