// 작가 견본 그림(NAIA 작가 썸네일 팩)을 HuggingFace 에서 작가 한 명씩 받아 온다.
// 팩은 1~2.7GB 짜리 JSON 이라 통째로 받지 않고, PC 에서 미리 재 둔 바이트 자리만 Range 요청으로 읽는다.
// 받은 그림은 256px 로 줄여 IndexedDB 에 두고, 다음부터는 거기서 꺼낸다.
import * as db from './db.js';
import { splitPromptKeepGroups } from './prompt.js';

const THUMB_PX = 256;
const MAX_PARALLEL = 4;
const MEM_LIMIT = 600;
const FULL_LIMIT = 12;

const indexes = new Map();   // model -> Promise<index>
const memUrls = new Map();   // `${model}:${name}` -> objectURL (작은 그림)
const fullBlobs = new Map(); // `${model}:${name}` -> Blob (원본 768px, 최근 몇 장만)
const inflight = new Map();  // key -> Promise<url>
const resolved = new Map();  // 팩 주소 -> 리다이렉트된 CDN 주소(huggingface.co 왕복을 줄인다)
const queue = [];
let active = 0;

export const MODEL_LABEL = { v5: 'NAID5', v45: 'NAID4.5' };

/** artists_v5.json / artists_v45.json 을 읽어 이름 찾기 표를 만든다. */
export function loadIndex(model, version = '') {
  if (!indexes.has(model)) {
    const p = (async () => {
      const r = await fetch(`data/artists_${model}.json${version ? `?v=${version}` : ''}`);
      if (!r.ok) throw new Error(`작가 목록을 받지 못했습니다 (HTTP ${r.status})`);
      const d = await r.json();
      const byName = new Map();
      const lower = [];
      d.list.forEach((row, i) => { byName.set(row[0], i); lower.push(row[0].toLowerCase()); });
      return { model, packs: d.packs, list: d.list, byName, lower };
    })();
    p.catch(() => indexes.delete(model));
    indexes.set(model, p);
  }
  return indexes.get(model);
}

/**
 * characters.json(NAIA 캐릭터 미리보기 확장 팩, 384px WebP)을 작가 목록과 같은 모양으로 읽는다.
 * 그림이 이미 작아서 줄이지 않고 그대로 둔다(noShrink).
 */
export function loadCharIndex(version = '') {
  if (!indexes.has('char')) {
    const p = (async () => {
      const r = await fetch(`data/characters.json${version ? `?v=${version}` : ''}`);
      if (!r.ok) throw new Error(`캐릭터 목록을 받지 못했습니다 (HTTP ${r.status})`);
      const d = await r.json();
      const byName = new Map();
      const list = d.list.map(([name, start, len]) => [name, 0, start, len, 0]);
      list.forEach((row, i) => byName.set(row[0], i));
      return { model: 'char', mime: d.mime || 'image/webp', noShrink: true, packs: [d.pack], list, byName, lower: [] };
    })();
    p.catch(() => indexes.delete('char'));
    indexes.set('char', p);
  }
  return indexes.get('char');
}

export function entryOf(idx, name) {
  const i = idx.byName.get(name);
  return i === undefined ? null : idx.list[i];
}

/** 이름 일부로 찾기. 정확히 같은 이름 → 앞이 같은 이름 → 들어 있는 이름, 각각 인기순. */
export function search(idx, q, limit = 60) {
  const s = q.trim().toLowerCase().replace(/^artist:/, '').replace(/_/g, ' ');
  if (!s) return [];
  const exact = [];
  const starts = [];
  const contains = [];
  for (let i = 0; i < idx.lower.length; i++) {
    const n = idx.lower[i];
    if (n === s) exact.push(i);
    else if (n.startsWith(s)) starts.push(i);
    else if (n.includes(s)) contains.push(i);
    if (exact.length + starts.length >= limit) break;
  }
  return [...exact, ...starts, ...contains].slice(0, limit).map((i) => idx.list[i]);
}

function remember(map, key, value, limit, onEvict) {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const [k, v] = map.entries().next().value;
    map.delete(k);
    if (onEvict) onEvict(v);
  }
}

function pump() {
  while (active < MAX_PARALLEL && queue.length) {
    const job = queue.shift();
    active++;
    job.run().finally(() => { active--; pump(); });
  }
}

/** tag 를 붙인 작업은 cancelQueued(tag) 로 시작 전에 거둘 수 있다(쪽을 넘기면 이전 쪽 그림은 그만 받는다). */
function enqueue(fn, tag = '', onStart = null) {
  return new Promise((resolve, reject) => {
    queue.push({ tag, reject, run: () => { if (onStart) onStart(); return fn().then(resolve, reject); } });
    pump();
  });
}

const gens = {};
const cancelledError = () => Object.assign(new Error('취소됨'), { cancelled: true });

export function cancelQueued(tag) {
  gens[tag] = (gens[tag] || 0) + 1;
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].tag === tag) queue.splice(i, 1)[0].reject(cancelledError());
  }
  for (const [key, e] of inflight) if (e.tag === tag && !e.started) inflight.delete(key);
}

async function rangeFetch(pack, start, len) {
  const range = `bytes=${start}-${start + len - 1}`;
  const tryUrl = async (url) => {
    const r = await fetch(url, { headers: { Range: range } });
    if (r.status !== 206 && r.status !== 200) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
    if (r.url && r.url !== url) resolved.set(pack.url, r.url);
    const text = await r.text();
    // 200 이면 서버가 Range 를 무시하고 통째로 준 것이다 - 쓰지 않는다.
    if (r.status === 200 || text.length !== len) throw new Error('견본 그림 자리가 맞지 않습니다');
    return text;
  };
  const cdn = resolved.get(pack.url);
  if (cdn) {
    try { return await tryUrl(cdn); } catch { resolved.delete(pack.url); }
  }
  return tryUrl(pack.url);
}

function b64ToBlob(b64, type) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

async function shrink(blob) {
  const bmp = await createImageBitmap(blob);
  const scale = THUMB_PX / Math.max(bmp.width, bmp.height);
  const w = Math.round(bmp.width * scale);
  const h = Math.round(bmp.height * scale);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  c.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  return new Promise((res) => c.toBlob((b) => res(b || blob), 'image/jpeg', 0.82));
}

async function download(idx, row) {
  const [name, pi, start, len] = row;
  const pack = idx.packs[pi];
  const b64 = await rangeFetch(pack, start, len);
  const full = b64ToBlob(b64, idx.mime || 'image/jpeg');
  remember(fullBlobs, `${idx.model}:${name}`, full, FULL_LIMIT);
  const small = idx.noShrink ? full : await shrink(full);
  db.kvSet(`at:${idx.model}:${name}`, small).catch(() => {});
  return small;
}

/** 작은 견본 그림의 objectURL. 폰에 없으면 받아 온다. */
export function thumbUrl(idx, row, { tag = '' } = {}) {
  const key = `${idx.model}:${row[0]}`;
  const mem = memUrls.get(key);
  if (mem) { remember(memUrls, key, mem, MEM_LIMIT, URL.revokeObjectURL); return Promise.resolve(mem); }
  const cur = inflight.get(key);
  if (cur) return cur.p;
  const gen = gens[tag] || 0;
  const entry = { tag, started: false, p: null };
  entry.p = (async () => {
    let blob = await db.kvGet(`at:${key}`).catch(() => null);
    if (!blob) {
      if (tag && (gens[tag] || 0) !== gen) throw cancelledError();
      blob = await enqueue(() => download(idx, row), tag, () => { entry.started = true; });
    }
    const url = URL.createObjectURL(blob);
    remember(memUrls, key, url, MEM_LIMIT, URL.revokeObjectURL);
    return url;
  })();
  inflight.set(key, entry);
  entry.p.finally(() => { if (inflight.get(key) === entry) inflight.delete(key); }).catch(() => {});
  return entry.p;
}

/** 원본(768px) 견본 그림. */
export async function fullBlob(idx, row) {
  const key = `${idx.model}:${row[0]}`;
  if (fullBlobs.has(key)) return fullBlobs.get(key);
  await enqueue(() => download(idx, row));
  return fullBlobs.get(key);
}

/** 화면에 보이는 칸만 받아 오게 하는 관찰자. 칸에는 data-artist="이름" 과 <img> 가 있어야 한다. */
/**
 * 칸 하나에 견본 그림을 넣는다. 이 모델 견본에 없는 작가는 fallback(name) → { idx, row } 로
 * 다른 모델 견본을 찾아 쓰고, 칸에 data-alt 를 단다.
 */
export function loadTile(el, idx, { tag = '', fallback = null } = {}) {
  const img = el.querySelector('img');
  if (!img) return Promise.resolve();
  const name = el.dataset.artist;
  const row = entryOf(idx, name);
  const hit = row ? { idx, row } : (fallback ? fallback(name) : null);
  if (!hit) { el.classList.add('noimg'); return Promise.resolve(); }
  if (hit.idx !== idx) el.dataset.alt = hit.idx.model === 'v45' ? '4.5' : 'V5';
  el.classList.remove('failed', 'noimg');
  el.classList.add('loading');
  return thumbUrl(hit.idx, hit.row, { tag }).then((url) => {
    img.src = url;
    el.classList.remove('loading');
  }).catch((e) => {
    el.classList.remove('loading');
    // 다른 칸의 쪽 넘김 때문에 취소됐는데 이 칸은 아직 화면에 있으면 다시 받는다.
    if (e && e.cancelled) return el.isConnected ? loadTile(el, idx, { tag, fallback }) : undefined;
    el.classList.add('failed');
    return undefined;
  });
}

export function observeTiles(root, idx, opts = {}) {
  const io = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      io.unobserve(en.target);
      loadTile(en.target, idx, opts);
    }
  }, { root: null, rootMargin: '300px 0px' });
  root.querySelectorAll('[data-artist]').forEach((el) => io.observe(el));
  return io;
}

// ---------------------------------------------------------------- 프롬프트 속 작가
const NUM = '-?(?:\\d+\\.?\\d*|\\.\\d+)';
const GROUP_RE = new RegExp(`^(${NUM})::([\\s\\S]*?)::$`);

/**
 * 선행 프롬프트를 조각으로 나누고, 작가 조각을 알아본다.
 * isArtist(name) 은 `artist:` 없이 적힌 이름이 작가인지 판단한다(작가 목록에 있으면 작가).
 * 반환: [{ text, artists: [{ name, w }] | null }]
 */
export function parseArtistPieces(text, isArtist = () => false) {
  return splitPromptKeepGroups(text).map((piece) => {
    let w = 1;
    let inner = piece;
    const m = piece.match(GROUP_RE);
    if (m) { w = Number(m[1]); inner = m[2]; }
    const members = inner.split(',').map((s) => s.trim()).filter(Boolean);
    if (!members.length) return { text: piece, artists: null };
    const names = [];
    for (const mem of members) {
      if (/^artist:/i.test(mem)) names.push(mem.replace(/^artist:\s*/i, '').trim());
      else if (m && isArtist(mem)) names.push(mem);
      else return { text: piece, artists: null };
    }
    return { text: piece, artists: names.map((name) => ({ name, w })) };
  });
}

export function fmtWeight(w) {
  return String(Math.round(w * 100) / 100);
}

/** 조합 → NAIA 와 같은 모양(`0.5::artist:이름 ::`, 가중치 1 은 그냥 `artist:이름`). */
export function mixToText(artists) {
  return artists.filter((a) => a.on !== false && a.name)
    .map((a) => (Math.abs(a.w - 1) < 1e-9 ? `artist:${a.name}` : `${fmtWeight(a.w)}::artist:${a.name} ::`))
    .join(', ');
}

/** 선행 프롬프트의 작가 조각을 새 조합으로 바꾼다. 작가가 아닌 조각은 그대로 둔다. */
export function replaceArtistsInPrefix(prefix, artists, isArtist) {
  const pieces = parseArtistPieces(prefix, isArtist);
  const mix = mixToText(artists);
  const out = [];
  let placed = false;
  for (const p of pieces) {
    if (p.artists) {
      if (!placed && mix) { out.push(mix); placed = true; }
      continue;
    }
    out.push(p.text);
  }
  if (!placed && mix) out.unshift(mix);
  return out.join(', ');
}
