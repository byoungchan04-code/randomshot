// 캐릭터 디자인: NAIA 캐릭터 파츠(머리 · 눈 · 신체 · 종족 · 의상 · 소품 · 소지품)를 썸네일로 골라
// 캐릭터 슬롯(NovelAI 캐릭터 프롬프트)을 만든다. NAIA 캐릭터 제작(V5)처럼 화면 안에서 바로 생성해 보고,
// 고른 그림은 그 캐릭터의 썸네일이 된다.
// 배경 디자인: 같은 화면으로 NAIA Interactive 장면 태그(장소 · 하늘 · 사물 · 빛)를 골라 저장된 배경을 만든다.
import { splitPromptKeepGroups } from './prompt.js';
import { setOwnThumb, shrinkForThumb, ownUrl } from './charthumbs.js';
import * as A from './artists.js';
import { loadScene, sceneThumbs } from './composer.js';

let ctx = null;
let partsPromise = null;
const thumbCache = new Map(); // part key -> Promise<{tag: base64}>

const GENDERS = [['girl', '여자'], ['boy', '남자'], ['other', '기타']];
const GENDER_TAGS = new Set(['girl', 'boy', 'other', '1girl', '1boy', '1other']);
const RES = [['standard', '표준'], ['high', '고해상도'], ['ultra', '초고해상도']];
const MAX_CANDS = 8;
const NEG_RE = /^-(?:\d+\.?\d*|\.\d+)::([\s\S]*?)::$/;

export function initDesigner(c) { ctx = c; }

// ---------------------------------------------------------------- 시험 생성의 그림체 · 작가
// src: none = NAIA 틀(작가 없음) · preset = 지금 프리셋(모델 · 선행 프롬프트 그대로)
//      mix = 그림체 탭 '지금 조합' · saved:<이름> = 저장된 조합 · text = 직접 적은 작가 태그
// preset 이 아니면 NAIA 캐릭터 제작 틀(V5 Full Medium)에 작가 태그를 앞에 붙인다.
function artState() {
  const S = ctx.S;
  if (!S.designArt || typeof S.designArt !== 'object') S.designArt = { src: S.designStyle === 'preset' ? 'preset' : 'none', text: '' };
  if (typeof S.designArt.text !== 'string') S.designArt.text = '';
  return S.designArt;
}

function savedMix(name) { return (ctx.S.mixes || []).find((m) => m.name === name) || null; }
const onCount = (artists) => (artists || []).filter((a) => a.on !== false && a.name).length;

function artOptions() {
  const S = ctx.S;
  const opts = [['none', 'NAIA 기본 (작가 없음)'], ['preset', `프리셋 '${ctx.preset().name}' 그대로 (모델 · 작가)`]];
  const n = onCount(S.mix?.artists);
  opts.push(['mix', `그림체 탭 '지금 조합' (${n ? `${n}명` : '비어 있음'})`]);
  for (const m of S.mixes || []) opts.push([`saved:${m.name}`, `저장된 조합 '${m.name}' (${onCount(m.artists)}명)`]);
  opts.push(['text', '직접 적기']);
  return opts;
}

/** NAIA 틀 앞에 붙일 작가 태그. preset · none 은 빈 글. */
export function artText(src = artState().src) {
  if (src === 'mix') return A.mixToText(ctx.S.mix?.artists || []);
  if (src.startsWith('saved:')) return A.mixToText(savedMix(src.slice(6))?.artists || []);
  if (src === 'text') return artState().text.trim().replace(/,\s*$/, '');
  return '';
}

/** 썸네일로 보여 줄 작가 이름들. */
function artNames(src, isArtist) {
  const text = src === 'preset' ? (ctx.preset().prefix || '') : artText(src);
  const names = [];
  for (const p of A.parseArtistPieces(text, isArtist)) if (p.artists) for (const a of p.artists) if (!names.includes(a.name)) names.push(a.name);
  return names;
}

let artIdx = null;
async function artIndexes() {
  if (!artIdx) {
    const ver = (m) => ctx.bundle()?.artists?.[m]?.version || '';
    artIdx = Promise.all([A.loadIndex('v5', ver('v5')), A.loadIndex('v45', ver('v45')).catch(() => null)])
      .then(([v5, v45]) => ({ v5, v45 }));
    artIdx.catch(() => { artIdx = null; });
  }
  return artIdx;
}

const esc = (s) => ctx.esc(s);
const $ = (sel, root) => ctx.$(sel, root);
const $$ = (sel, root) => ctx.$$(sel, root);

function version() { return ctx.bundle()?.designer?.version || ''; }

// 배경 디자인의 묶음: NAIA Interactive 장면 슬롯의 축을 배경 만들기 순서로 다시 묶는다.
const BG_BLOCKS = [
  ['place', '장소', ['loc_place', 'loc_indoor', 'loc_nature', 'loc_water', 'loc_backdrop']],
  ['sky', '하늘 · 시간', ['loc_sky', 'loc_weather', 'loc_time', 'event']],
  ['thing', '구조물 · 사물', ['loc_object', 'obj_furniture', 'ani_plant', 'obj_vehicle', 'obj_food', 'obj_container', 'obj_tech', 'obj_play', 'obj_etc']],
  ['life', '동물', ['ani_mammal', 'ani_bird', 'ani_aqua', 'ani_bug', 'ani_etc']],
  ['light', '빛 · 효과', ['fx_light', 'fx_tone', 'fx_effect']],
  ['view', '구도', ['view_angle', 'view_layout']],
];
let bgPromise = null;
function loadBgParts() {
  if (!bgPromise) {
    bgPromise = loadScene().then((sc) => {
      const secs = new Map();
      for (const cat of sc.cats) for (const sec of cat.secs) secs.set(sec.key, sec);
      const blocks = BG_BLOCKS.map(([key, label, axes]) => ({
        key, label,
        parts: axes.map((a) => secs.get(a)).filter(Boolean)
          .map((sec) => ({ key: sec.key, label: sec.label, tags: sec.tags, thumbs: true, adult: !!sec.adult, scene: true })),
      })).filter((b) => b.parts.length);
      const byTag = new Map();
      for (const b of blocks) for (const p of b.parts) for (const t of p.tags) if (!byTag.has(t[0])) byTag.set(t[0], { block: b, part: p, t });
      return { blocks, byTag };
    });
    bgPromise.catch(() => { bgPromise = null; });
  }
  return bgPromise;
}

const KIND = {
  char: {
    title: '캐릭터 디자인', noun: '캐릭터', load: () => loadParts(), list: (S) => S.characters, blockKey: 'designerBlock',
    namePh: '캐릭터 이름 (메모)', extraPh: '예: hakurei reimu, smile', negLb: '네거티브 · 이 캐릭터에서 빼고 싶은 것 (-1 가중치로 들어갑니다)',
    negPh: '예: weapon, tail', goLb: '저장하고 생성 탭에서 그리기 ▶', emptyHint: '아래에서 고르면 묶음별로 여기에 쌓입니다',
    stagePh: '▶ 생성을 누르면 여기에 그립니다<br><small>고른 그림이 이 캐릭터의 썸네일이 됩니다</small>',
  },
  bg: {
    title: '배경 디자인', noun: '배경', load: () => loadBgParts(), list: (S) => { if (!Array.isArray(S.backgrounds)) S.backgrounds = []; return S.backgrounds; },
    blockKey: 'bgBlock', namePh: '배경 이름 (예: 벚꽃 교정)', extraPh: '예: cherry blossoms, falling petals', negLb: '네거티브 · 이 배경에서 빼고 싶은 것 (-1 가중치로 들어갑니다)',
    negPh: '예: people, text', goLb: '저장하고 이 배경으로 그리기 ▶', emptyHint: '장소 · 하늘 · 사물 · 빛을 고르면 여기에 쌓입니다',
    stagePh: '▶ 생성을 누르면 사람 없이 배경만 그립니다<br><small>고른 그림이 이 배경의 썸네일이 됩니다</small>',
  },
};

function loadParts() {
  if (!partsPromise) {
    partsPromise = (async () => {
      const r = await fetch(`data/designer/parts.json${version() ? `?v=${version()}` : ''}`);
      if (!r.ok) throw new Error(`파츠 목록을 받지 못했습니다 (HTTP ${r.status})`);
      const d = await r.json();
      const byTag = new Map();
      for (const b of d.blocks) for (const p of b.parts) for (const t of p.tags) if (!byTag.has(t[0])) byTag.set(t[0], { block: b, part: p, t });
      return { blocks: d.blocks, byTag };
    })();
    partsPromise.catch(() => { partsPromise = null; });
  }
  return partsPromise;
}

function loadThumbs(partKey) {
  if (!thumbCache.has(partKey)) {
    const p = fetch(`data/designer/thumbs/${partKey}.json${version() ? `?v=${version()}` : ''}`)
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
    p.catch(() => thumbCache.delete(partKey));
    thumbCache.set(partKey, p);
  }
  return thumbCache.get(partKey);
}

/**
 * 슬롯 프롬프트를 디자인 상태로 되돌린다. 파츠에 없는 태그는 '직접 넣은 태그'로,
 * `-1::a, b ::` 는 네거티브로 남긴다(NAIA 캐릭터 제작과 같이 캐릭터 칸 안의 음수 가중치).
 */
function parsePrompt(prompt, byTag, withGender = true) {
  let gender = withGender ? 'girl' : null;
  let neg = '';
  const sel = [];
  const extra = [];
  splitPromptKeepGroups(String(prompt || '')).forEach((raw, i) => {
    const t = String(raw).trim();
    if (!t) return;
    const low = t.toLowerCase();
    if (withGender && i === 0 && GENDER_TAGS.has(low)) { gender = low.replace(/^1/, ''); return; }
    const m = t.match(NEG_RE);
    if (m && !neg) { neg = m[1].trim(); return; }
    if (byTag.has(low)) { if (!sel.includes(low)) sel.push(low); return; }
    extra.push(t);
  });
  return { gender, sel, extra: extra.join(', '), neg };
}

function buildPrompt(st, data) {
  const order = [];
  for (const b of data.blocks) for (const p of b.parts) for (const t of p.tags) if (st.sel.includes(t[0])) order.push(t[0]);
  const rest = st.sel.filter((t) => !order.includes(t));
  const neg = st.neg.split(',').map((s) => s.trim()).filter(Boolean).join(', ');
  return [st.gender, ...order, ...rest, st.extra.trim().replace(/,\s*$/, ''), neg ? `-1::${neg} ::` : ''].filter(Boolean).join(', ');
}

/** slotIndex 가 없으면 새 캐릭터. onDone(slotIndex) 는 저장 뒤 부른다. */
export function openDesigner(slotIndex = null, onDone = () => {}) { return openKind('char', slotIndex, onDone); }

/** 저장된 배경(S.backgrounds)을 만들거나 고친다. onDone(index) 는 저장 뒤 부른다. */
export function openBgDesigner(index = null, onDone = () => {}) { return openKind('bg', index, onDone); }

let openSeq = 0; // 화면을 열 때마다 하나씩 - 닫고 다시 연 화면에 옛 생성 결과가 들어오지 않게

async function openKind(kind, slotIndex, onDone) {
  const S = ctx.S;
  const my = ++openSeq;
  const alive = () => my === openSeq && !$('#designer').hidden;
  const K = KIND[kind];
  const isBg = kind === 'bg';
  const el = $('#designer');
  el.innerHTML = `<div class="dz-top"><b>${K.title}</b></div><div class="dz-body"><div class="empty">목록을 읽는 중…</div></div>`;
  el.hidden = false;
  ctx.openModal('designer');
  let data;
  try {
    data = await K.load();
  } catch (e) {
    $('.dz-body', el).innerHTML = `<div class="empty">${esc(e.message)}</div><div class="row"><button class="btn" type="button" id="dzX">닫기</button></div>`;
    $('#dzX', el).addEventListener('click', () => ctx.closeModal());
    return;
  }
  const list = K.list(S);
  const slot = slotIndex !== null ? list[slotIndex] : null;
  const st = slot ? parsePrompt(slot.prompt, data.byTag, !isBg) : { gender: isBg ? null : 'girl', sel: [], extra: '', neg: '' };
  st.name = slot ? slot.name : '';
  let blockKey = S[K.blockKey] && data.blocks.some((b) => b.key === S[K.blockKey]) ? S[K.blockKey] : data.blocks[0].key;
  let q = '';
  let dirty = false;
  const openParts = new Set();
  const adult = () => !!S.designerAdult;

  // 시험 생성 상태
  const cands = []; // { blob, url, seed, prompt }
  let picked = -1;
  let generating = false;
  let genStart = 0;
  let genTimer = null;
  let seedLock = false;
  let lockedSeed = null;
  const savedThumb = slot && slot.id ? await ownUrl(slot.id).catch(() => null) : null;

  ctx.setModalGuard(() => !dirty || confirm('저장하지 않은 디자인이 있습니다. 닫을까요?'));
  ctx.setModalCleanup(() => { clearInterval(genTimer); cands.forEach((c) => URL.revokeObjectURL(c.url)); });

  el.innerHTML = `
    <div class="dz-top">
      <button class="btn small" type="button" id="dzClose" aria-label="닫기">←</button>
      <input type="text" id="dzName" class="grow" placeholder="${K.namePh}" value="${esc(st.name)}" autocomplete="off">
      <button class="btn small primary" type="button" id="dzSave">저장</button>
    </div>
    <div class="dz-body" id="dzBody">
      <div class="dz-preview">
        <div class="dz-stage" id="dzStage" role="button" tabindex="0" aria-label="크게 보기"></div>
        <div class="dz-cands" id="dzCands"></div>
        <div class="row dz-opts between">
          <div class="row" style="gap:6px">${RES.map(([k, l]) => `<button type="button" class="toggle small ${(S.designRes || 'standard') === k ? 'on' : ''}" data-res="${k}">${l}</button>`).join('')}${isBg ? `<button type="button" class="toggle small ${S.bgLandscape ? 'on' : ''}" id="dzLand">가로</button>` : ''}</div>
          <label class="dz-check"><input type="checkbox" id="dzLock" disabled> 시드 고정 <span class="kbd" id="dzSeed" hidden></span></label>
        </div>
        <label class="field dz-artsel"><span>그림체 · 작가</span>
          <select id="dzArt">${artOptions().map(([k, l]) => `<option value="${esc(k)}" ${artState().src === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        <textarea id="dzArtText" rows="2" spellcheck="false" placeholder="예: artist:kagemichi, 0.5::artist:crote ::" ${artState().src === 'text' ? '' : 'hidden'}>${esc(artState().text)}</textarea>
        <div class="dz-arts" id="dzArts"></div>
        <p class="hint" id="dzSpec" style="margin:6px 0 0"></p>
      </div>
      <div class="row between" style="margin-top:14px">
        <div class="row" style="gap:6px">${isBg ? '<span class="hint" style="margin:0">사람 없이 배경만 시험합니다</span>' : GENDERS.map(([k, l]) => `<button type="button" class="toggle ${st.gender === k ? 'on' : ''}" data-g="${k}">${l}</button>`).join('')}</div>
        <label class="row" style="gap:6px;font-size:13px;color:var(--muted)">성인 항목 <span class="switch"><input type="checkbox" id="dzAdult" ${adult() ? 'checked' : ''}><i></i></span></label>
      </div>
      <div class="dz-sel" id="dzSel"></div>
      <label class="field" style="margin-top:10px"><span>기타 · 직접 넣을 태그 (쉼표로)</span>
        <textarea id="dzExtra" rows="2" spellcheck="false" placeholder="${K.extraPh}">${esc(st.extra)}</textarea></label>
      <label class="field" style="margin-top:8px"><span>${K.negLb}</span>
        <textarea id="dzNeg" rows="1" spellcheck="false" placeholder="${K.negPh}">${esc(st.neg)}</textarea></label>
      <div class="mono dz-out" id="dzOut"></div>
      <div class="dz-blocks" id="dzBlocks">${data.blocks.map((b) => `<button type="button" class="toggle ${b.key === blockKey ? 'on' : ''}" data-b="${b.key}">${esc(b.label)}</button>`).join('')}</div>
      <input type="search" id="dzQ" placeholder="이 묶음에서 찾기 (영어 · 한글)" autocomplete="off" style="margin-top:8px">
      <div id="dzParts"></div>
      <div class="row" style="margin-top:14px">
        <button class="btn primary" type="button" id="dzSave2">저장</button>
        <button class="btn" type="button" id="dzGen">${K.goLb}</button>
      </div>
    </div>
    <div class="dz-bar">
      <button type="button" class="dz-mini" id="dzMini" aria-label="미리보기로 가기"></button>
      <button type="button" class="btn primary" id="dzGo">▶ 생성</button>
    </div>`;

  const body = $('#dzBody', el);

  // ------------------------------------------------ 미리보기
  const styleNow = () => (artState().src === 'preset' ? 'preset' : 'naia');
  const paintSpec = () => {
    const spec = ctx.designSpec(styleNow(), S.designRes || 'standard', kind);
    const n = styleNow() === 'naia' && artText() ? A.parseArtistPieces(artText()).filter((p) => p.artists).reduce((s, p) => s + p.artists.length, 0) : 0;
    $('#dzSpec', el).textContent = `${spec.label}${n ? ` + 작가 ${n}명` : ''} · ${spec.width}×${spec.height} · ${spec.cost}`;
  };
  let artToken = 0;
  const paintArts = async () => {
    const box = $('#dzArts', el);
    const src = artState().src;
    const token = ++artToken;
    if (src === 'none') { box.innerHTML = `<p class="hint" style="margin:6px 0 0">${isBg ? '작가 없이 그립니다.' : 'NAIA 캐릭터 제작과 같이 작가 없이 그립니다.'}</p>`; return; }
    let ix = null;
    try { ix = await artIndexes(); } catch { /* 이름만 */ }
    if (token !== artToken || el.hidden) return;
    const isArtist = (n) => !!ix && (ix.v5.byName.has(n) || (ix.v45 && ix.v45.byName.has(n)));
    const names = artNames(src, isArtist);
    if (!names.length) {
      box.innerHTML = `<p class="hint" style="margin:6px 0 0">${src === 'text' ? '위 칸에 작가 태그를 적으세요(artist:이름).' : src === 'preset' ? '이 프리셋의 선행 프롬프트에는 작가가 없습니다.' : '이 조합은 비어 있습니다. 그림체 탭에서 작가를 더하세요.'}</p>`;
      return;
    }
    box.innerHTML = `<div class="dz-artrow">${names.map((n) => `<div class="dz-art"><span class="mthumb" data-artist="${esc(n)}"><img alt=""></span><span class="nm">${esc(n)}</span></div>`).join('')}</div>`;
    if (ix) {
      const fallback = (name) => { const row = ix.v45 && A.entryOf(ix.v45, name); return row ? { idx: ix.v45, row } : null; };
      $$('[data-artist]', box).forEach((t) => A.loadTile(t, ix.v5, { fallback }));
    }
  };
  const secs = () => Math.floor((Date.now() - genStart) / 1000);
  const paintStage = () => {
    const stage = $('#dzStage', el);
    const c = cands[picked];
    let inner;
    if (c) inner = `<img src="${c.url}" alt="생성한 그림">`;
    else if (savedThumb) inner = `<img src="${savedThumb}" alt="저장된 썸네일"><span class="dz-tag">저장된 썸네일</span>`;
    else inner = `<div class="dz-ph">${K.stagePh}</div>`;
    if (generating) inner += `<div class="dz-busy"><div class="spinner"></div><div class="t">생성 중… ${secs()}초</div></div>`;
    stage.innerHTML = inner;
    const m = c ? c.url : savedThumb;
    $('#dzMini', el).innerHTML = m ? `<img src="${m}" alt="">` : '';
  };
  const paintCands = () => {
    $('#dzCands', el).innerHTML = cands.map((c, i) => `<button type="button" class="dz-cand ${i === picked ? 'on' : ''}" data-cand="${i}" aria-label="${i + 1}번째 그림"><img src="${c.url}" alt=""></button>`).join('');
    $$('[data-cand]', el).forEach((b) => b.addEventListener('click', () => {
      picked = Number(b.dataset.cand);
      paintStage();
      paintCands();
      paintSeed();
    }));
  };
  const paintSeed = () => {
    const lock = $('#dzLock', el);
    const seedEl = $('#dzSeed', el);
    const known = cands[picked]?.seed;
    lock.disabled = !known && !seedLock;
    lock.checked = seedLock;
    const shown = seedLock ? lockedSeed : known;
    seedEl.hidden = !shown;
    seedEl.textContent = shown || '';
  };
  const paintGo = () => {
    const go = $('#dzGo', el);
    go.classList.toggle('danger', generating);
    go.classList.toggle('primary', !generating);
    go.textContent = generating ? `■ 취소 · ${secs()}초` : '▶ 생성';
    const t = $('.dz-busy .t', el);
    if (t) t.textContent = `생성 중… ${secs()}초`;
  };

  const runPreview = async () => {
    if (generating) return;
    syncInputs();
    if (!st.sel.length && !st.extra.trim()) { ctx.toast('먼저 파츠를 고르세요', true); return; }
    const prompt = buildPrompt(st, data);
    generating = true;
    genStart = Date.now();
    paintGo();
    paintStage();
    genTimer = setInterval(paintGo, 500);
    try {
      const { blob, meta } = await ctx.generateDesign({ kind, prompt, gender: st.gender, style: styleNow(), artists: styleNow() === 'naia' ? artText() : '',
        res: S.designRes || 'standard', seed: seedLock ? lockedSeed : null });
      if (!alive()) return; // 그사이 닫혔다(생성 기록에는 남아 있다)
      cands.unshift({ blob, url: URL.createObjectURL(blob), seed: meta.seed, prompt });
      while (cands.length > MAX_CANDS) URL.revokeObjectURL(cands.pop().url);
      picked = 0;
      dirty = true;
    } catch (e) {
      if (alive()) ctx.toast(e.message, !e.cancelled);
    } finally {
      generating = false;
      clearInterval(genTimer);
      if (alive()) { paintGo(); paintStage(); paintCands(); paintSeed(); }
    }
  };

  // ------------------------------------------------ 고른 태그
  const syncInputs = () => {
    st.name = $('#dzName', el).value.trim();
    st.extra = $('#dzExtra', el).value;
    st.neg = $('#dzNeg', el).value;
  };

  const refreshOut = () => {
    $('#dzOut', el).textContent = buildPrompt(st, data);
    const rows = data.blocks.map((b) => {
      const tags = st.sel.filter((t) => data.byTag.get(t)?.block === b);
      if (!tags.length) return '';
      return `<div class="dz-selrow"><span class="lb">${esc(b.label)} <small>${tags.length}</small></span><div class="chipbox">${tags.map((t) => {
        const ko = data.byTag.get(t).t[1];
        return `<span class="chip">${esc(ko || t)}${ko ? ` <small style="color:var(--muted)">${esc(t)}</small>` : ''}<button type="button" data-unsel="${esc(t)}" aria-label="빼기">×</button></span>`;
      }).join('')}</div></div>`;
    }).join('');
    $('#dzSel', el).innerHTML = rows || `<p class="hint" style="margin:0">${K.emptyHint}</p>`;
    $$('[data-unsel]', el).forEach((b) => b.addEventListener('click', () => {
      st.sel = st.sel.filter((t) => t !== b.dataset.unsel);
      dirty = true;
      refreshOut();
      syncMarks();
    }));
  };

  const findPart = (key) => {
    for (const b of data.blocks) for (const p of b.parts) if (p.key === key) return p;
    return null;
  };

  const syncMarks = () => {
    $$('#dzParts [data-tag]', el).forEach((b) => b.classList.toggle('on', st.sel.includes(b.dataset.tag)));
    $$('#dzParts details[data-part]', el).forEach((d) => {
      const part = findPart(d.dataset.part);
      const n = part ? part.tags.filter((t) => st.sel.includes(t[0])).length : 0;
      const badge = $('.cnt', d);
      if (badge) badge.textContent = n ? ` · ${n}` : '';
    });
  };

  const pick = (part, tag) => {
    const has = st.sel.includes(tag);
    if (part.kind === 'palette' || part.kind === 'slider') {
      const own = new Set(part.tags.map((t) => t[0]));
      st.sel = st.sel.filter((t) => !own.has(t));
      if (!has) st.sel.push(tag);
    } else if (has) {
      st.sel = st.sel.filter((t) => t !== tag);
    } else {
      st.sel.push(tag);
    }
    dirty = true;
    refreshOut();
    syncMarks();
  };

  const partVisible = (p) => (!p.adult || adult()) && (!p.gender || p.gender === 'any' || (p.gender === 'male' && st.gender === 'boy'));
  const tagVisible = (t) => t[2] !== 1 || adult(); // 장면 태그의 민감 표시(NAIA 가 흐리게 하는 것)
  const match = (t) => {
    if (!q) return true;
    const s = q.toLowerCase();
    return t[0].includes(s) || (t[1] && t[1].includes(q));
  };

  const fillPart = async (d, part) => {
    const box = $('.dz-content', d);
    const tags = part.tags.filter(tagVisible).filter(match);
    if (part.kind === 'palette') {
      box.innerHTML = `<div class="swatches">${tags.map((t) => `<button type="button" class="sw" data-tag="${esc(t[0])}" title="${esc(t[0])}"><i style="background:${esc(t[2] || '#888')}"></i><span>${esc(t[1] || t[0].replace(/ (hair|eyes|skin)$/, ''))}</span></button>`).join('')}</div>`;
    } else if (part.kind === 'slider' || !part.thumbs) {
      box.innerHTML = `<div class="chipbox">${tags.map((t) => `<button type="button" class="toggle" data-tag="${esc(t[0])}">${esc(t[1] || t[0])}</button>`).join('')}</div>`;
    } else {
      box.innerHTML = '<div class="hint">썸네일을 받는 중…</div>';
      let thumbs = {};
      try { thumbs = await (part.scene ? sceneThumbs(part.key) : loadThumbs(part.key)); } catch { /* 그림 없이 이름만 보인다 */ }
      box.innerHTML = `<div class="dz-grid">${tags.map((t) => `<button type="button" class="dt" data-tag="${esc(t[0])}" title="${esc(t[0])}">
        ${thumbs[t[0]] ? `<img alt="" loading="lazy" src="data:image/webp;base64,${thumbs[t[0]]}">` : '<span class="noimg">?</span>'}
        <span class="lb">${esc(t[1] || t[0])}</span><span class="en">${esc(t[0])}</span></button>`).join('')}</div>`;
    }
    if (!tags.length) box.innerHTML = '<div class="hint">맞는 항목이 없습니다</div>';
    $$('[data-tag]', box).forEach((b) => b.addEventListener('click', () => pick(part, b.dataset.tag)));
    syncMarks();
  };

  const renderParts = () => {
    const block = data.blocks.find((b) => b.key === blockKey);
    const parts = block.parts.filter(partVisible).filter((p) => !q || p.tags.some((t) => tagVisible(t) && match(t)));
    $('#dzParts', el).innerHTML = parts.map((p) => `<details class="dz-part" data-part="${p.key}" ${q || openParts.has(p.key) ? 'open' : ''}>
      <summary>${esc(p.label)} <small>${p.tags.length}${p.kind === 'palette' || p.kind === 'slider' ? ' · 하나만' : ''}</small><small class="cnt"></small></summary>
      <div class="dz-content"></div></details>`).join('') || '<div class="empty">맞는 항목이 없습니다</div>';
    $$('#dzParts details', el).forEach((d) => {
      const part = findPart(d.dataset.part);
      const fillOnce = () => { if (d.dataset.filled) return; d.dataset.filled = '1'; fillPart(d, part); };
      if (d.open) fillOnce();
      d.addEventListener('toggle', () => {
        if (d.open) { openParts.add(part.key); fillOnce(); } else { openParts.delete(part.key); }
      });
    });
    syncMarks();
  };

  // ------------------------------------------------ 저장
  const save = async () => {
    syncInputs();
    const promptText = buildPrompt(st, data);
    if (!st.sel.length && !st.extra.trim()) { ctx.toast('고른 태그가 없습니다', true); return null; }
    let i = slotIndex;
    if (i !== null && list[i]) {
      Object.assign(list[i], { name: st.name, prompt: promptText });
    } else if (isBg) {
      list.unshift({ id: ctx.uid(), name: st.name, prompt: promptText, time: Date.now() });
      i = 0;
    } else {
      list.unshift({ id: ctx.uid(), name: st.name, prompt: promptText, uc: '', enabled: true, designed: true });
      i = 0;
    }
    const target = list[i];
    if (!target.id) target.id = ctx.uid();
    ctx.save();
    const c = cands[picked];
    if (c) {
      try { await setOwnThumb(target.id, await shrinkForThumb(c.blob, 512)); } catch (e) { console.warn('썸네일 저장 실패', e); }
    }
    dirty = false;
    ctx.toast(`${K.noun} '${st.name || '이름 없음'}' 을 저장했습니다${c ? ' (썸네일 포함)' : ''}`);
    return i;
  };

  // ------------------------------------------------ 이벤트
  $('#dzClose', el).addEventListener('click', () => {
    if (dirty && !confirm('저장하지 않은 디자인이 있습니다. 닫을까요?')) return;
    ctx.closeModal();
  });
  [$('#dzSave', el), $('#dzSave2', el)].forEach((b) => b.addEventListener('click', async () => {
    if (generating) { ctx.toast('생성이 끝난 뒤 저장하세요', true); return; }
    const i = await save();
    if (i === null) return;
    ctx.closeModal();
    onDone(i);
  }));
  $('#dzGen', el).addEventListener('click', async () => {
    if (generating) { ctx.toast('생성이 끝난 뒤 저장하세요', true); return; }
    const i = await save();
    if (i === null) return;
    if (isBg) {
      S.gen.bg = list[i].id;
    } else {
      if (!S.useCharacters) S.useCharacters = true;
      S.characters[i].enabled = true;
    }
    ctx.save();
    ctx.closeModal();
    onDone(i);
    ctx.generateNow();
  });
  $('#dzGo', el).addEventListener('click', () => (generating ? ctx.cancelGen() : runPreview()));
  $('#dzMini', el).addEventListener('click', () => body.scrollTo({ top: 0, behavior: 'smooth' }));
  $('#dzStage', el).addEventListener('click', () => {
    if (!cands[picked] && !savedThumb) return;
    $('#dzStage', el).classList.toggle('zoom');
  });
  $$('[data-res]', el).forEach((b) => b.addEventListener('click', () => {
    S.designRes = b.dataset.res;
    ctx.save();
    $$('[data-res]', el).forEach((x) => x.classList.toggle('on', x === b));
    paintSpec();
  }));
  const land = $('#dzLand', el);
  if (land) land.addEventListener('click', () => { S.bgLandscape = !S.bgLandscape; ctx.save(); land.classList.toggle('on', !!S.bgLandscape); paintSpec(); });
  $('#dzArt', el).addEventListener('change', (e) => {
    artState().src = e.target.value;
    S.designStyle = styleNow();
    ctx.save();
    $('#dzArtText', el).hidden = e.target.value !== 'text';
    paintSpec();
    paintArts();
  });
  let artTimer = null;
  $('#dzArtText', el).addEventListener('input', (e) => {
    artState().text = e.target.value;
    ctx.save();
    clearTimeout(artTimer);
    artTimer = setTimeout(() => { paintSpec(); paintArts(); }, 300);
  });
  $('#dzLock', el).addEventListener('change', (e) => {
    seedLock = e.target.checked;
    lockedSeed = seedLock ? (cands[picked]?.seed || lockedSeed) : null;
    paintSeed();
  });
  $$('[data-g]', el).forEach((b) => b.addEventListener('click', () => {
    st.gender = b.dataset.g;
    dirty = true;
    $$('[data-g]', el).forEach((x) => x.classList.toggle('on', x === b));
    refreshOut();
    renderParts();
  }));
  $('#dzAdult', el).addEventListener('change', (e) => { S.designerAdult = e.target.checked; ctx.save(); renderParts(); });
  $('#dzName', el).addEventListener('input', () => { dirty = true; });
  $('#dzExtra', el).addEventListener('input', (e) => { st.extra = e.target.value; dirty = true; refreshOut(); });
  $('#dzNeg', el).addEventListener('input', (e) => { st.neg = e.target.value; dirty = true; refreshOut(); });
  $$('[data-b]', el).forEach((b) => b.addEventListener('click', () => {
    blockKey = b.dataset.b;
    S[K.blockKey] = blockKey;
    ctx.save();
    $$('[data-b]', el).forEach((x) => x.classList.toggle('on', x === b));
    openParts.clear();
    renderParts();
    b.scrollIntoView({ inline: 'center', block: 'nearest' });
  }));
  let timer = null;
  $('#dzQ', el).addEventListener('input', (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => { q = e.target.value.trim(); renderParts(); }, 160);
  });

  if (artState().src.startsWith('saved:') && !savedMix(artState().src.slice(6))) artState().src = 'none'; // 지운 조합
  $('#dzArt', el).value = artState().src;
  paintSpec();
  paintArts();
  paintStage();
  paintSeed();
  paintGo();
  refreshOut();
  renderParts();
}
