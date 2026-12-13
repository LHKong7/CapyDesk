import { sudoPayload, type SudoChallenge } from "@/lib/agent/sudo-shared";

const STORE = "device-keys";
const KEY = "sudo-p256";

function openStore(): Promise<IDBDatabase> {
  if (window.top !== window.self) {
    throw new Error("请在独立的浏览器标签页打开 CapyDesk，再配置或批准 sudo 命令。");
  }
  if (!window.isSecureContext || !window.crypto?.subtle || !window.indexedDB) {
    throw new Error("请通过 HTTPS 或 localhost 打开 CapyDesk，以使用 sudo 设备密钥。");
  }
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("capydesk-sudo", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error("无法打开浏览器的 sudo 密钥存储。"));
  });
}

function readKey(db: IDBDatabase): Promise<CryptoKeyPair | undefined> {
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE, "readonly").objectStore(STORE).get(KEY);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error("无法读取此设备的 sudo 密钥。"));
  });
}

/** One transaction checks for the key and inserts it. A different tab may have saved one first. */
function saveKey(db: IDBDatabase, generated: CryptoKeyPair): Promise<CryptoKeyPair> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, "readwrite");
    const store = transaction.objectStore(STORE);
    const request = store.get(KEY);
    let key = generated;
    request.onsuccess = () => {
      if (request.result === undefined) store.add(generated, KEY);
      else key = request.result;
    };
    transaction.oncomplete = () => resolve(key);
    transaction.onabort = () => reject(new Error("无法保存此设备的 sudo 密钥。"));
  });
}

async function deviceKey(generate = false): Promise<CryptoKeyPair | undefined> {
  const db = await openStore();
  try {
    let keys = await readKey(db);
    if (keys === undefined && generate) {
      const generated = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
      keys = await saveKey(db, generated);
    }
    if (keys !== undefined && (keys?.privateKey?.type !== "private" || keys.privateKey.extractable || keys.publicKey?.type !== "public")) {
      throw new Error("此设备的 sudo 密钥无法使用。请联系服务器管理员。");
    }
    return keys;
  } finally {
    db.close();
  }
}

function base64(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export async function sudoDevicePublicKey(generate = false): Promise<string | undefined> {
  const keys = await deviceKey(generate);
  return keys ? base64(await crypto.subtle.exportKey("spki", keys.publicKey)) : undefined;
}

export async function hasSudoDeviceKey(): Promise<boolean> {
  return Boolean(await deviceKey());
}

export async function signSudoChallenge(challenge: SudoChallenge): Promise<string> {
  const keys = await deviceKey();
  if (!keys) throw new Error("此浏览器没有 sudo 设备密钥。请在 Agent 设置的 sudo 一栏完成设置。");
  if (!(Date.now() < challenge.expiresAt)) throw new Error("此 sudo 审批已过期，请让 Agent 重新申请。");
  const payload = new TextEncoder().encode(sudoPayload(challenge));
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, payload);
  if (!(Date.now() < challenge.expiresAt)) throw new Error("此 sudo 审批已过期，请让 Agent 重新申请。");
  return base64(signature);
}
