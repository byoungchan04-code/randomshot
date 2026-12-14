import * as db from './db.js';
import { Pool } from './pool.js';
import { PE_OPTIONS, refineRow, assemble, splitList, splitPromptKeepGroups, expandWildcards, cleanPrompt, POS_COLS, posSpread } from './prompt.js';
import {
  MODELS, SAMPLERS, SCHEDULERS, normalizeModelKey, isV5, effectiveParams, costHint, buildPayload,
  generateImage, fetchSubscription, randomSeed,
} from './nai.js';
import { initStyle, renderStyle, restoreStyleTest, pickMixForThumb, openPromptArtists, countPromptArtists, styleBusyChanged } from './style.js';
import { initDesigner, openDesigner, openBgDesigner } from './designer.js';
import { initCharThumbs, fillSlotThumb, fillResultThumbs, openCharThumb, removeOwnThumb, ownUrl } from './charthumbs.js';
import {
  initComposer, openComposer, renderComposeCard, composeBody, rerollCompose, loadScene, compose, hasRandom,
  isEmpty as composeEmpty, sceneNow,
} from './composer.js';

const APP_VERSION = '1.6.1';
const STATE_KEY = 'rs.state.v1';
const TOKEN_KEY = 'rs.token';
const POOL_KEY = 'poolBlob';
const POOL_SRC_KEY = 'poolSource'; // 'file' = 직접 불러옴, 그 밖 = 내장 풀 버전
const BUNDLE_URL = 'data/bundle.json';
const DEFAULT_RES_LIST = ['832x1216', '1216x832', '1024x1024', '896x1152', '1152x896', '960x1088', '1088x960'];
const DEFAULT_NEGATIVE = 'lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, '
  + 'very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, '
  + 'negative space, blank page';
const RECOMMENDED_EXCLUDE = ['furry female', 'furry with furry', 'splatoon', 'one-eyed', 'guro', 'scat', 'futanari',
  'monochrome', 'greyscale'];
const RATING_INFO = [['g', 'G', '일반'], ['s', 'S', '민감'], ['q', 'Q', '수위'], ['e', 'E', '성인']];

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n || 0).toLocaleString('ko-KR');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => Math.random().toString(36).slice(2, 10);
const todayKey = () => new Date().toLocaleDateString('sv-SE');

// ---------------------------------------------------------------- 상태
function defaultPreset(name = '기본') {
  return {
    name,
    prefix: '',
    postfix: 'year 2025, best quality, very aesthetic, masterpiece, no text',
    negative: DEFAULT_NEGATIVE,
    autoHide: 'monochrome, greyscale, speech bubble, watermark, signature, web address, _text, comic, multiple views',
    pe: {
      remove_character_name: true, remove_author: true, remove_work_title: true,
      remove_character_features: false, remove_color: false, remove_clothes: false, remove_clothing_event: false,
      remove_expression: false, remove_pose_action: false, remove_location_and_background_color: false,
      remove_object_tags: false, remove_meta_tags: true, remove_noise_tags: false,
    },
    closedEyesSync: true,
    model: 'NAID4.5F', steps: 28, cfg: 5, rescale: 0, sampler: 'k_euler_ancestral', scheduler: 'karras', varPlus: false,
  };
}

function defaultState() {
  return {
    presets: [defaultPreset()],
    active: '기본',
    filter: { ratings: ['g', 's', 'q'], include: ['1girl', 'solo'], exclude: [...RECOMMENDED_EXCLUDE], minScore: 0 },
    characters: [],
    useCharacters: true,
    wildcards: {},
    gen: {
      res: '832x1216', resList: [...DEFAULT_RES_LIST], rndRes: false, autoRes: false, seedFixed: false, seed: 0,
      auto: false, promptFixed: false, autoDelay: 2, autoMax: 0, keepAwake: true, autoDownload: false, mock: false,
      mode: 'random', // random = 풀에서 꺼냄 · compose = 직접 조합
    },
    current: { row: null, body: '', source: [], removed: [], rating: '', size: null },
    last: null,
    stats: { day: '', count: 0, total: 0 },
  };
}

function loadState() {
  const base = defaultState();
  try {
    const saved = JSON.parse(localStorage.getItem(STATE_KEY) || 'null');
    if (!saved) return base;
    return {
      ...base, ...saved,
      filter: { ...base.filter, ...(saved.filter || {}) },
      gen: { ...base.gen, ...(saved.gen || {}) },
      current: { ...base.current, ...(saved.current || {}) },
      stats: { ...base.stats, ...(saved.stats || {}) },
      presets: (saved.presets && saved.presets.length ? saved.presets : base.presets)
        .map((p) => ({ ...defaultPreset(p.name), ...p, pe: { ...defaultPreset().pe, ...(p.pe || {}) } })),
    };
  } catch {
    return base;
  }
}

let S = loadState();
let saveTimer = null;
function flushSave() {
  if (saveTimer === null) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(S));
  } catch (e) {
    console.warn('save failed', e);
    if (!saveWarned) { saveWarned = true; toast('설정을 저장하지 못했습니다 (폰 저장 공간을 확인하세요)', true); }
  }
}
let saveWarned = false;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 250);
}
// 앱을 닫거나 다른 앱으로 넘어갈 때 마지막 변경이 사라지지 않게 바로 저장
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSave(); });
window.addEventListener('pagehide', flushSave);
const getToken = () => (localStorage.getItem(TOKEN_KEY) || '').trim();
const preset = () => S.presets.find((p) => p.name === S.active) || S.presets[0];

// ---------------------------------------------------------------- 런타임
let pool = null;
let poolState = 'none'; // none | loading | downloading | ready | error
let poolProgress = '';
let filtered = new Uint32Array(0);
let filterMissing = [];
let busy = false;
let autoRunning = false;
let autoDone = 0;
let wakeLock = null;
let genStartedAt = 0;
let genTick = null;
let current = { url: '', blob: null, meta: null };
let usageInfo = null;
let usageAt = 0;
let installEvent = null;
let currentTab = 'generate';
let modalOpen = null;
let historyUrls = [];
let bundleInfo = null;

// ---------------------------------------------------------------- 공통 UI
let toastTimer = null;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', !!isError);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 4500 : 2600);
}

function switchTab(name) {
  currentTab = name;
  $$('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.view').forEach((v) => { v.hidden = v.dataset.view !== name; });
  render(name);
  window.scrollTo(0, 0);
}

function render(name = currentTab) {
  ({ generate: renderGenerate, filter: renderFilter, prompt: renderPrompt, character: renderCharacter,
    style: renderStyle, history: renderHistory, settings: renderSettings })[name]();
}

function openModal(kind) {
  if (modalOpen) {
    // 창 위에서 다른 창을 열면(예: 배경 고르기 → 새 배경 디자인) 옛 창을 조용히 닫고
    // history 항목은 바꿔 쓴다. history.back() 을 부르면 그 popstate 가 새 창을 닫아 버린다.
    const old = modalOpen;
    modalGuard = null;
    if (modalCleanup) { const f = modalCleanup; modalCleanup = null; try { f(); } catch (e) { console.warn(e); } }
    if (old !== kind) hideModalEl(old);
    modalOpen = kind;
    history.replaceState({ modal: kind }, '');
    return;
  }
  modalOpen = kind;
  history.pushState({ modal: kind }, '');
}
function hideModalEl(kind) {
  if (kind === 'sheet') { $('#sheet').hidden = true; $('#sheetBackdrop').hidden = true; $('#sheet').innerHTML = ''; }
  if (kind === 'viewer') { $('#viewer').hidden = true; $('#viewer').innerHTML = ''; }
  if (kind === 'designer') { $('#designer').hidden = true; $('#designer').innerHTML = ''; }
  if (kind === 'composer') { $('#composer').hidden = true; $('#composer').innerHTML = ''; }
}
// guard: 뒤로 가기로 닫기 전에 물어본다(false 면 닫지 않는다). cleanup: 닫힐 때 한 번 부른다.
let modalGuard = null;
let modalCleanup = null;
function setModalGuard(fn) { modalGuard = fn; }
function setModalCleanup(fn) { modalCleanup = fn; }
function closeModal(fromPop = false) {
  if (!modalOpen) return;
  const kind = modalOpen;
  modalOpen = null;
  modalGuard = null;
  if (modalCleanup) { const f = modalCleanup; modalCleanup = null; try { f(); } catch (e) { console.warn(e); } }
  hideModalEl(kind);
  if (!fromPop) history.back();
}
window.addEventListener('popstate', () => {
  if (!modalOpen) return;
  if (modalGuard && !modalGuard()) { history.pushState({ modal: modalOpen }, ''); return; }
  closeModal(true);
});

function openSheet(html, onMount) {
  const sheet = $('#sheet');
  sheet.innerHTML = `<div class="inner">${html}</div>`;
  sheet.hidden = false;
  $('#sheetBackdrop').hidden = false;
  openModal('sheet');
  if (onMount) onMount(sheet);
}
$('#sheetBackdrop').addEventListener('click', () => closeModal());

function switchHtml(id, checked, attrs = '') {
  return `<label class="switch"><input type="checkbox" id="${id}" ${checked ? 'checked' : ''} ${attrs}><i></i></label>`;
}

function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function fileName(meta) {
  const d = new Date(meta.time);
  const p = (n) => String(n).padStart(2, '0');
  return `rs_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}_${meta.seed}.png`;
}

async function shareBlob(blob, name) {
  const file = new File([blob], name, { type: blob.type || 'image/png' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); } catch { /* 사용자가 취소 */ }
  } else {
    downloadBlob(blob, name);
  }
}

// ---------------------------------------------------------------- 풀
async function loadPoolFromDb() {
  poolState = 'loading';
  render();
  try {
    const blob = await db.kvGet(POOL_KEY);
    if (!blob) { poolState = 'none'; pool = null; render(); return; }
    pool = await Pool.fromBlob(blob);
    poolState = 'ready';
    applyFilter();
  } catch (e) {
    console.error(e);
    poolState = 'error';
    pool = null;
    toast(`프롬프트 풀을 읽지 못했습니다: ${e.message}`, true);
  }
  render();
}

async function importPoolFile(file) {
  toast('풀 파일을 읽는 중… (몇 초 걸립니다)');
  poolState = 'loading';
  render();
  try {
    const p = await Pool.fromBlob(file);
    await db.kvSet(POOL_KEY, file);
    await db.kvSet(POOL_SRC_KEY, 'file');
    await db.requestPersistence();
    pool = p;
    poolState = 'ready';
    applyFilter();
    toast(`풀 ${fmt(p.count)}개를 불러왔습니다`);
  } catch (e) {
    poolState = pool ? 'ready' : 'none';
    toast(e.message, true);
  }
  render();
}

// ---------------------------------------------------------------- 내장 데이터
// 앱과 함께 올라간 data/ 폴더의 풀과 NAIA 설정을 처음 실행 때(또는 새 버전이 올라왔을 때) 자동으로 들여온다.
async function fetchBundleInfo() {
  try {
    const r = await fetch(BUNDLE_URL, { cache: 'no-store' });
    if (!r.ok) return null;
    const b = await r.json();
    if (b && b.format === 'randomshot-bundle') { bundleInfo = b; pruneDataCache(b); return b; }
    return null;
  } catch { return null; }
}

// 캐릭터 파츠 · 작가 목록이 새 버전으로 바뀌면 예전 버전(?v=)을 서비스워커 캐시에서 지운다.
async function pruneDataCache(b) {
  try {
    if (!('caches' in window) || !(await caches.has('randomshot-data'))) return;
    const keep = new Set([b.designer?.version, b.scene?.version, b.artists?.v5?.version, b.artists?.v45?.version, b.chars?.version].filter(Boolean));
    if (!keep.size) return;
    const cache = await caches.open('randomshot-data');
    for (const req of await cache.keys()) {
      const v = new URL(req.url).searchParams.get('v');
      if (v && !keep.has(v)) await cache.delete(req);
    }
  } catch (e) { console.warn('cache prune failed', e); }
}

function poolProgressText() {
  return `프롬프트 풀 받는 중… ${poolProgress}`;
}

function showPoolProgress() {
  $$('[data-pool-progress]').forEach((el) => { el.textContent = poolProgressText(); });
}

async function downloadBundledPool(info) {
  if (poolState === 'downloading' || poolState === 'loading') return;
  const had = !!pool;
  poolState = 'downloading';
  poolProgress = '';
  render();
  try {
    const r = await fetch(`data/${info.file}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const total = info.bytes || Number(r.headers.get('content-length')) || 0;
    const chunks = [];
    let got = 0;
    if (r.body && r.body.getReader) {
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.length;
        poolProgress = total ? `${Math.min(99, Math.floor((got * 100) / total))}%` : `${(got / 1e6).toFixed(1)}MB`;
        showPoolProgress();
      }
    } else {
      chunks.push(new Uint8Array(await r.arrayBuffer()));
    }
    const blob = new Blob(chunks);
    const p = await Pool.fromBlob(blob);
    await db.kvSet(POOL_KEY, blob);
    await db.kvSet(POOL_SRC_KEY, info.version);
    await db.requestPersistence();
    pool = p;
    poolState = 'ready';
    applyFilter();
    toast(had ? `새 프롬프트 풀로 바꿨습니다 (${fmt(p.count)}개)` : `프롬프트 풀 ${fmt(p.count)}개를 받았습니다`);
  } catch (e) {
    console.error(e);
    poolState = pool ? 'ready' : 'none';
    toast(`프롬프트 풀을 받지 못했습니다: ${e.message}. 인터넷 연결을 확인하고 앱을 다시 열어 주세요.`, true);
  }
  render();
}

async function applyBundle({ forcePool = false } = {}) {
  const b = await fetchBundleInfo();
  if (!b) return false;
  if (b.settings && S.bundleSettings !== b.settings.version) {
    try {
      const r = await fetch(`data/${b.settings.file}`, { cache: 'no-store' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const msg = importNaiaSettings(await r.json());
      S.bundleSettings = b.settings.version;
      save();
      toast(`NAIA 설정을 넣었습니다: ${msg.replace(/를 가져왔습니다$/, '')}`);
      render();
    } catch (e) {
      console.warn('내장 설정을 넣지 못했습니다', e);
    }
  }
  if (b.pool) {
    const src = await db.kvGet(POOL_SRC_KEY);
    const stale = pool && src && src !== 'file' && src !== b.pool.version;
    if (forcePool || !pool || stale) await downloadBundledPool(b.pool);
  }
  return true;
}

function applyFilter() {
  if (!pool) { filtered = new Uint32Array(0); return; }
  const r = pool.filter({
    ratings: S.filter.ratings,
    include: S.filter.include,
    exclude: S.filter.exclude,
    minScore: Number(S.filter.minScore) || 0,
  });
  filtered = r.rows;
  filterMissing = r.missing;
}

function normalizeTag(t) {
  return String(t || '').trim().toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ');
}

// ---------------------------------------------------------------- 랜덤 · 생성
function isCompose() { return S.gen.mode === 'compose'; }

/** 생성 탭에서 고정한 저장된 배경(없으면 null). */
function activeBg() {
  const id = S.gen.bg;
  return id ? (S.backgrounds || []).find((b) => b.id === id) || null : null;
}

/** 랜덤 본문에서 배경 분류(장소 · 하늘 · 날씨 · 시간 · 행사 등, NAIA 장면 슬롯 '배경') 태그를 뺀다. */
function stripLoc(body) {
  const sc = sceneNow();
  if (!sc) return body;
  return splitPromptKeepGroups(body).filter((t) => {
    const e = sc.byTag.get(normalizeTag(t));
    return !(e && e.cat.key === 'loc');
  }).join(', ');
}

/** 배경을 고정했으면 선행 · 후행 프롬프트의 배경 태그(simple background 등)도 뺀 프리셋. */
function presetForGen() {
  const p = preset();
  if (!activeBg()) return p;
  return { ...p, prefix: stripLoc(p.prefix || ''), postfix: stripLoc(p.postfix || '') };
}

/** 지금 생성에 쓸 본문. 직접 조합이면 조합에서, 아니면 랜덤(또는 직접 적은) 본문. 배경을 고정했으면 그 배경으로 바꾼다. */
function bodyNow() {
  const bg = activeBg();
  if (isCompose()) return { body: [composeBody(bg ? ['loc'] : []), bg?.prompt].filter(Boolean).join(', '), source: [] };
  const body = S.current.body || '';
  return { body: bg ? [stripLoc(body), bg.prompt].filter(Boolean).join(', ') : body, source: S.current.source || [] };
}

/** 🎲 버튼: 랜덤이면 풀에서 하나, 직접 조합이면 🎲 분류를 다시 뽑는다. */
async function nextPrompt(silent = false) {
  if (!isCompose()) return doRandom(silent);
  if (composeEmpty()) {
    if (!silent) toast('조합이 비어 있습니다. 조합 편집에서 태그를 고르세요', true);
    return false;
  }
  await rerollCompose();
  if (!silent && !hasRandom()) toast('🎲 를 켠 분류가 없어 조합이 그대로입니다');
  if (currentTab === 'generate') updatePromptCard();
  return true;
}

function doRandom(silent = false) {
  if (!pool) {
    if (!silent) toast('먼저 설정 > 데이터에서 프롬프트 풀을 불러오세요', true);
    return false;
  }
  if (!filtered.length) {
    toast(filterMissing.length ? `풀에 없는 포함 태그: ${filterMissing.join(', ')}` : '필터 조건에 맞는 프롬프트가 없습니다', true);
    return false;
  }
  applyRow(filtered[Math.floor(Math.random() * filtered.length)]);
  return true;
}

function applyRow(index) {
  const row = pool.row(index);
  const r = refineRow(row, pool, preset());
  S.current = {
    row: index, body: r.main.join(', '), source: r.source, removed: r.removed, rating: row.rating,
    size: row.width && row.height ? [row.width, row.height] : null,
    orig: { character: row.character, artist: row.artist, copyright: row.copyright },
  };
  save();
  if (currentTab === 'generate') updatePromptCard();
}

function parseRes(s) {
  const m = String(s || '').match(/(\d+)\s*[x×*]\s*(\d+)/i);
  return m ? [Number(m[1]), Number(m[2])] : null;
}
function resList() {
  const list = (S.gen.resList || []).map(parseRes).filter(Boolean);
  return list.length ? list : DEFAULT_RES_LIST.map(parseRes);
}
function resolveResolution() {
  const list = resList();
  if (S.gen.autoRes && S.current.size) {
    const target = S.current.size[0] / S.current.size[1];
    let best = list[0];
    let bestDiff = Infinity;
    for (const r of list) {
      const diff = Math.abs(Math.log(r[0] / r[1]) - Math.log(target));
      if (diff < bestDiff) { bestDiff = diff; best = r; }
    }
    return best;
  }
  if (S.gen.rndRes) return list[Math.floor(Math.random() * list.length)];
  return parseRes(S.gen.res) || list[0];
}

function currentParams() {
  const p = preset();
  const [width, height] = resolveResolutionPreview();
  return effectiveParams({ model: normalizeModelKey(p.model), steps: Number(p.steps) || 28, cfg: Number(p.cfg),
    rescale: Number(p.rescale) || 0, sampler: p.sampler, scheduler: p.scheduler, varPlus: !!p.varPlus, width, height });
}
function resolveResolutionPreview() {
  if (S.gen.rndRes && !S.gen.autoRes) return parseRes(S.gen.res) || resList()[0];
  return resolveResolution();
}

// ---------------------------------------------------------------- 생성 요청 (모든 생성이 같이 쓴다)
// 한 번에 하나만(busy). 답이 없으면 GEN_TIMEOUT_MS 뒤에 끊고, cancelGen() 으로 취소한다.
const GEN_TIMEOUT_MS = 150000;
let genAbort = null;

async function requestImage(token, req, mock = null) {
  const ac = new AbortController();
  let why = '';
  genAbort = () => { why = 'cancel'; ac.abort(); };
  const timer = setTimeout(() => { why = 'timeout'; ac.abort(); }, GEN_TIMEOUT_MS);
  try {
    if (mock) {
      const p = req.payload.parameters;
      const aborted = new Promise((_, reject) => ac.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      return await Promise.race([mockImage(p.width, p.height, mock.prompt, mock.seed), aborted]);
    }
    return await generateImage(token, req, ac.signal);
  } catch (e) {
    if (why === 'cancel') { const err = new Error('생성을 취소했습니다'); err.cancelled = true; throw err; }
    if (why === 'timeout') throw new Error(`${GEN_TIMEOUT_MS / 1000}초 동안 응답이 없어 요청을 끊었습니다. 다시 시도하세요`);
    throw e;
  } finally {
    clearTimeout(timer);
    genAbort = null;
  }
}
function cancelGen() { if (genAbort) genAbort(); }

async function generateOnce({ quiet = false } = {}) {
  if (busy) {
    if (!quiet) toast('지금 다른 그림을 생성 중입니다', true);
    return { ok: false, busy: true };
  }
  const token = getToken();
  if (!token && !S.gen.mock) {
    toast('설정에서 NovelAI 영구 토큰을 먼저 넣어주세요', true);
    switchTab('settings');
    return { ok: false, fatal: true };
  }
  setBusy(true); // 아래 await 보다 먼저 - 두 번 눌러도 요청은 하나
  try {
    return await generateBody(token);
  } catch (e) {
    toast(e.message, !e.cancelled);
    if (e.cancelled) return { ok: false, cancelled: true, fatal: true };
    const st = e.status ?? 0;
    return { ok: false, status: st, fatal: [400, 401, 402, 403].includes(st) };
  } finally {
    setBusy(false);
  }
}

async function generateBody(token) {
  const p = preset();
  // 🎲 분류가 '전체에서 하나'를 뽑을 때와 배경 태그를 뺄 때 장면 목록이 있어야 한다
  if (isCompose() || activeBg()) await loadScene().catch(() => {});
  if (activeBg() && !sceneNow()) {
    toast('장면 태그 목록을 받지 못해 배경을 바꿔 넣을 수 없습니다. 연결을 확인하거나 배경을 빼고 그리세요', true);
    return { ok: false, fatal: true };
  }
  if (S.charPos && ensurePositions(sentChars())) save();
  const { body, source } = bodyNow();
  const built = assemble({ preset: presetForGen(), body, source, characters: S.characters,
    useCharacters: S.useCharacters, wildcards: S.wildcards, expand: true, positions: !!S.charPos });
  if (!built.prompt.trim()) {
    toast(isCompose() ? '프롬프트가 비어 있습니다. 조합 편집에서 태그를 고르세요' : '프롬프트가 비어 있습니다. 랜덤을 누르거나 본문을 적어주세요', true);
    return { ok: false, fatal: true };
  }
  const [width, height] = resolveResolution();
  const seed = S.gen.seedFixed && S.gen.seed ? Number(S.gen.seed) : randomSeed();
  const req = buildPayload({ ...built, model: p.model, width, height, steps: Number(p.steps) || 28, cfg: Number(p.cfg),
    rescale: Number(p.rescale) || 0, sampler: p.sampler, scheduler: p.scheduler, seed, varPlus: !!p.varPlus });
  const sent = req.payload.parameters;
  const blob = await requestImage(token, req, S.gen.mock ? { prompt: built.prompt, seed } : null);
  const meta = {
    time: Date.now(), prompt: built.prompt, negative: sent.negative_prompt, characters: built.characters,
    model: normalizeModelKey(p.model), width: sent.width, height: sent.height, seed, steps: sent.steps,
    cfg: sent.scale, rescale: sent.cfg_rescale, sampler: sent.sampler, scheduler: sent.noise_schedule,
    body, source, preset: p.name, mock: !!S.gen.mock, ...(isCompose() ? { compose: true } : {}),
    ...(activeBg() ? { bg: activeBg().name || '배경' } : {}),
  };
  S.gen.seed = seed;
  S.last = { seed, width: sent.width, height: sent.height, model: meta.model };
  bumpStats();
  save();
  showResult(blob, meta);
  saveHistory(blob, meta).catch((e) => console.error('기록 저장 실패', e));
  if (S.gen.autoDownload) downloadBlob(blob, fileName(meta));
  refreshUsage(false);
  return { ok: true };
}

// ---------------------------------------------------------------- 캐릭터 디자인의 시험 생성
// 'naia' = NAIA 캐릭터 제작 V5 와 같은 틀(V5 Full Medium · CFG 5 · 전신 · 투명 배경). artists 가 있으면 앞에 붙인다.
// 'preset' = 지금 프리셋(모델 · 선행 프롬프트의 작가 · 샘플러)으로 같은 캐릭터를 그린다.
const DESIGN_TEMPLATE = '{count}, -1::artist collaboration ::, {pose}, year 2024, masterpiece, very aesthetic, '
  + 'high complexity, -0.25::low complexity, detailed background, sepia, muted color ::, '
  + '0.15::ultra complexity ::, no text, transparent background';
const DESIGN_POSE = 'standing, full body';
// 배경 시험 생성: 같은 V5 틀에서 사람을 빼고 풍경만.
const BG_TEMPLATE = 'no humans, scenery, {bg}, year 2024, masterpiece, very aesthetic, high complexity, '
  + '-0.25::low complexity, sepia, muted color ::, 0.15::ultra complexity ::, no text';
export const DESIGN_RES = { standard: [832, 1216], high: [1024, 1536], ultra: [1152, 1728] };
const COUNT_TAG = { girl: '1girl', boy: '1boy', other: '1other' };

function designSpec(style, res, kind = 'char') {
  let [width, height] = DESIGN_RES[res] || DESIGN_RES.standard;
  if (kind === 'bg' && S.bgLandscape) [width, height] = [height, width];
  if (style === 'preset') {
    const p = preset();
    const e = effectiveParams({ model: normalizeModelKey(p.model), steps: Number(p.steps) || 28, cfg: Number(p.cfg),
      rescale: Number(p.rescale) || 0, sampler: p.sampler, scheduler: p.scheduler, varPlus: !!p.varPlus, width, height });
    return { ...e, label: `${MODELS[e.model].label.replace(/ \(.*\)$/, '')} · 프리셋 '${p.name}'`, cost: costHint(e).text };
  }
  const e = effectiveParams({ model: 'NAID5FM', steps: 28, cfg: 5, rescale: 0, sampler: 'k_euler_ancestral', scheduler: 'karras',
    varPlus: false, width, height });
  return { ...e, label: `V5 Full Medium · ${kind === 'bg' ? '배경 틀' : 'NAIA 캐릭터 제작 틀'}`, cost: width * height > 1048576 ? 'Anlas 소모(큰 해상도)' : costHint(e).text };
}

async function generateDesign({ kind = 'char', prompt: charPrompt, gender = 'girl', style = 'naia', artists = '', res = 'standard', seed = null }) {
  const isBg = kind === 'bg';
  const token = getToken();
  if (!token && !S.gen.mock) throw new Error('설정에서 NovelAI 영구 토큰을 먼저 넣어주세요');
  if (busy) throw new Error('지금 다른 그림을 생성 중입니다');
  const spec = designSpec(style, res, kind);
  const count = COUNT_TAG[gender] || '1girl';
  let built;
  let presetName = isBg ? '배경 디자인' : '캐릭터 디자인';
  if (isBg && style === 'preset') {
    const p = preset();
    presetName = `배경 디자인 · ${p.name}`;
    built = assemble({ preset: p, body: `no humans, scenery, ${charPrompt}`, source: [], characters: [], useCharacters: false,
      wildcards: S.wildcards, expand: true });
  } else if (isBg) {
    const art = cleanPrompt(expandWildcards(artists || '', S.wildcards || {}));
    if (art) presetName = '배경 디자인 · 작가 지정';
    built = { prompt: [art, BG_TEMPLATE.replace('{bg}', charPrompt)].filter(Boolean).join(', '), negative: '', characters: [] };
  } else if (style === 'preset') {
    const p = preset();
    presetName = `캐릭터 디자인 · ${p.name}`;
    const v3 = MODELS[spec.model].profile === 'v3'; // V3 는 캐릭터 칸이 없어 본문에 넣는다
    const body = `${count}, solo, ${DESIGN_POSE}, simple background, white background${v3 ? `, ${charPrompt}` : ''}`;
    built = assemble({ preset: p, body, source: [], characters: v3 ? [] : [{ prompt: charPrompt, uc: '', enabled: true }],
      useCharacters: !v3, wildcards: S.wildcards, expand: true });
  } else {
    const art = cleanPrompt(expandWildcards(artists || '', S.wildcards || {}));
    if (art) presetName = '캐릭터 디자인 · 작가 지정';
    built = { prompt: [art, DESIGN_TEMPLATE.replace('{count}', count).replace('{pose}', DESIGN_POSE)].filter(Boolean).join(', '), negative: '',
      characters: [{ prompt: charPrompt, uc: '' }] };
  }
  const useSeed = Number(seed) > 0 ? Number(seed) : randomSeed();
  const req = buildPayload({ ...built, model: spec.model, width: spec.width, height: spec.height, steps: spec.steps,
    cfg: spec.cfg, rescale: spec.rescale, sampler: spec.sampler, scheduler: spec.scheduler, seed: useSeed, varPlus: spec.varPlus });
  const sent = req.payload.parameters;
  setBusy(true);
  try {
    const blob = await requestImage(token, req, S.gen.mock ? { prompt: charPrompt, seed: useSeed } : null);
    const meta = {
      time: Date.now(), prompt: built.prompt, negative: sent.negative_prompt, characters: built.characters,
      model: spec.model, width: sent.width, height: sent.height, seed: useSeed, steps: sent.steps,
      cfg: sent.scale, rescale: sent.cfg_rescale, sampler: sent.sampler, scheduler: sent.noise_schedule,
      body: isBg ? charPrompt : '', source: [], preset: presetName, design: true, ...(isBg ? { bgDesign: true } : {}), mock: !!S.gen.mock,
    };
    bumpStats();
    save();
    saveHistory(blob, meta).catch((e) => console.error('기록 저장 실패', e));
    refreshUsage(false);
    return { blob, meta };
  } finally {
    setBusy(false);
  }
}

// ---------------------------------------------------------------- 그림체 탭 빠른 테스트
// 지금 프리셋의 모델 · 스텝 · CFG · 샘플러로, 주어진 프롬프트와 네거티브 그대로 한 장 그린다(캐릭터 칸 없음).
function quickSpec(width, height) {
  const p = preset();
  const e = effectiveParams({ model: normalizeModelKey(p.model), steps: Number(p.steps) || 28, cfg: Number(p.cfg),
    rescale: Number(p.rescale) || 0, sampler: p.sampler, scheduler: p.scheduler, varPlus: !!p.varPlus, width, height });
  return { ...e, label: `${MODELS[e.model].label.replace(/ \(.*\)$/, '')} (프리셋 '${p.name}')`, cost: costHint(e).text,
    noNegative: !!MODELS[e.model].noNegative };
}

async function generateQuick({ prompt, negative, seed = null, width = 832, height = 1216, label = '빠른 테스트', extra = {}, history = true }) {
  const token = getToken();
  if (!token && !S.gen.mock) throw new Error('설정에서 NovelAI 영구 토큰을 먼저 넣어주세요');
  if (busy) throw new Error('지금 다른 그림을 생성 중입니다');
  const p = preset();
  const wc = S.wildcards || {};
  const built = { prompt: cleanPrompt(expandWildcards(prompt || '', wc)), negative: cleanPrompt(expandWildcards(negative || '', wc)), characters: [] };
  if (!built.prompt) throw new Error('프롬프트가 비어 있습니다');
  const useSeed = Number(seed) > 0 ? Number(seed) : randomSeed();
  const req = buildPayload({ ...built, model: p.model, width, height, steps: Number(p.steps) || 28, cfg: Number(p.cfg),
    rescale: Number(p.rescale) || 0, sampler: p.sampler, scheduler: p.scheduler, seed: useSeed, varPlus: !!p.varPlus });
  const sent = req.payload.parameters;
  setBusy(true);
  try {
    const blob = await requestImage(token, req, S.gen.mock ? { prompt: built.prompt, seed: useSeed } : null);
    const meta = {
      time: Date.now(), prompt: built.prompt, negative: sent.negative_prompt, characters: [],
      model: normalizeModelKey(p.model), width: sent.width, height: sent.height, seed: useSeed, steps: sent.steps,
      cfg: sent.scale, rescale: sent.cfg_rescale, sampler: sent.sampler, scheduler: sent.noise_schedule,
      body: '', source: [], preset: label, mock: !!S.gen.mock, ...extra,
    };
    bumpStats();
    save();
    if (history) saveHistory(blob, meta).catch((e) => console.error('기록 저장 실패', e));
    refreshUsage(false);
    return { blob, meta };
  } finally {
    setBusy(false);
  }
}

function bumpStats() {
  const day = todayKey();
  if (S.stats.day !== day) { S.stats.day = day; S.stats.count = 0; }
  S.stats.count += 1;
  S.stats.total = (S.stats.total || 0) + 1;
}

async function startAuto() {
  if (autoRunning || busy) return;
  autoRunning = true;
  autoDone = 0;
  renderActionBar();
  await acquireWakeLock();
  let useCurrent = isCompose() ? !composeEmpty() : !!S.current.body;
  let fails = 0;
  while (autoRunning) {
    if (!useCurrent && !S.gen.promptFixed && !(await nextPrompt(true))) {
      if (isCompose()) toast('조합이 비어 있습니다. 조합 편집에서 태그를 고르세요', true);
      break;
    }
    useCurrent = false;
    const r = await generateOnce({ quiet: true });
    if (r.busy) { useCurrent = true; await sleep(1500); continue; } // 빠른 테스트 · 디자인 시험이 끝나길 기다린다
    if (r.ok) {
      autoDone++;
      fails = 0;
      renderActionBar();
      if (S.gen.autoMax && autoDone >= S.gen.autoMax) break;
      if (!autoRunning) break;
      await sleep(Math.max(0, Number(S.gen.autoDelay) || 0) * 1000);
    } else {
      if (r.fatal || !autoRunning) break;
      fails++;
      if (fails >= 5) { toast('연속으로 실패해서 자동 생성을 멈췄습니다', true); break; }
      useCurrent = true; // 같은 프롬프트로 다시 시도
      await sleep(r.status === 429 ? 4000 : 8000);
    }
  }
  autoRunning = false;
  releaseWakeLock();
  renderActionBar();
}

function stopAuto() {
  if (!autoRunning) return;
  autoRunning = false;
  toast(busy ? '지금 생성 중인 장까지 받고 멈춥니다' : '자동 생성을 멈췄습니다');
  renderActionBar();
}

async function acquireWakeLock() {
  if (!S.gen.keepAwake || !('wakeLock' in navigator)) return;
  try { wakeLock = await navigator.wakeLock.request('screen'); } catch { wakeLock = null; }
}
function releaseWakeLock() {
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && autoRunning && !wakeLock) acquireWakeLock();
});

function setBusy(on) {
  busy = on;
  clearInterval(genTick);
  if (on) {
    genStartedAt = Date.now();
    genTick = setInterval(updateBusyOverlay, 500);
  }
  updateBusyOverlay();
  renderActionBar();
  styleBusyChanged();
}

function updateBusyOverlay() {
  const stage = $('#stage');
  if (!stage) return;
  let ov = $('.busy', stage);
  if (!busy) { if (ov) ov.remove(); return; }
  if (!ov) {
    ov = document.createElement('div');
    ov.className = 'busy';
    ov.innerHTML = '<div class="spinner"></div><div class="t"></div><button class="btn small" type="button">취소</button>';
    $('button', ov).addEventListener('click', (e) => { e.stopPropagation(); cancelGen(); });
    stage.appendChild(ov);
  }
  const secs = Math.floor((Date.now() - genStartedAt) / 1000);
  $('.t', ov).textContent = `생성 중… ${secs}초`;
}

function showResult(blob, meta) {
  if (current.url) URL.revokeObjectURL(current.url);
  current = { url: URL.createObjectURL(blob), blob, meta };
  if (currentTab === 'generate') {
    renderStage();
    renderGenMeta();
  }
}

async function makeThumb(blob) {
  const bmp = await createImageBitmap(blob);
  const w = 240;
  const h = Math.round((bmp.height / bmp.width) * w);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  c.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close && bmp.close();
  return new Promise((res) => c.toBlob((b) => res(b), 'image/jpeg', 0.8));
}

async function saveHistory(blob, meta) {
  const thumb = await makeThumb(blob);
  await db.historyAdd({ time: meta.time, image: blob, thumb, meta });
}

async function mockImage(w, h, prompt, seed) {
  await sleep(900);
  const c = document.createElement('canvas');
  c.width = Math.round(w / 2);
  c.height = Math.round(h / 2);
  const g = c.getContext('2d');
  const hue = seed % 360;
  const grad = g.createLinearGradient(0, 0, c.width, c.height);
  grad.addColorStop(0, `hsl(${hue},55%,35%)`);
  grad.addColorStop(1, `hsl(${(hue + 80) % 360},55%,18%)`);
  g.fillStyle = grad;
  g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = 'rgba(255,255,255,.9)';
  g.font = 'bold 28px sans-serif';
  g.fillText('TEST MODE', 20, 44);
  g.font = '14px sans-serif';
  const words = prompt.split(', ');
  let y = 76;
  let line = '';
  for (const w0 of words) {
    if ((line + w0).length > 38) { g.fillText(line, 20, y); y += 20; line = ''; if (y > c.height - 20) break; }
    line += `${w0}, `;
  }
  if (y <= c.height - 20) g.fillText(line, 20, y);
  return new Promise((res) => c.toBlob((b) => res(b), 'image/png'));
}

async function refreshUsage(force) {
  const badge = $('#usageBadge');
  const token = getToken();
  if (!token) {
    usageInfo = null;
    badge.textContent = S.gen.mock ? '테스트 모드' : '토큰 없음';
    badge.classList.remove('ok');
    return;
  }
  if (!force && Date.now() - usageAt < 30000) return;
  usageAt = Date.now();
  try {
    usageInfo = await fetchSubscription(token);
    const parts = [usageInfo.tier, `Anlas ${fmt(usageInfo.anlas)}`];
    if (usageInfo.usage !== null) parts.push(`V5 ${usageInfo.usage}%`);
    badge.textContent = parts.join(' · ');
    badge.classList.add('ok');
  } catch (e) {
    badge.textContent = e.status === 401 ? '토큰 오류' : '계정 확인 실패';
    badge.classList.remove('ok');
  }
}
$('#usageBadge').addEventListener('click', () => { refreshUsage(true); toast('계정 정보를 새로 불러옵니다'); });

// ---------------------------------------------------------------- 생성 화면
function renderGenerate() {
  const v = $('#view-generate');
  const needSetup = !pool || (!getToken() && !S.gen.mock);
  v.innerHTML = `
    ${needSetup ? onboardingHtml() : ''}
    <div class="stage" id="stage"></div>
    <div class="meta-line" id="genMeta"></div>
    <div class="card" id="promptCard"></div>
    <div class="card" id="bgCard"></div>
    <div class="card" id="charCard"></div>
    <details class="card" id="previewCard">
      <summary>최종 프롬프트 미리보기</summary>
      <div class="mono" id="finalPreview"></div>
      <div class="row" style="margin-top:10px"><button class="btn small" id="copyPrompt" type="button">복사</button></div>
    </details>
    <div class="actionbar" id="actionbar"></div>`;
  renderStage();
  renderGenMeta();
  updatePromptCard();
  renderBgCard();
  renderCharCard();
  renderActionBar();
  $('#previewCard').addEventListener('toggle', updatePreview);
  $('#copyPrompt').addEventListener('click', async () => {
    const b = buildPreview();
    try { await navigator.clipboard.writeText(b.prompt); toast('복사했습니다'); } catch { toast('복사하지 못했습니다', true); }
  });
  const goto = $('[data-goto]', v);
  if (goto) $$('[data-goto]', v).forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.goto)));
}

function onboardingHtml() {
  const hasToken = !!getToken() || S.gen.mock;
  const step = (done, text, tab) => `<div class="switch-row"><span>${done ? '✅' : '⬜'} ${text}</span>
    ${done ? '' : `<button class="btn small" type="button" data-goto="${tab}">열기</button>`}</div>`;
  return `<div class="card"><h2>처음 설정</h2>
    ${step(hasToken, 'NovelAI 영구 토큰 넣기', 'settings')}
    ${poolState === 'downloading'
    ? `<div class="switch-row"><span>⏳ <span data-pool-progress>${poolProgressText()}</span></span></div>`
    : step(!!pool, pool ? `프롬프트 풀 ${fmt(pool.count)}개 준비됨` : poolState === 'loading' ? '프롬프트 풀 읽는 중…' : '프롬프트 풀 받기', 'settings')}
    <p class="hint">프롬프트 풀(약 16MB)과 NAIA 프리셋은 앱에 들어 있어 처음 한 번 자동으로 받습니다. 토큰만 넣으면 됩니다.</p></div>`;
}

function renderStage() {
  const stage = $('#stage');
  if (!stage) return;
  stage.innerHTML = current.url
    ? `<img src="${current.url}" alt="생성 결과">`
    : `<div class="placeholder">🎲 랜덤 → 생성을 누르면<br>여기에 그림이 나옵니다</div>`;
  const img = $('img', stage);
  if (img) img.addEventListener('click', () => openViewer({ blob: current.blob, url: current.url, meta: current.meta }));
  updateBusyOverlay();
}

function artistCountText() {
  try {
    const n = countPromptArtists(buildPreview().prompt);
    return n ? `${n}명` : '없음';
  } catch { return '보기'; }
}

function renderGenMeta() {
  const el = $('#genMeta');
  if (!el) return;
  const p = currentParams();
  const cost = costHint(p);
  const today = S.stats.day === todayKey() ? S.stats.count : 0;
  const label = MODELS[normalizeModelKey(p.model)].label;
  const sizeText = S.gen.autoRes ? '원본 비율' : S.gen.rndRes ? '랜덤 해상도' : `${p.width}×${p.height}`;
  el.innerHTML = `
    <span class="pill">${esc(label)}</span>
    <span class="pill">${esc(sizeText)}</span>
    <span class="pill">${S.gen.seedFixed ? `시드 고정 ${S.gen.seed || ''}` : (current.meta ? `시드 ${current.meta.seed}` : '랜덤 시드')}</span>
    <span class="pill ${cost.kind}">${cost.text}</span>
    <span class="pill">오늘 ${fmt(today)}장</span>
    <button type="button" class="pill pill-btn" id="artPeek">🎨 작가 ${artistCountText()}</button>`;
  $('#artPeek', el).addEventListener('click', () => openPromptArtists(buildPreview().prompt));
}

const MODE_SEG = () => `<div class="row mode-seg">
    <button type="button" class="toggle ${isCompose() ? '' : 'on'}" data-mode="random">🎲 랜덤 풀</button>
    <button type="button" class="toggle ${isCompose() ? 'on' : ''}" data-mode="compose">🧩 직접 조합</button></div>`;

function bindModeSeg(card) {
  $$('[data-mode]', card).forEach((b) => b.addEventListener('click', async () => {
    if (S.gen.mode === b.dataset.mode) return;
    S.gen.mode = b.dataset.mode;
    save();
    if (isCompose()) loadScene().catch(() => {});
    updatePromptCard();
    renderBgCard();
    renderActionBar();
  }));
}

function openComposeEditor() {
  openComposer((gen) => {
    if (currentTab !== 'generate') return;
    updatePromptCard();
    renderCharCard();
    if (gen) {
      if (S.gen.auto) startAuto(); else if (!busy) generateOnce();
    }
  });
}

function renderComposePromptCard(card) {
  const scenes = S.scenes || [];
  card.innerHTML = `${MODE_SEG()}
    <div class="row between" style="margin-top:10px"><h2 style="margin:0">직접 조합</h2>
      <button class="btn small primary" type="button" id="composeEdit">🧩 조합 편집</button></div>
    <div class="dz-sel" id="composeSummary" style="margin-top:8px"><div class="hint">읽는 중…</div></div>
    <div class="mono" id="composeBody" style="margin-top:8px"></div>
    <div class="row" style="margin-top:8px;gap:6px">
      <button class="btn small" type="button" id="sceneSave">조합 저장</button>
      <button class="btn small" type="button" id="sceneLoad">저장된 조합 (${scenes.length})</button>
    </div>
    <p class="hint">랜덤 풀 대신 고른 태그로 그립니다. 선행 · 후행 프롬프트와 캐릭터는 그대로 붙습니다.</p>`;
  bindModeSeg(card);
  renderComposeCard(card, { onChange: updatePreview, onOpen: openComposeEditor });
  $('#sceneSave', card).addEventListener('click', () => {
    const c = compose();
    if (composeEmpty()) { toast('조합이 비어 있습니다', true); return; }
    const name = (prompt('조합 이름', '새 장면') || '').trim();
    if (!name) return;
    S.scenes = (S.scenes || []).filter((x) => x.name !== name);
    S.scenes.unshift({ name, time: Date.now(), compose: JSON.parse(JSON.stringify({ sel: c.sel, rand: c.rand, extra: c.extra, count: c.count })) });
    save();
    updatePromptCard();
    toast(`'${name}' 으로 저장했습니다`);
  });
  $('#sceneLoad', card).addEventListener('click', openSavedScenes);
}

function openSavedScenes() {
  const list = S.scenes || [];
  const sum = (x) => {
    const tags = Object.values(x.compose.sel || {}).flat();
    return [x.compose.count && x.compose.count !== 'auto' ? x.compose.count : '', ...tags, x.compose.extra].filter(Boolean).join(', ');
  };
  openSheet(`
    <h3>저장된 조합</h3>
    <div>${list.map((x, i) => `<div class="result-item"><div class="grow"><div class="name">${esc(x.name)}</div>
      <div class="sub">${esc(sum(x)) || '(🎲 만)'}</div></div>
      <div class="col"><button class="btn small" type="button" data-load="${i}">불러오기</button>
      <button class="btn small danger" type="button" data-del="${i}">삭제</button></div></div>`).join('') || '<div class="empty">저장된 조합이 없습니다</div>'}</div>
    <div class="row" style="margin-top:12px"><button class="btn" type="button" id="ssClose">닫기</button></div>`, (sheet) => {
    $$('[data-load]', sheet).forEach((b) => b.addEventListener('click', () => {
      const x = list[Number(b.dataset.load)];
      Object.assign(compose(), JSON.parse(JSON.stringify(x.compose)), { rolled: {} });
      save();
      closeModal();
      updatePromptCard();
      toast(`'${x.name}' 을 불러왔습니다`);
    }));
    $$('[data-del]', sheet).forEach((b) => b.addEventListener('click', () => {
      const x = list[Number(b.dataset.del)];
      if (!confirm(`'${x.name}' 조합을 지울까요?`)) return;
      S.scenes = list.filter((y) => y !== x);
      save();
      closeModal();
      updatePromptCard();
    }));
    $('#ssClose', sheet).addEventListener('click', () => closeModal());
  });
}

function updatePromptCard() {
  const card = $('#promptCard');
  if (!card) return;
  if (isCompose()) { renderComposePromptCard(card); return; }
  const c = S.current;
  const removed = c.removed || [];
  const ratingName = (RATING_INFO.find((r) => r[0] === c.rating) || [])[2] || '';
  const orig = c.orig || {};
  const origBits = [orig.character && `캐릭터 ${orig.character}`, orig.artist && `작가 ${orig.artist}`,
    orig.copyright && `작품 ${orig.copyright}`].filter(Boolean);
  card.innerHTML = `${MODE_SEG()}
    <div class="row between" style="margin-top:10px">
      <h2 style="margin:0">랜덤 프롬프트 <small id="poolCount">${poolCountText()}</small></h2>
      ${c.rating ? `<span class="pill">${esc(c.rating.toUpperCase())} ${esc(ratingName)}</span>` : ''}
    </div>
    <textarea id="bodyText" rows="5" placeholder="🎲 랜덤을 누르면 풀에서 프롬프트를 하나 꺼냅니다. 직접 적어도 됩니다.">${esc(c.body)}</textarea>
    ${origBits.length ? `<p class="hint">원본: ${esc(origBits.join(' · '))}</p>` : ''}
    ${(c.source || []).length ? `<p class="hint">앞에 붙음: ${esc(c.source.join(', '))}</p>` : ''}
    ${removed.length ? `<details style="margin-top:8px"><summary class="hint">걸러진 태그 ${removed.length}개 (눌러서 되돌리기)</summary>
      <div class="chipbox" style="margin-top:8px">${removed.map((t, i) => `<button type="button" class="chip removed" data-restore="${i}">${esc(t)}</button>`).join('')}</div>
    </details>` : ''}`;
  bindModeSeg(card);
  $('#bodyText').addEventListener('input', (e) => {
    S.current.body = e.target.value;
    save();
    updatePreview();
  });
  $$('[data-restore]', card).forEach((b) => b.addEventListener('click', () => {
    const i = Number(b.dataset.restore);
    const tag = S.current.removed[i];
    S.current.removed.splice(i, 1);
    S.current.body = [S.current.body, tag].filter(Boolean).join(', ');
    save();
    updatePromptCard();
  }));
  updatePreview();
}

function poolCountText() {
  if (poolState === 'loading') return '풀 읽는 중…';
  if (!pool) return poolState === 'downloading' ? '풀 받는 중…' : '풀 없음';
  return `${fmt(filtered.length)} / ${fmt(pool.count)}`;
}

// ---------------------------------------------------------------- 저장된 배경
function fillBgThumbs(root) {
  $$('[data-bgthumb]', root).forEach(async (el) => {
    const url = await ownUrl(el.dataset.bgthumb).catch(() => null);
    if (url) $('img', el).src = url; else el.classList.add('noimg');
  });
}

function bgRowHtml(b, extra = '') {
  return `<div class="result-item bg-item"><span class="bgthumb" data-bgthumb="${esc(b.id)}"><img alt="" decoding="async"></span>
    <div class="grow" style="min-width:0"><div class="name">${esc(b.name || '이름 없음')}</div><div class="sub bg-sub">${esc(b.prompt)}</div></div>${extra}</div>`;
}

function renderBgCard() {
  const card = $('#bgCard');
  if (!card) return;
  const bg = activeBg();
  const list = S.backgrounds || [];
  card.innerHTML = `<div class="row between"><h2 style="margin:0">배경 ${bg ? '' : '<small>(본문 그대로)</small>'}</h2>
      <button class="btn small" type="button" id="bgPick">${bg ? '바꾸기' : '고르기'}</button></div>
    ${bg ? `${bgRowHtml(bg, '<button class="btn small" type="button" id="bgOff">빼기</button>')}
      <p class="hint" style="margin:0">${isCompose() ? "조합의 '배경' 분류 대신 이 배경을 넣습니다." : '랜덤 본문의 배경 태그(장소 · 하늘 · 날씨 · 시간)를 빼고 이 배경을 넣습니다.'} 선행 · 후행 프롬프트의 simple background 같은 배경 처리 태그도 뺍니다.</p>`
    : `<p class="hint" style="margin:6px 0 0">${list.length ? `저장된 배경 ${list.length}개 · 고르면 본문의 배경을 그 배경으로 바꿉니다.` : '캐릭터 탭의 🏞️ 배경 디자인에서 배경을 만들어 고정할 수 있습니다.'}</p>`}`;
  fillBgThumbs(card);
  $('#bgPick', card).addEventListener('click', openBgPicker);
  const off = $('#bgOff', card);
  if (off) off.addEventListener('click', () => { S.gen.bg = null; save(); renderBgCard(); updatePreview(); });
  if (bg && !sceneNow()) loadScene().then(updatePreview).catch(() => {});
}

function useBg(id) {
  S.gen.bg = id;
  save();
  if (id) loadScene().then(updatePreview).catch(() => {});
  if (currentTab === 'generate') { renderBgCard(); updatePreview(); }
}

function openBgPicker() {
  const list = S.backgrounds || [];
  openSheet(`
    <h3>배경 고르기</h3>
    <div>
      <div class="result-item bg-item"><span class="bgthumb none">없음</span><div class="grow"><div class="name">고정 안 함</div>
        <div class="sub">랜덤 본문 · 조합의 배경을 그대로 씁니다</div></div>
        <button class="btn small ${S.gen.bg ? '' : 'primary'}" type="button" data-usebg="">${S.gen.bg ? '고르기' : '쓰는 중'}</button></div>
      ${list.map((b) => bgRowHtml(b, `<button class="btn small ${S.gen.bg === b.id ? 'primary' : ''}" type="button" data-usebg="${esc(b.id)}">${S.gen.bg === b.id ? '쓰는 중' : '고르기'}</button>`)).join('')}
    </div>
    <div class="row" style="margin-top:12px">
      <button class="btn primary" type="button" id="bpNew">🏞️ 새 배경 디자인</button>
      <button class="btn" type="button" id="bpClose">닫기</button></div>`, (sheet) => {
    fillBgThumbs(sheet);
    $$('[data-usebg]', sheet).forEach((b) => b.addEventListener('click', () => { closeModal(); useBg(b.dataset.usebg || null); }));
    $('#bpNew', sheet).addEventListener('click', () => {
      openBgDesigner(null, (i) => useBg(S.backgrounds[i].id));
    });
    $('#bpClose', sheet).addEventListener('click', () => closeModal());
  });
}

function renderBgList() {
  const box = $('#bgList');
  if (!box) return;
  const list = S.backgrounds || [];
  $('#bgCount').textContent = list.length ? `${list.length}개` : '';
  box.innerHTML = list.map((b, i) => bgRowHtml(b, `<div class="col" style="gap:6px">
      <button class="btn small ${S.gen.bg === b.id ? 'primary' : ''}" type="button" data-bguse="${i}">${S.gen.bg === b.id ? '쓰는 중' : '쓰기'}</button>
      <div class="row" style="gap:6px"><button class="btn small" type="button" data-bgedit="${i}" aria-label="디자인으로 편집">🎨</button>
      <button class="btn small danger" type="button" data-bgdel="${i}" aria-label="삭제">✕</button></div></div>`)).join('')
    || '<div class="hint" style="margin:0">🏞️ 새 배경 디자인으로 만든 배경이 여기에 모입니다.</div>';
  fillBgThumbs(box);
  $$('[data-bguse]', box).forEach((b) => b.addEventListener('click', () => {
    const x = list[Number(b.dataset.bguse)];
    useBg(S.gen.bg === x.id ? null : x.id);
    renderBgList();
  }));
  $$('[data-bgedit]', box).forEach((b) => b.addEventListener('click', () => {
    openBgDesigner(Number(b.dataset.bgedit), () => { if (currentTab === 'character') renderBgList(); });
  }));
  $$('[data-bgdel]', box).forEach((b) => b.addEventListener('click', () => {
    const x = list[Number(b.dataset.bgdel)];
    if (!confirm(`'${x.name || '이름 없음'}' 배경을 지울까요?`)) return;
    removeOwnThumb(x.id);
    S.backgrounds = list.filter((y) => y !== x);
    if (S.gen.bg === x.id) S.gen.bg = null;
    save();
    renderBgList();
  }));
}

// 캐릭터 위치: NovelAI 웹의 'AI 선택' 을 끄면 캐릭터마다 5×5 칸 중 하나에 놓는다.
const POS_COLORS = ['#ff9f43', '#54a0ff', '#1dd1a1', '#ff6b9d', '#c48bff', '#feca57'];
let posActive = 0;

/** 실제로 생성에 들어가는 캐릭터(켜짐 · 프롬프트 있음 · 앞의 6명). */
function sentChars() {
  return S.useCharacters ? S.characters.filter((c) => c.enabled && String(c.prompt || '').trim()).slice(0, 6) : [];
}

// 가운데부터 바깥으로 - 빈 칸을 찾을 때의 순서
const POS_ORDER = [3, 2, 4, 1, 5].flatMap((r) => ['C', 'B', 'D', 'A', 'E'].map((col) => `${col}${r}`));

/** 직접 배치에서 자리가 없는 캐릭터를 빈 칸에 놓는다(이미 놓인 칸은 피한다). 바뀌었으면 true. */
function ensurePositions(list) {
  const used = new Set(list.map((c) => c.pos).filter(Boolean));
  const order = [...posSpread(list.length), ...POS_ORDER];
  let changed = false;
  for (const c of list) {
    if (c.pos) continue;
    c.pos = order.find((k) => !used.has(k)) || 'C3';
    used.add(c.pos);
    changed = true;
  }
  return changed;
}

/** '나란히': 가운데 줄에 고르게 다시 놓는다. */
function spreadPositions(list) {
  const spots = posSpread(list.length);
  list.forEach((c, i) => { c.pos = spots[i]; });
}

function posBoardHtml(list) {
  const [w, h] = resolveResolutionPreview();
  const width = w <= h ? Math.round(230 * w / h) : 300;
  const cells = [];
  for (let r = 1; r <= 5; r++) {
    for (const col of POS_COLS) {
      const key = `${col}${r}`;
      const here = list.map((c, i) => [c, i]).filter(([c]) => (c.pos || 'C3') === key);
      cells.push(`<button type="button" class="pos-cell" data-pos="${key}" aria-label="${key}">
        ${here.length ? here.map(([, i]) => `<b style="background:${POS_COLORS[i]}">${i + 1}</b>`).join('') : `<i>${key}</i>`}</button>`);
    }
  }
  const count = {};
  list.forEach((c) => { count[c.pos] = (count[c.pos] || 0) + 1; });
  const dup = Object.keys(count).filter((k) => count[k] > 1);
  return `<div class="pos-board" style="width:${width}px;aspect-ratio:${w}/${h}">${cells.join('')}</div>
    ${dup.length ? `<p class="hint" style="color:var(--warn);margin:6px 0 0;text-align:center">⚠ ${esc(dup.join(', '))} 칸에 두 명 이상이 겹쳐 있습니다</p>` : ''}
    <div class="chipbox pos-chars">${list.map((c, i) => `<button type="button" class="toggle small ${i === posActive ? 'on' : ''}" data-pa="${i}">
      <b class="dot" style="background:${POS_COLORS[i]}">${i + 1}</b> ${esc(charLabel(c))} <small>${esc(c.pos || 'C3')}</small></button>`).join('')}</div>
    <div class="row" style="gap:6px;margin-top:6px"><span class="hint grow" style="margin:0">캐릭터를 고르고 칸을 누르세요 (${w}×${h} 기준)</span>
      <button class="btn small" type="button" id="posSpread">나란히</button></div>`;
}

function renderCharCard() {
  const card = $('#charCard');
  if (!card) return;
  const enabled = S.characters.filter((c) => c.enabled);
  const list = sentChars();
  if (posActive >= list.length) posActive = 0;
  const v3 = MODELS[normalizeModelKey(preset().model)].profile === 'v3';
  if (S.charPos && !v3 && ensurePositions(list)) save();
  card.innerHTML = `
    <div class="row between"><h2 style="margin:0">캐릭터 ${S.useCharacters ? '' : '<small>(꺼짐)</small>'}</h2>
      <button class="btn small" type="button" id="gotoChars">편집</button></div>
    <div class="chipbox" style="margin-top:8px">
      ${S.characters.length ? S.characters.map((c, i) => `<button type="button" class="toggle ${c.enabled ? 'on' : ''}" data-ci="${i}">${esc(charLabel(c))}</button>`).join('')
        : '<span class="hint">캐릭터 탭에서 고정할 캐릭터를 추가하세요</span>'}
    </div>
    ${enabled.length > 6 ? '<p class="hint" style="color:var(--warn)">켜진 캐릭터가 6명을 넘어 앞의 6명만 들어갑니다</p>' : ''}
    ${list.length && v3 ? '<p class="hint" style="color:var(--warn)">V3 모델은 캐릭터 칸이 없어 켜진 캐릭터가 들어가지 않습니다</p>' : ''}
    ${list.length && !v3 ? `<div class="row pos-mode" style="margin-top:10px"><span class="hint" style="margin:0">위치</span>
      <button type="button" class="toggle small ${S.charPos ? '' : 'on'}" data-pm="ai">AI 선택</button>
      <button type="button" class="toggle small ${S.charPos ? 'on' : ''}" data-pm="custom">직접 배치</button></div>
      ${S.charPos ? posBoardHtml(list) : ''}` : ''}`;
  $('#gotoChars').addEventListener('click', () => switchTab('character'));
  $$('[data-ci]', card).forEach((b) => b.addEventListener('click', () => {
    const c = S.characters[Number(b.dataset.ci)];
    c.enabled = !c.enabled;
    if (c.enabled && S.charPos) ensurePositions(sentChars());
    save();
    renderCharCard();
    updatePreview();
  }));
  $$('[data-pm]', card).forEach((b) => b.addEventListener('click', () => {
    S.charPos = b.dataset.pm === 'custom';
    if (S.charPos) ensurePositions(list);
    save();
    renderCharCard();
    updatePreview();
  }));
  $$('[data-pa]', card).forEach((b) => b.addEventListener('click', () => { posActive = Number(b.dataset.pa); renderCharCard(); }));
  $$('[data-pos]', card).forEach((b) => b.addEventListener('click', () => {
    const c = list[posActive];
    if (!c) return;
    c.pos = b.dataset.pos;
    posActive = (posActive + 1) % list.length; // 다음 캐릭터를 바로 놓을 수 있게
    save();
    renderCharCard();
    updatePreview();
  }));
  const sp = $('#posSpread', card);
  if (sp) sp.addEventListener('click', () => { spreadPositions(list); save(); renderCharCard(); updatePreview(); });
}

function charLabel(c) {
  if (c.name) return c.name;
  const tags = splitList(c.prompt);
  if (tags.length > 1 && /^(girl|boy|other|1girl|1boy)$/i.test(tags[0])) return tags[1];
  return tags[0] || '(빈 슬롯)';
}

function buildPreview() {
  const { body, source } = bodyNow();
  return assemble({ preset: presetForGen(), body, source, characters: S.characters,
    useCharacters: S.useCharacters, wildcards: S.wildcards, expand: false, positions: !!S.charPos });
}

function updatePreview() {
  const el = $('#finalPreview');
  if (!el || !$('#previewCard').open) return;
  const b = buildPreview();
  const p = currentParams();
  const lines = [`[프롬프트]\n${b.prompt}`];
  b.characters.forEach((c, i) => lines.push(`[캐릭터 ${i + 1}${c.pos ? ` · 위치 ${c.pos}` : ''}]\n${c.prompt}${c.uc ? `\n  UC: ${c.uc}` : ''}`));
  lines.push(`[네거티브]\n${MODELS[normalizeModelKey(p.model)].noNegative ? '(이 모델은 네거티브를 쓰지 않습니다)' : b.negative}`);
  lines.push(`[설정] ${p.model} · ${p.steps}스텝 · CFG ${p.cfg} · rescale ${p.rescale} · ${p.sampler} · ${p.scheduler}`);
  el.textContent = lines.join('\n\n');
}

function renderActionBar() {
  const bar = $('#actionbar');
  if (!bar) return;
  const g = S.gen;
  const chip = (key, label) => `<button type="button" class="toggle ${g[key] ? 'on' : ''}" data-gk="${key}">${label}</button>`;
  const mainBtn = autoRunning
    ? `<button class="btn danger" type="button" id="btnStop">■ 정지 (${autoDone}${g.autoMax ? `/${g.autoMax}` : ''})</button>`
    : `<button class="btn primary" type="button" id="btnGen" ${busy ? 'disabled' : ''}>${g.auto ? '▶ 자동 생성 시작' : '▶ 생성'}</button>`;
  bar.innerHTML = `<div class="inner">
    <div class="chips">
      ${chip('auto', '자동 생성')}${chip('promptFixed', '프롬프트 고정')}${chip('seedFixed', '시드 고정')}
      ${chip('rndRes', '랜덤 해상도')}${chip('autoRes', '원본 비율')}
    </div>
    <div class="main">
      <button class="btn" type="button" id="btnRandom" ${autoRunning ? 'disabled' : ''}>${isCompose() ? '🎲 다시 뽑기' : '🎲 랜덤'}</button>
      ${mainBtn}
    </div></div>`;
  $$('[data-gk]', bar).forEach((b) => b.addEventListener('click', () => {
    const k = b.dataset.gk;
    g[k] = !g[k];
    if (k === 'seedFixed' && g.seedFixed && !g.seed) g.seed = randomSeed();
    save();
    renderActionBar();
    renderGenMeta();
  }));
  $('#btnRandom').addEventListener('click', () => nextPrompt());
  const gen = $('#btnGen');
  if (gen) gen.addEventListener('click', () => (g.auto ? startAuto() : generateOnce()));
  const stop = $('#btnStop');
  if (stop) stop.addEventListener('click', stopAuto);
}

// ---------------------------------------------------------------- 필터 화면
function renderFilter() {
  const v = $('#view-filter');
  const f = S.filter;
  const counts = pool ? pool.info().ratingCounts : {};
  v.innerHTML = `
    <div class="card">
      <div class="row between"><h2 style="margin:0">결과</h2><b class="stat" id="filterCount">${poolCountText()}</b></div>
      ${filterMissing.length ? `<p class="hint" style="color:var(--warn)">풀에 없는 포함 태그: ${esc(filterMissing.join(', '))}</p>` : ''}
      ${!pool ? '<p class="hint">프롬프트 풀을 불러오면 여기서 거를 수 있습니다.</p>' : ''}
    </div>
    <div class="card"><h2>등급 <small>Danbooru rating</small></h2>
      <div class="rating-grid">${RATING_INFO.map(([k, l, n]) => `<button type="button" class="toggle ${f.ratings.includes(k) ? 'on' : ''}" data-rating="${k}"><b>${l}</b><span>${n}</span>${counts[k] ? `<small>${fmt(counts[k])}</small>` : ''}</button>`).join('')}</div>
      <p class="hint">G 일반 · S 약한 선정성 · Q 노출(성행위 없음) · E 성인물</p>
    </div>
    <div class="card"><h2>포함 태그 <small>모두 들어 있는 것만</small></h2>
      <div class="chipbox" id="incChips"></div>
      <input type="search" id="incInput" placeholder="태그 검색 (한글 가능) · Enter 로 추가" style="margin-top:8px" autocomplete="off">
      <div class="suggest" id="incSuggest" hidden></div>
    </div>
    <div class="card"><h2>제외 태그 <small>하나라도 있으면 뺌</small></h2>
      <div class="chipbox" id="excChips"></div>
      <input type="search" id="excInput" placeholder="태그 검색 (한글 가능) · Enter 로 추가" style="margin-top:8px" autocomplete="off">
      <div class="suggest" id="excSuggest" hidden></div>
      <div class="row" style="margin-top:8px"><button class="btn small" type="button" id="addRecommended">추천 제외 태그 넣기</button></div>
    </div>
    <div class="card"><h2>최소 점수 <small>Danbooru score</small></h2>
      <input type="number" id="minScore" min="0" step="1" value="${Number(f.minScore) || 0}">
      <p class="hint">높일수록 인기 있던 그림의 조합만 남습니다.</p>
    </div>`;
  const refresh = () => {
    applyFilter();
    save();
    $('#filterCount').textContent = poolCountText();
  };
  $$('[data-rating]', v).forEach((b) => b.addEventListener('click', () => {
    const k = b.dataset.rating;
    f.ratings = f.ratings.includes(k) ? f.ratings.filter((x) => x !== k) : [...f.ratings, k];
    b.classList.toggle('on', f.ratings.includes(k));
    refresh();
  }));
  const chipRender = (boxId, list) => {
    const box = $(boxId, v);
    box.innerHTML = list.length ? list.map((t, i) => `<span class="chip">${esc(t)}${pool && pool.ko[pool.tagIndex.get(t)] ? ` <small class="hint" style="margin:0">${esc(pool.ko[pool.tagIndex.get(t)].split(',')[0])}</small>` : ''}<button type="button" data-del="${i}" aria-label="${esc(t)} 빼기">×</button></span>`).join('')
      : '<span class="hint">없음</span>';
    $$('[data-del]', box).forEach((b) => b.addEventListener('click', () => {
      list.splice(Number(b.dataset.del), 1);
      chipRender(boxId, list);
      refresh();
      if (boxId === '#incChips') renderFilter();
    }));
  };
  chipRender('#incChips', f.include);
  chipRender('#excChips', f.exclude);
  bindTagInput($('#incInput', v), $('#incSuggest', v), (tag) => {
    if (!f.include.includes(tag)) f.include.push(tag);
    renderFilter();
    refresh();
  });
  bindTagInput($('#excInput', v), $('#excSuggest', v), (tag) => {
    if (!f.exclude.includes(tag)) f.exclude.push(tag);
    chipRender('#excChips', f.exclude);
    refresh();
  });
  $('#addRecommended').addEventListener('click', () => {
    for (const t of RECOMMENDED_EXCLUDE) if (!f.exclude.includes(t)) f.exclude.push(t);
    chipRender('#excChips', f.exclude);
    refresh();
  });
  $('#minScore').addEventListener('change', (e) => { f.minScore = Math.max(0, Number(e.target.value) || 0); refresh(); });
}

function bindTagInput(input, box, onPick) {
  let timer = null;
  const pick = (tag) => {
    input.value = '';
    box.hidden = true;
    onPick(normalizeTag(tag));
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const q = input.value.trim();
      if (!q || !pool) { box.hidden = true; return; }
      const res = pool.searchTags(q, 25);
      box.innerHTML = res.map((r) => `<button type="button" data-tag="${esc(r.tag)}"><span>${esc(r.tag)}</span><span class="ko">${esc(r.ko)}</span></button>`).join('')
        || '<div class="empty">결과 없음 · Enter 로 그대로 추가</div>';
      box.hidden = false;
      $$('[data-tag]', box).forEach((b) => b.addEventListener('click', () => pick(b.dataset.tag)));
    }, 120);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && input.value.trim()) {
      e.preventDefault();
      pick(input.value);
    }
  });
}

// ---------------------------------------------------------------- 프롬프트 화면
function renderPrompt() {
  const v = $('#view-prompt');
  const p = preset();
  const wcNames = Object.keys(S.wildcards).sort();
  v.innerHTML = `
    <div class="card"><h2>프리셋</h2>
      <select id="presetSel">${S.presets.map((x) => `<option ${x.name === p.name ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
      <div class="row" style="margin-top:8px">
        <button class="btn small" type="button" data-pa="new">새로</button>
        <button class="btn small" type="button" data-pa="dup">복제</button>
        <button class="btn small" type="button" data-pa="rename">이름 변경</button>
        <button class="btn small danger" type="button" data-pa="del">삭제</button>
      </div>
      <p class="hint">프리셋에는 고정 프롬프트 · 특징 제거 · Auto-Hide · 모델 설정이 함께 들어갑니다.</p>
    </div>
    <div class="card stack"><h2>고정 프롬프트</h2>
      ${pfField('prefix', '선행 고정 (작가 · 스타일)', 4)}
      ${pfField('postfix', '후행 고정 (품질)', 3)}
      ${pfField('negative', '네거티브', 3)}
    </div>
    <div class="card"><h2>특징 제거 <small>켠 항목은 랜덤 프롬프트에서 빠집니다</small></h2>
      <div class="toggle-grid">${PE_OPTIONS.map(([k, l]) => `<button type="button" class="toggle ${p.pe[k] ? 'on' : ''}" data-pe="${k}">${l}</button>`).join('')}</div>
      <div class="switch-row" style="margin-top:10px"><span>감은 눈 맞추기<br><small class="hint" style="margin:0">본문에 closed eyes 가 있으면 캐릭터의 눈 색 태그를 뺍니다</small></span>${switchHtml('closedEyes', p.closedEyesSync !== false)}</div>
      <div class="row" style="margin-top:8px"><button class="btn small" type="button" id="reRefine" ${S.current.row === null || !pool ? 'disabled' : ''}>지금 랜덤 프롬프트에 다시 적용</button></div>
      <p class="hint">캐릭터를 고정하려면 캐릭터명 · 캐릭터 특징 · 색상을 켜고 캐릭터 탭에서 슬롯을 켜세요.</p>
    </div>
    <div class="card"><h2>Auto-Hide <small>싫은 태그만 낱개로 빼기</small></h2>
      ${pfField('autoHide', '', 4, true)}
      <p class="hint"><span class="kbd">tag</span> 정확히 일치 · <span class="kbd">__x__</span> x 가 들어간 태그 · <span class="kbd">_x</span> 단어가 x 로 시작 · <span class="kbd">~x</span> 보호</p>
    </div>
    <details class="card" id="wcCard"><summary>와일드카드 (${wcNames.length})</summary>
      <p class="hint" style="margin-top:0">프롬프트 어디서나 <span class="kbd">__이름__</span> 으로 쓰면 생성할 때 한 줄을 무작위로 고릅니다.</p>
      <div id="wcList">${wcNames.map((n) => `<div class="result-item"><div class="grow"><div class="name">__${esc(n)}__</div><div class="sub">${S.wildcards[n].length}줄 · ${esc(S.wildcards[n].slice(0, 3).join(' / '))}</div></div>
        <button class="btn small" type="button" data-wc-edit="${esc(n)}">편집</button></div>`).join('') || '<div class="hint">없음</div>'}</div>
      <div class="row" style="margin-top:10px"><button class="btn small" type="button" id="wcNew">새 와일드카드</button></div>
    </details>`;
  $('#presetSel').addEventListener('change', (e) => {
    S.active = e.target.value;
    save();
    renderPrompt();
  });
  $$('[data-pa]', v).forEach((b) => b.addEventListener('click', () => presetAction(b.dataset.pa)));
  $$('[data-pf]', v).forEach((t) => t.addEventListener('input', () => {
    preset()[t.dataset.pf] = t.value;
    save();
  }));
  $$('[data-find]', v).forEach((b) => b.addEventListener('click', () => openTagFinder($(`[data-pf="${b.dataset.find}"]`, v))));
  $$('[data-pe]', v).forEach((b) => b.addEventListener('click', () => {
    const k = b.dataset.pe;
    p.pe[k] = !p.pe[k];
    b.classList.toggle('on', p.pe[k]);
    save();
  }));
  $('#closedEyes').addEventListener('change', (e) => { p.closedEyesSync = e.target.checked; save(); });
  $('#reRefine').addEventListener('click', () => {
    if (S.current.row === null || !pool) return;
    applyRow(S.current.row);
    toast('지금 랜덤 프롬프트를 다시 걸렀습니다');
  });
  $$('[data-wc-edit]', v).forEach((b) => b.addEventListener('click', () => openWildcardEditor(b.dataset.wcEdit)));
  $('#wcNew').addEventListener('click', () => openWildcardEditor(''));
}

function pfField(key, label, rows, noFind = false) {
  const p = preset();
  return `<label class="field">${label ? `<span class="row between">${label}${noFind ? '' : `<button class="btn small" type="button" data-find="${key}">🔍 태그 찾기</button>`}</span>` : ''}
    <textarea data-pf="${key}" rows="${rows}" spellcheck="false">${esc(p[key])}</textarea></label>`;
}

function presetAction(action) {
  const p = preset();
  if (action === 'new' || action === 'dup') {
    const base = action === 'dup' ? JSON.parse(JSON.stringify(p)) : defaultPreset();
    let name = prompt('새 프리셋 이름', action === 'dup' ? `${p.name} 복사` : '새 프리셋');
    if (!name) return;
    name = name.trim();
    if (S.presets.some((x) => x.name === name)) { toast('같은 이름이 있습니다', true); return; }
    S.presets.push({ ...base, name });
    S.active = name;
  } else if (action === 'rename') {
    const name = (prompt('새 이름', p.name) || '').trim();
    if (!name || name === p.name) return;
    if (S.presets.some((x) => x.name === name)) { toast('같은 이름이 있습니다', true); return; }
    p.name = name;
    S.active = name;
  } else if (action === 'del') {
    if (S.presets.length <= 1) { toast('프리셋은 하나 이상 있어야 합니다', true); return; }
    if (!confirm(`'${p.name}' 프리셋을 지울까요?`)) return;
    S.presets = S.presets.filter((x) => x !== p);
    S.active = S.presets[0].name;
  }
  save();
  renderPrompt();
}

function openWildcardEditor(name) {
  const lines = name ? S.wildcards[name] || [] : [];
  openSheet(`
    <h3>${name ? '와일드카드 편집' : '새 와일드카드'}</h3>
    <label class="field"><span>이름 (__이름__ 으로 씀)</span><input type="text" id="wcName" value="${esc(name)}" autocomplete="off"></label>
    <label class="field" style="margin-top:10px"><span>한 줄에 하나씩</span><textarea id="wcLines" rows="10" spellcheck="false">${esc(lines.join('\n'))}</textarea></label>
    <div class="row" style="margin-top:12px">
      <button class="btn primary" type="button" id="wcSave">저장</button>
      ${name ? '<button class="btn danger" type="button" id="wcDel">삭제</button>' : ''}
      <button class="btn" type="button" id="wcClose">닫기</button>
    </div>`, (sheet) => {
    $('#wcSave', sheet).addEventListener('click', () => {
      const n = $('#wcName', sheet).value.trim().replace(/^_+|_+$/g, '');
      if (!n) { toast('이름을 적어주세요', true); return; }
      const list = $('#wcLines', sheet).value.split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
      if (name && name !== n) delete S.wildcards[name];
      S.wildcards[n] = list;
      save();
      closeModal();
      renderPrompt();
      $('#wcCard').open = true;
    });
    const del = $('#wcDel', sheet);
    if (del) del.addEventListener('click', () => {
      delete S.wildcards[name];
      save();
      closeModal();
      renderPrompt();
    });
    $('#wcClose', sheet).addEventListener('click', () => closeModal());
  });
}

function openTagFinder(target) {
  if (!pool) { toast('프롬프트 풀을 불러오면 태그를 찾을 수 있습니다', true); return; }
  let mode = 'tag';
  openSheet(`
    <h3>태그 찾기</h3>
    <div class="row" id="tfModes">
      <button type="button" class="toggle on" data-mode="tag">태그</button>
      <button type="button" class="toggle" data-mode="artist">작가</button>
      <button type="button" class="toggle" data-mode="character">캐릭터</button>
    </div>
    <input type="search" id="tfInput" placeholder="영어 일부 또는 한글" style="margin-top:10px" autocomplete="off">
    <div class="suggest" id="tfResults" hidden></div>
    <p class="hint">누르면 입력칸 끝에 붙습니다.</p>
    <div class="row" style="margin-top:10px"><button class="btn" type="button" id="tfClose">닫기</button></div>`, (sheet) => {
    const input = $('#tfInput', sheet);
    const box = $('#tfResults', sheet);
    const insert = (text) => {
      const cur = target.value.replace(/[\s,]+$/, '');
      target.value = cur ? `${cur}, ${text}` : text;
      target.dispatchEvent(new Event('input'));
      toast(`추가: ${text}`);
    };
    const search = () => {
      const q = input.value.trim();
      if (!q) { box.hidden = true; return; }
      let items = [];
      if (mode === 'tag') items = pool.searchTags(q, 30).map((r) => ({ value: r.tag, label: r.tag, sub: r.ko }));
      if (mode === 'artist') items = pool.searchArtists(q, 30).map((r) => ({ value: `artist:${r.name}`, label: r.name, sub: fmt(r.count) }));
      if (mode === 'character') items = pool.searchCharacters(q, 30).map((r) => ({ value: r.name, label: r.name, sub: r.ko || fmt(r.count) }));
      box.innerHTML = items.map((it, i) => `<button type="button" data-i="${i}"><span>${esc(it.label)}</span><span class="ko">${esc(it.sub)}</span></button>`).join('')
        || '<div class="empty">결과 없음</div>';
      box.hidden = false;
      $$('[data-i]', box).forEach((b) => b.addEventListener('click', () => insert(items[Number(b.dataset.i)].value)));
    };
    let timer = null;
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 120); });
    $$('[data-mode]', sheet).forEach((b) => b.addEventListener('click', () => {
      mode = b.dataset.mode;
      $$('[data-mode]', sheet).forEach((x) => x.classList.toggle('on', x === b));
      search();
    }));
    $('#tfClose', sheet).addEventListener('click', () => closeModal());
    input.focus();
  });
}

// ---------------------------------------------------------------- 캐릭터 화면
function renderCharacter() {
  const v = $('#view-character');
  v.innerHTML = `
    <div class="card"><div class="switch-row"><span><b>캐릭터 프롬프트 사용</b><br><small class="hint" style="margin:0">켜진 슬롯(최대 6)이 NovelAI 캐릭터 프롬프트로 들어갑니다 (V4 이상)</small></span>${switchHtml('useChars', S.useCharacters)}</div></div>
    <div class="card"><h2>캐릭터 디자인</h2>
      <p class="hint" style="margin-top:0">머리 · 눈 · 체형 · 종족 · 의상 · 소품을 썸네일로 골라 새 캐릭터를 만듭니다 (NAIA 캐릭터 파츠).</p>
      <button class="btn primary" type="button" id="newDesign" style="width:100%;margin-top:8px">🎨 새 캐릭터 디자인</button>
    </div>
    <div class="card designed-card"><h2>내가 디자인한 캐릭터 <small id="designedCount"></small></h2>
      <div id="designedSlots" class="stack"></div>
    </div>
    <div class="card"><h2>배경 디자인 <small id="bgCount"></small></h2>
      <p class="hint" style="margin-top:0">장소 · 하늘 · 사물 · 빛을 썸네일로 골라 배경을 만들고, 생성 탭에서 고정합니다 (NAIA 장면 태그).</p>
      <button class="btn primary" type="button" id="newBg" style="width:100%;margin-top:8px">🏞️ 새 배경 디자인</button>
      <div id="bgList" style="margin-top:8px"></div>
    </div>
    <div class="card"><h2>캐릭터 찾기 <small>${pool ? `${fmt(pool.characters.length)}명` : '풀 필요'}</small></h2>
      <input type="search" id="charSearch" placeholder="이름 (영어 일부 또는 한글)" autocomplete="off">
      <div id="charResults"></div>
      <p class="hint">추가하면 <span class="kbd">girl, 이름, 특징…</span> 형태로 새 슬롯이 생깁니다. 첫 태그는 성별이어야 합니다.</p>
    </div>
    <div id="slots" class="stack"></div>
    <div class="row"><button class="btn" type="button" id="addSlot">빈 슬롯 추가</button></div>`;
  $('#useChars').addEventListener('change', (e) => { S.useCharacters = e.target.checked; save(); });
  $('#newDesign').addEventListener('click', () => openDesigner(null, () => renderCharacter()));
  $('#newBg').addEventListener('click', () => openBgDesigner(null, () => { if (currentTab === 'character') renderBgList(); }));
  renderBgList();
  let timer = null;
  $('#charSearch').addEventListener('input', (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => renderCharResults(e.target.value), 150);
  });
  $('#addSlot').addEventListener('click', () => {
    S.characters.push({ id: uid(), name: '', prompt: 'girl, ', uc: '', enabled: true });
    save();
    renderSlots();
  });
  renderSlots();
}

function renderCharResults(q) {
  const box = $('#charResults');
  if (!pool || !q.trim()) { box.innerHTML = ''; return; }
  const res = pool.searchCharacters(q, 20);
  box.innerHTML = res.map((r, i) => `<div class="result-item"><div class="cthumb sm" data-artist="${esc(r.name)}"><img alt=""></div><div class="grow">
      <div class="name">${esc(r.name)} ${r.ko ? `<small class="hint" style="margin:0">${esc(r.ko)}</small>` : ''}</div>
      <div class="sub">${esc(r.features || '특징 정보 없음')} · ${fmt(r.count)}</div></div>
      <div class="row" style="flex-direction:column;gap:6px">
        <button class="btn small" type="button" data-add="${i}" data-g="girl">여자</button>
        <button class="btn small" type="button" data-add="${i}" data-g="boy">남자</button>
      </div></div>`).join('') || '<div class="empty">결과 없음</div>';
  fillResultThumbs(box);
  $$('[data-add]', box).forEach((b) => b.addEventListener('click', () => {
    const r = res[Number(b.dataset.add)];
    S.characters.unshift({ id: uid(), name: r.name, prompt: [b.dataset.g, r.name, r.features].filter(Boolean).join(', '), uc: '', enabled: true });
    save();
    renderSlots();
    toast(`${r.name} 슬롯을 추가했습니다`);
  }));
}

// 디자인 화면에서 새로 만든 캐릭터(designed)는 '내가 디자인한 캐릭터' 칸에, 나머지는 아래 슬롯 목록에 보인다.
// 둘 다 같은 S.characters 슬롯이라 켜 두면 똑같이 생성에 들어간다.
function prevInGroup(i) {
  const d = !!S.characters[i].designed;
  for (let j = i - 1; j >= 0; j--) if (!!S.characters[j].designed === d) return j;
  return -1;
}

function slotHtml(c, i) {
  return `
    <div class="slot ${c.enabled ? '' : 'off'}" data-slot="${i}">
      <div class="head">
        ${switchHtml(`slotOn${i}`, c.enabled, `data-on="${i}"`)}
        <input type="text" class="grow" data-cf="name" data-i="${i}" value="${esc(c.name)}" placeholder="이름 (메모)">
        <button class="btn small" type="button" data-design="${i}" aria-label="디자인으로 편집">🎨</button>
        <button class="btn small" type="button" data-up="${i}" aria-label="위로" ${prevInGroup(i) < 0 ? 'disabled' : ''}>↑</button>
        <button class="btn small danger" type="button" data-rm="${i}" aria-label="삭제">✕</button>
      </div>
      <div class="slot-body">
        <button type="button" class="cthumb" data-cthumb="${i}" aria-label="썸네일 크게 보기"><img alt="" decoding="async"><span class="ini">${esc((charLabel(c) || '?').slice(0, 1))}</span></button>
        <textarea data-cf="prompt" data-i="${i}" rows="3" spellcheck="false">${esc(c.prompt)}</textarea>
      </div>
      <details style="margin-top:6px"><summary class="hint">캐릭터 네거티브(UC)${c.uc ? ' · 있음' : ''}</summary>
        <textarea data-cf="uc" data-i="${i}" rows="2" spellcheck="false" style="margin-top:6px">${esc(c.uc)}</textarea></details>
    </div>`;
}

function renderSlots() {
  const box = $('#slots');
  if (!box) return;
  const designed = [];
  const others = [];
  S.characters.forEach((c, i) => (c.designed ? designed : others).push(slotHtml(c, i)));
  box.innerHTML = others.join('') || '<div class="card empty">캐릭터 슬롯이 없습니다</div>';
  const dbox = $('#designedSlots');
  if (dbox) {
    dbox.innerHTML = designed.join('') || '<div class="hint" style="margin:0">🎨 새 캐릭터 디자인으로 만든 캐릭터가 여기에 모입니다.</div>';
    $('#designedCount').textContent = designed.length ? `${designed.length}명` : '';
    bindSlots(dbox);
  }
  bindSlots(box);
}

function bindSlots(box) {
  $$('[data-cthumb]', box).forEach((el) => {
    const c = S.characters[Number(el.dataset.cthumb)];
    fillSlotThumb(el, c);
    el.addEventListener('click', () => openCharThumb(c, charLabel(c) || '캐릭터', () => renderSlots()));
  });
  $$('[data-on]', box).forEach((el) => el.addEventListener('change', () => {
    const c = S.characters[Number(el.dataset.on)];
    c.enabled = el.checked;
    el.closest('.slot').classList.toggle('off', !c.enabled);
    save();
  }));
  $$('[data-cf]', box).forEach((el) => el.addEventListener('input', () => {
    S.characters[Number(el.dataset.i)][el.dataset.cf] = el.value;
    save();
  }));
  $$('[data-design]', box).forEach((b) => b.addEventListener('click', () => {
    openDesigner(Number(b.dataset.design), () => { if (currentTab === 'character') renderSlots(); });
  }));
  $$('[data-up]', box).forEach((b) => b.addEventListener('click', () => {
    const i = Number(b.dataset.up);
    const j = prevInGroup(i);
    if (j < 0) return;
    [S.characters[j], S.characters[i]] = [S.characters[i], S.characters[j]];
    save();
    renderSlots();
  }));
  $$('[data-rm]', box).forEach((b) => b.addEventListener('click', () => {
    const i = Number(b.dataset.rm);
    if (!confirm(`'${charLabel(S.characters[i])}' 슬롯을 지울까요?`)) return;
    removeOwnThumb(S.characters[i].id);
    S.characters.splice(i, 1);
    save();
    renderSlots();
  }));
}

// ---------------------------------------------------------------- 기록 화면
const HISTORY_PAGE = 60;
let historyItems = [];

async function renderHistory() {
  const v = $('#view-history');
  historyUrls.forEach((u) => URL.revokeObjectURL(u));
  historyUrls = [];
  const total = await db.historyCount();
  historyItems = await db.historyPage(HISTORY_PAGE);
  v.innerHTML = `
    <div class="card"><div class="row between"><h2 style="margin:0">기록 <small>${fmt(total)}장</small></h2>
      <button class="btn small danger" type="button" id="histClear" ${total ? '' : 'disabled'}>전체 삭제</button></div>
      <p class="hint">이 휴대폰 안에만 저장됩니다. 갤러리에 남기려면 그림을 열어 [저장] 을 누르세요.</p></div>
    <div class="gallery" id="gallery"></div>
    <div class="row" style="justify-content:center;margin-top:12px"><button class="btn" type="button" id="histMore" ${total > historyItems.length ? '' : 'hidden'}>더 보기</button></div>`;
  appendGallery(historyItems);
  $('#histClear').addEventListener('click', async () => {
    if (!confirm(`기록 ${fmt(total)}장을 모두 지울까요? 되돌릴 수 없습니다.`)) return;
    await db.historyClear();
    renderHistory();
  });
  $('#histMore').addEventListener('click', async () => {
    const last = historyItems[historyItems.length - 1];
    const more = await db.historyPage(HISTORY_PAGE, last && last.id);
    historyItems.push(...more);
    appendGallery(more);
    if (historyItems.length >= total) $('#histMore').hidden = true;
  });
  if (!total) $('#gallery').outerHTML = '<div class="card empty">아직 생성한 그림이 없습니다</div>';
}

function appendGallery(items) {
  const g = $('#gallery');
  if (!g) return;
  for (const it of items) {
    const url = URL.createObjectURL(it.thumb || it.image);
    historyUrls.push(url);
    const b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = `<img src="${url}" alt="" loading="lazy">`;
    b.addEventListener('click', async () => {
      const rec = await db.historyGet(it.id);
      if (!rec) return;
      const full = URL.createObjectURL(rec.image);
      openViewer({ blob: rec.image, url: full, meta: rec.meta, id: rec.id, revoke: true });
    });
    g.appendChild(b);
  }
}

function openViewer({ blob, url, meta, id, revoke }) {
  if (!blob) return;
  const el = $('#viewer');
  const m = meta || {};
  const chars = (m.characters || []).map((c, i) => `캐릭터 ${i + 1}: ${c.prompt}`).join('\n');
  el.innerHTML = `
    <div class="img-wrap"><img src="${url}" alt="생성 결과"></div>
    <div class="info mono">${esc([m.prompt, chars, m.negative ? `UC: ${m.negative}` : '',
      `${m.model || ''} · ${m.width}×${m.height} · 시드 ${m.seed} · ${m.steps}스텝 · CFG ${m.cfg}${m.mock ? ' · 테스트' : ''}`]
      .filter(Boolean).join('\n\n'))}</div>
    <div class="bar">
      <button class="btn primary" type="button" id="vSave">저장</button>
      <button class="btn" type="button" id="vShare">공유</button>
      ${m.styleTest ? '<button class="btn" type="button" id="vMix">이 조합 · 시드 불러오기</button><button class="btn" type="button" id="vThumb">조합 썸네일로</button>'
    : m.design ? '' : '<button class="btn" type="button" id="vReuse">이 프롬프트로</button>'}
      ${id ? '<button class="btn danger" type="button" id="vDel">삭제</button>' : ''}
      <button class="btn" type="button" id="vClose" style="margin-left:auto">닫기</button>
    </div>`;
  el.hidden = false;
  openModal('viewer');
  if (revoke) setModalCleanup(() => URL.revokeObjectURL(url)); // 뒤로 가기 · 삭제로 닫혀도 정리
  const name = fileName(m.time ? m : { ...m, time: Date.now(), seed: m.seed || 0 });
  $('#vSave', el).addEventListener('click', () => downloadBlob(blob, name));
  $('#vShare', el).addEventListener('click', () => shareBlob(blob, name));
  const vMix = $('#vMix', el);
  if (vMix) vMix.addEventListener('click', () => {
    closeModal();
    restoreStyleTest(m);
    switchTab('style');
    toast(`이 그림의 작가 조합과 시드 ${m.seed} 를 불러왔습니다 (시드 고정)`);
  });
  const vThumb = $('#vThumb', el);
  if (vThumb) vThumb.addEventListener('click', () => pickMixForThumb({ blob, meta: m })); // 고르는 창이 이 창을 대신한다
  const vReuse = $('#vReuse', el);
  if (vReuse) vReuse.addEventListener('click', () => {
    S.current = { row: null, body: m.body || '', source: m.source || [], removed: [], rating: '', size: [m.width, m.height] };
    S.gen.mode = 'random'; // 기록의 본문은 랜덤 칸에 넣는다(직접 조합은 그대로 남는다)
    S.gen.seed = m.seed;
    save();
    closeModal();
    switchTab('generate');
    toast('본문과 시드를 불러왔습니다. 같은 그림을 원하면 [시드 고정] 을 켜세요');
  });
  const del = $('#vDel', el);
  if (del) del.addEventListener('click', async () => {
    if (!confirm('이 그림을 기록에서 지울까요?')) return;
    await db.historyDelete(id);
    closeModal();
    renderHistory();
  });
  $('#vClose', el).addEventListener('click', () => closeModal());
}

// ---------------------------------------------------------------- 설정 화면
function renderSettings() {
  const v = $('#view-settings');
  const p = preset();
  const g = S.gen;
  const token = getToken();
  const info = pool ? pool.info() : null;
  const modelKey = normalizeModelKey(p.model);
  const fixed = MODELS[modelKey].fixed || {};
  v.innerHTML = `
    <div class="card"><h2>NovelAI 연결</h2>
      <label class="field"><span>영구 토큰 (pst- 로 시작)</span>
        <div class="row"><input type="password" id="token" class="grow" value="${esc(token)}" autocomplete="off" spellcheck="false" placeholder="pst-...">
        <button class="btn small" type="button" id="tokenShow">보기</button></div></label>
      <div class="row" style="margin-top:8px">
        <button class="btn primary" type="button" id="tokenSave">저장하고 확인</button>
        <button class="btn danger" type="button" id="tokenClear" ${token ? '' : 'disabled'}>지우기</button>
      </div>
      <p class="hint" id="acctInfo">${usageInfo ? acctText() : ''}</p>
      <p class="hint">NovelAI 사이트 Account Settings 에서 영구 토큰을 만들 수 있습니다. 토큰은 이 휴대폰 브라우저에만 저장되고 NovelAI 로만 보냅니다.</p>
    </div>

    <div class="card stack"><h2>생성 설정 <small>프리셋: ${esc(p.name)}</small></h2>
      <label class="field"><span>모델</span><select id="model">${Object.entries(MODELS).map(([k, m]) => `<option value="${k}" ${k === modelKey ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select></label>
      <div class="grid2">
        <label class="field"><span>스텝</span><input type="number" id="steps" min="1" max="50" value="${fixed.steps || p.steps}" ${fixed.steps ? 'disabled' : ''}></label>
        <label class="field"><span>CFG</span><input type="number" id="cfg" min="0" max="10" step="0.1" value="${p.cfg}"></label>
        <label class="field"><span>CFG Rescale</span><input type="number" id="rescale" min="0" max="1" step="0.02" value="${fixed.rescale ?? p.rescale}" ${'rescale' in fixed ? 'disabled' : ''}></label>
        <label class="field"><span>샘플러</span><select id="sampler" ${fixed.sampler ? 'disabled' : ''}>${SAMPLERS.map(([k, l]) => `<option value="${k}" ${k === (fixed.sampler || p.sampler) ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="field"><span>스케줄러</span><select id="scheduler" ${fixed.scheduler ? 'disabled' : ''}>${SCHEDULERS.map((k) => `<option ${k === (fixed.scheduler || p.scheduler) ? 'selected' : ''}>${k}</option>`).join('')}</select></label>
        <div class="field"><span class="hint" style="display:block;margin:0 0 4px">Variety+</span>${switchHtml('varPlus', !!p.varPlus)}</div>
      </div>
      ${Object.keys(fixed).length ? '<p class="hint">이 모델은 서버가 스텝 · 샘플러 · rescale 을 고정하고 네거티브를 쓰지 않습니다.</p>' : ''}
      <label class="field"><span>해상도</span><select id="res">${resList().map(([w, h]) => `<option value="${w}x${h}" ${`${w}x${h}` === g.res ? 'selected' : ''}>${w} × ${h}</option>`).join('')}</select></label>
      <label class="field"><span>해상도 목록 (랜덤 해상도 · 원본 비율이 여기서 고릅니다)</span><textarea id="resList" rows="3" spellcheck="false">${esc(g.resList.join(', '))}</textarea></label>
      <p class="hint">Opus 구독은 V4.5 이하에서 1MP(1024×1024) 이하 · 28스텝 이하일 때 Anlas 가 들지 않습니다. V5 는 별도 사용량이 줄어듭니다.</p>
    </div>

    <div class="card"><h2>자동 생성</h2>
      <div class="grid2">
        <label class="field"><span>장 사이 대기(초)</span><input type="number" id="autoDelay" min="0" max="120" step="1" value="${g.autoDelay}"></label>
        <label class="field"><span>최대 장수 (0 = 무제한)</span><input type="number" id="autoMax" min="0" step="1" value="${g.autoMax}"></label>
      </div>
      <div class="switch-row" style="margin-top:8px"><span>자동 생성 중 화면 켜 두기</span>${switchHtml('keepAwake', g.keepAwake)}</div>
      <div class="switch-row"><span>생성할 때마다 기기에 자동 저장</span>${switchHtml('autoDownload', g.autoDownload)}</div>
      <p class="hint">오늘 ${fmt(S.stats.day === todayKey() ? S.stats.count : 0)}장 · 누적 ${fmt(S.stats.total)}장. NAIA 가이드는 V5 를 뺀 생성을 하루 1,200장 안쪽으로 권장합니다.</p>
    </div>

    <div class="card stack"><h2>데이터</h2>
      <div>${info ? `<b>프롬프트 풀</b> ${fmt(info.count)}개 · 태그 ${fmt(info.tags)} · 캐릭터 ${fmt(info.characters)} · 작가 ${fmt(info.artists)}<br><span class="hint">만든 날 ${esc(info.created)}</span>`
        : poolState === 'loading' ? '프롬프트 풀 읽는 중…' : '<b>프롬프트 풀 없음</b>'}
        ${poolState === 'downloading' ? `<br><span class="hint" data-pool-progress>${poolProgressText()}</span>` : ''}</div>
      <div class="row">
        <button class="btn primary" type="button" id="poolBundle" ${poolState === 'downloading' ? 'disabled' : ''}>내장 풀 다시 받기</button>
        <label class="btn" for="poolFile">풀 파일 불러오기</label>
        <input type="file" id="poolFile" hidden>
        <button class="btn danger" type="button" id="poolDel" ${info ? '' : 'disabled'}>풀 삭제</button>
      </div>
      <div class="row">
        <label class="btn" for="naiaFile">NAIA 설정 가져오기</label>
        <input type="file" id="naiaFile" accept=".json,application/json" hidden>
      </div>
      <p class="hint">NAIA 프리셋 · 캐릭터 슬롯 · 와일드카드는 앱에 들어 있어 자동으로 들어옵니다. 다른 naia_settings.json 을 직접 가져올 수도 있습니다(같은 이름의 프리셋은 덮어씀).</p>
      <div class="row">
        <button class="btn" type="button" id="backupOut">앱 설정 내보내기</button>
        <label class="btn" for="backupIn">앱 설정 가져오기</label>
        <input type="file" id="backupIn" accept=".json,application/json" hidden>
      </div>
      <p class="hint" id="storageInfo"></p>
    </div>

    <div class="card"><h2>기타</h2>
      <div class="switch-row"><span>테스트 모드<br><small class="hint" style="margin:0">NovelAI 를 부르지 않고 가짜 그림을 만듭니다</small></span>${switchHtml('mock', g.mock)}</div>
      <div class="row" style="margin-top:8px">
        <button class="btn" type="button" id="installBtn" ${installEvent ? '' : 'hidden'}>홈 화면에 설치</button>
        <button class="btn" type="button" id="updateBtn">앱 새로고침</button>
      </div>
      <p class="hint">RandomShot ${APP_VERSION} · NAIA 2.0 의 랜덤 프롬프트 방식을 참고한 개인용 앱</p>
    </div>`;

  // 토큰
  $('#tokenShow').addEventListener('click', () => {
    const t = $('#token');
    t.type = t.type === 'password' ? 'text' : 'password';
  });
  $('#tokenSave').addEventListener('click', async () => {
    const t = $('#token').value.trim();
    if (!t) { toast('토큰을 붙여넣어 주세요', true); return; }
    localStorage.setItem(TOKEN_KEY, t);
    $('#acctInfo').textContent = '확인 중…';
    await refreshUsage(true);
    $('#acctInfo').textContent = usageInfo ? acctText() : '계정 정보를 받지 못했습니다. 토큰을 확인하세요.';
    $('#tokenClear').disabled = false;
  });
  $('#tokenClear').addEventListener('click', () => {
    if (!confirm('저장된 토큰을 지울까요?')) return;
    localStorage.removeItem(TOKEN_KEY);
    usageInfo = null;
    refreshUsage(true);
    renderSettings();
  });

  // 생성 설정
  const bindNum = (id, key, target = p) => $(`#${id}`).addEventListener('change', (e) => {
    const n = Number(e.target.value);
    if (Number.isFinite(n)) { target[key] = n; save(); }
  });
  $('#model').addEventListener('change', (e) => { p.model = e.target.value; save(); renderSettings(); });
  bindNum('steps', 'steps');
  bindNum('cfg', 'cfg');
  bindNum('rescale', 'rescale');
  $('#sampler').addEventListener('change', (e) => { p.sampler = e.target.value; save(); });
  $('#scheduler').addEventListener('change', (e) => { p.scheduler = e.target.value; save(); });
  $('#varPlus').addEventListener('change', (e) => { p.varPlus = e.target.checked; save(); });
  $('#res').addEventListener('change', (e) => { g.res = e.target.value; save(); });
  $('#resList').addEventListener('change', (e) => {
    const list = splitList(e.target.value).map(parseRes).filter(Boolean).map(([w, h]) => `${w}x${h}`);
    g.resList = list.length ? list : [...DEFAULT_RES_LIST];
    if (!g.resList.includes(g.res)) g.res = g.resList[0];
    save();
    renderSettings();
  });
  bindNum('autoDelay', 'autoDelay', g);
  bindNum('autoMax', 'autoMax', g);
  $('#keepAwake').addEventListener('change', (e) => { g.keepAwake = e.target.checked; save(); });
  $('#autoDownload').addEventListener('change', (e) => { g.autoDownload = e.target.checked; save(); });
  $('#mock').addEventListener('change', (e) => { g.mock = e.target.checked; save(); refreshUsage(true); });

  // 데이터
  $('#poolFile').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) importPoolFile(f); });
  $('#poolBundle').addEventListener('click', async () => {
    if (pool && !confirm('앱에 들어 있는 프롬프트 풀(약 16MB)을 다시 받아 지금 풀을 바꿀까요?')) return;
    if (!(await applyBundle({ forcePool: true }))) toast('내장 풀을 찾지 못했습니다. 인터넷 연결을 확인하세요.', true);
  });
  $('#poolDel').addEventListener('click', async () => {
    if (!confirm('휴대폰에 저장된 프롬프트 풀을 지울까요? 다음에 앱을 열면 내장 풀을 다시 받습니다.')) return;
    await db.kvDel(POOL_KEY);
    await db.kvDel(POOL_SRC_KEY);
    pool = null;
    poolState = 'none';
    filtered = new Uint32Array(0);
    renderSettings();
  });
  $('#naiaFile').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const msg = importNaiaSettings(JSON.parse(await f.text()));
      toast(msg);
      renderSettings();
    } catch (err) { toast(`가져오지 못했습니다: ${err.message}`, true); }
  });
  $('#backupOut').addEventListener('click', () => {
    const data = { format: 'randomshot-backup', version: 1, state: { ...S, current: undefined } };
    downloadBlob(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }), 'randomshot-settings.json');
  });
  $('#backupIn').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (data.format !== 'randomshot-backup') throw new Error('이 앱의 백업 파일이 아닙니다');
      if (!confirm('지금 설정을 백업 파일 내용으로 바꿀까요?')) return;
      localStorage.setItem(STATE_KEY, JSON.stringify({ ...data.state, current: S.current }));
      S = loadState();
      applyFilter();
      toast('설정을 가져왔습니다');
      renderSettings();
    } catch (err) { toast(`가져오지 못했습니다: ${err.message}`, true); }
  });
  db.storageEstimate().then((est) => {
    const el = $('#storageInfo');
    if (el && est) el.textContent = `이 앱이 쓰는 저장 공간 약 ${(est.usage / 1e6).toFixed(0)} MB`;
  });

  // 기타
  $('#installBtn').addEventListener('click', async () => {
    if (!installEvent) return;
    installEvent.prompt();
    await installEvent.userChoice.catch(() => {});
    installEvent = null;
    renderSettings();
  });
  $('#updateBtn').addEventListener('click', async () => {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) await reg.update().catch(() => {});
    }
    location.reload();
  });
}

function acctText() {
  if (!usageInfo) return '';
  const parts = [`등급 ${usageInfo.tier}`, `Anlas ${fmt(usageInfo.anlas)}`];
  if (usageInfo.usage !== null) parts.push(`V5 사용량 ${usageInfo.usage}%`);
  if (usageInfo.active === false) parts.push('구독 만료');
  return `✅ 연결됨 · ${parts.join(' · ')}`;
}

function importNaiaSettings(obj) {
  if (!obj || obj.format !== 'naia-mobile-settings') throw new Error('naia_settings.json 파일이 아닙니다');
  const num = (v, d) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : d);
  let activeName = null;
  for (const src of obj.presets || []) {
    const base = defaultPreset(src.name);
    const pe = { ...base.pe };
    for (const [k] of PE_OPTIONS) if (k in (src.pe || {})) pe[k] = !!src.pe[k];
    const np = {
      ...base,
      prefix: src.prefix || '', postfix: src.postfix || '', negative: src.negative || '', autoHide: src.autoHide || '',
      pe, closedEyesSync: (src.pe || {}).closed_eyes_sync !== false,
      model: normalizeModelKey(src.model), steps: num(src.steps, 28), cfg: num(src.cfg, 5), rescale: num(src.rescale, 0),
      sampler: src.sampler || base.sampler, scheduler: src.scheduler || base.scheduler, varPlus: !!src.varPlus,
    };
    const i = S.presets.findIndex((x) => x.name === np.name);
    if (i >= 0) S.presets[i] = np; else S.presets.push(np);
    if (src.active) activeName = np.name;
  }
  if (activeName) S.active = activeName;
  let addedChars = 0;
  for (const c of obj.characters || []) {
    if (S.characters.some((x) => x.prompt.trim() === c.prompt.trim())) continue;
    S.characters.push({ id: uid(), name: c.name || '', prompt: c.prompt, uc: c.uc || '', enabled: !!c.enabled });
    addedChars++;
  }
  let addedWc = 0;
  for (const [k, lines] of Object.entries(obj.wildcards || {})) {
    S.wildcards[k] = lines;
    addedWc++;
  }
  const naiRes = obj.resolutions && Array.isArray(obj.resolutions.NAI) ? obj.resolutions.NAI : null;
  if (naiRes) {
    const list = naiRes.map(parseRes).filter(Boolean).map(([w, h]) => `${w}x${h}`);
    if (list.length) {
      S.gen.resList = list;
      if (!list.includes(S.gen.res)) S.gen.res = list[0];
    }
  }
  const presetRes = (obj.presets || []).find((x) => x.active);
  if (presetRes && parseRes(presetRes.resolution)) {
    const [w, h] = parseRes(presetRes.resolution);
    S.gen.res = `${w}x${h}`;
  }
  save();
  return `프리셋 ${(obj.presets || []).length}개 · 캐릭터 ${addedChars}개 · 와일드카드 ${addedWc}개를 가져왔습니다`;
}

// ---------------------------------------------------------------- 시작
async function generateNow() {
  switchTab('generate');
  if (busy) { toast('지금 생성 중입니다', true); return; }
  await generateOnce();
}
const ctx = {
  get S() { return S; },
  save, toast, openSheet, closeModal, openModal, esc, fmt, $, $$, uid, preset, isV5, switchTab, generateNow,
  bundle: () => bundleInfo,
  designSpec, generateDesign, isBusy: () => busy, setModalGuard, setModalCleanup,
  quickSpec, generateQuick, openViewer, cancelGen, tab: () => currentTab,
};
initStyle(ctx);
initDesigner(ctx);
initCharThumbs(ctx);
initComposer(ctx);

$$('.tabbar button').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e;
  if (currentTab === 'settings') renderSettings();
});

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('서비스 워커 등록 실패', e));
}

switchTab('generate');
refreshUsage(true);
loadPoolFromDb().then(() => applyBundle()).then(() => { if (isCompose() || activeBg()) loadScene().catch(() => {}); });
