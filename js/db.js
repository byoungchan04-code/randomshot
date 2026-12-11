// IndexedDB: 큰 데이터(프롬프트 풀 파일, 생성 이미지 기록)를 휴대폰 안에 둔다.
const DB_NAME = 'randomshot';
const DB_VERSION = 1;
let dbPromise = null;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
        if (!d.objectStoreNames.contains('history')) {
          d.createObjectStore('history', { keyPath: 'id', autoIncrement: true });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run(store, mode, fn) {
  const d = await open();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('저장소 작업이 취소되었습니다'));
  });
}

export const kvGet = (key) => run('kv', 'readonly', (s) => s.get(key));
export const kvSet = (key, value) => run('kv', 'readwrite', (s) => s.put(value, key));
export const kvDel = (key) => run('kv', 'readwrite', (s) => s.delete(key));

export const historyAdd = (rec) => run('history', 'readwrite', (s) => s.add(rec));
export const historyGet = (id) => run('history', 'readonly', (s) => s.get(id));
export const historyDelete = (id) => run('history', 'readwrite', (s) => s.delete(id));
export const historyClear = () => run('history', 'readwrite', (s) => s.clear());
export const historyCount = () => run('history', 'readonly', (s) => s.count());

/** 최신순으로 limit 개. beforeId 를 주면 그 id 보다 오래된 것부터. */
export async function historyPage(limit, beforeId) {
  const d = await open();
  return new Promise((resolve, reject) => {
    const out = [];
    const tx = d.transaction('history', 'readonly');
    const range = beforeId ? IDBKeyRange.upperBound(beforeId, true) : null;
    const cur = tx.objectStore('history').openCursor(range, 'prev');
    cur.onsuccess = () => {
      const c = cur.result;
      if (c && out.length < limit) {
        out.push(c.value);
        c.continue();
      } else {
        resolve(out);
      }
    };
    cur.onerror = () => reject(cur.error);
  });
}

export async function requestPersistence() {
  try {
    if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist();
  } catch { /* 지원 안 함 */ }
  return false;
}

export async function storageEstimate() {
  try {
    if (navigator.storage && navigator.storage.estimate) return await navigator.storage.estimate();
  } catch { /* 지원 안 함 */ }
  return null;
}
