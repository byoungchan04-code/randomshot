// 앱 화면 파일만 캐시한다. NovelAI 요청(다른 도메인)은 건드리지 않는다.
const CACHE = 'randomshot-v1.3.0';
const DATA_CACHE = 'randomshot-data';
const SHELL = [
  './', 'index.html', 'style.css', 'manifest.webmanifest',
  'js/app.js', 'js/db.js', 'js/pool.js', 'js/prompt.js', 'js/nai.js', 'js/artists.js', 'js/style.js', 'js/designer.js', 'js/charthumbs.js', 'js/composer.js',
  'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== DATA_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.includes('/data/')) {
    // 버전(?v=)이 붙은 데이터(캐릭터 파츠 · 작가 목록)는 한 번 받으면 다시 받지 않는다.
    // 풀(16MB) · 설정 · bundle.json 은 앱이 따로 저장하거나 늘 새로 읽으므로 캐시에 담지 않는다.
    if (!url.searchParams.has('v')) return;
    e.respondWith(caches.open(DATA_CACHE).then(async (cache) => {
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    }));
    return;
  }
  // 캐시를 먼저 주고, 뒤에서 새 버전을 받아 둔다(다음 실행 때 반영).
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(req, { ignoreSearch: true });
      const fresh = fetch(req).then((res) => {
        if (res.ok) cache.put(req, res.clone());
        return res;
      }).catch(() => hit);
      return hit || fresh;
    }),
  );
});
