// 그림체 화면: 작가 견본 그림을 보며 작가를 고르고 가중치를 맞춰 프리셋의 선행 프롬프트에 넣는다.
import * as A from './artists.js';

const PAGE = 9; // 3×3 한 쪽
const DEFAULT_W = 0.5;

let ctx = null;
let idx = null;
let altIdx = null; // 다른 모델 견본 - 이 모델 견본에 없는 작가를 대신 보여 준다
let idxModel = '';
let listMode = 'popular'; // popular | fav | random | mix
let query = '';
let page = 0;
let lastPages = 1;
let pageToken = 0;
let randomRows = null;
let mixObserver = null;

export function initStyle(c) { ctx = c; }

const S = () => ctx.S;
const esc = (s) => ctx.esc(s);
const $ = (sel, root) => ctx.$(sel, root);
const $$ = (sel, root) => ctx.$$(sel, root);

function mix() {
  if (!S().mix || !Array.isArray(S().mix.artists)) S().mix = { artists: [] };
  return S().mix;
}
function favList() { return S().wildcards.favorite_artist || []; }
function isFav(name) { return favList().includes(name); }
function toggleFav(name) {
  const list = favList().slice();
  const i = list.indexOf(name);
  if (i >= 0) list.splice(i, 1); else list.push(name);
  S().wildcards.favorite_artist = list;
  ctx.save();
  return i < 0;
}
function inMix(name) { return mix().artists.some((a) => a.name === name); }

function modelKey() {
  const m = S().styleModel || 'auto';
  if (m === 'v5' || m === 'v45') return m;
  return ctx.isV5(ctx.preset().model) ? 'v5' : 'v45';
}

function isArtistName(name) {
  return !!((idx && idx.byName.has(name)) || (altIdx && altIdx.byName.has(name)));
}

/** 이 모델 견본에 없는 작가는 다른 모델 견본 자리. */
function altHit(name) {
  if (!altIdx) return null;
  const row = A.entryOf(altIdx, name);
  return row ? { idx: altIdx, row } : null;
}

function rowFor(name) {
  return A.entryOf(idx, name) || (altIdx && A.entryOf(altIdx, name)) || [name, -1, 0, 0, 0];
}

async function ensureIndex() {
  const model = modelKey();
  if (idx && idxModel === model) return idx;
  const other = model === 'v5' ? 'v45' : 'v5';
  const ver = (m) => ctx.bundle()?.artists?.[m]?.version || '';
  const [main, alt] = await Promise.all([A.loadIndex(model, ver(model)), A.loadIndex(other, ver(other)).catch(() => null)]);
  idx = main;
  altIdx = alt;
  idxModel = model;
  randomRows = null;
  page = 0;
  return idx;
}

function readFromPreset() {
  const pieces = A.parseArtistPieces(ctx.preset().prefix || '', isArtistName);
  const artists = [];
  for (const p of pieces) if (p.artists) for (const a of p.artists) artists.push({ name: a.name, w: a.w, on: true });
  mix().artists = artists;
  mix().from = ctx.preset().name;
  ctx.save();
}

// ---------------------------------------------------------------- 화면
export async function renderStyle() {
  const v = $('#view-style');
  v.innerHTML = `
    <div class="card" id="mixCard"></div>
    <div class="card" id="browseCard">
      <div class="row between"><h2 style="margin:0">작가 찾기</h2>
        <div class="row" id="modelSeg" style="gap:6px">
          ${[['auto', '자동'], ['v5', 'V5'], ['v45', 'V4.5']].map(([k, l]) => `<button type="button" class="toggle small ${(S().styleModel || 'auto') === k ? 'on' : ''}" data-model="${k}">${l}</button>`).join('')}
        </div></div>
      <input type="search" id="artistQ" placeholder="작가 이름 (영어 일부)" value="${esc(query)}" autocomplete="off" style="margin-top:10px">
      <div class="row" id="listModes" style="margin-top:8px;gap:6px">
        ${[['popular', '인기순'], ['fav', '★ 즐겨찾기'], ['random', '🎲 무작위'], ['mix', '지금 조합']].map(([k, l]) => `<button type="button" class="toggle ${listMode === k ? 'on' : ''}" data-list="${k}">${l}</button>`).join('')}
      </div>
      <div class="artist-grid" id="artistGrid" style="margin-top:10px"></div>
      <div class="pager" id="gridPager"></div>
      <p class="hint" id="browseHint"></p>
    </div>`;
  $('#gridPager', v).addEventListener('click', (e) => {
    const b = e.target.closest('[data-pg]');
    if (!b || b.disabled) return;
    const k = b.dataset.pg;
    if (k === 'jump') {
      const n = Number(prompt(`몇 쪽으로 갈까요? (1~${lastPages})`, String(page + 1)));
      if (Number.isFinite(n) && n >= 1) goPage(Math.round(n) - 1);
      return;
    }
    goPage({ first: 0, prev: page - 1, next: page + 1, last: lastPages - 1 }[k]);
  });
  // 격자를 옆으로 밀어 쪽 넘기기
  const grid = $('#artistGrid', v);
  let sx = 0;
  let sy = 0;
  let st = 0;
  grid.addEventListener('touchstart', (e) => { const t = e.touches[0]; sx = t.clientX; sy = t.clientY; st = Date.now(); }, { passive: true });
  grid.addEventListener('touchend', (e) => {
    const t = e.changedTouches[0];
    const dx = t.clientX - sx;
    const dy = t.clientY - sy;
    if (Math.abs(dx) > 60 && Math.abs(dy) < 45 && Date.now() - st < 700) goPage(page + (dx < 0 ? 1 : -1));
  }, { passive: true });
  $$('[data-model]', v).forEach((b) => b.addEventListener('click', () => {
    S().styleModel = b.dataset.model;
    ctx.save();
    renderStyle();
  }));
  $$('[data-list]', v).forEach((b) => b.addEventListener('click', () => {
    listMode = b.dataset.list;
    if (listMode === 'random') randomRows = null;
    $$('[data-list]', v).forEach((x) => x.classList.toggle('on', x === b));
    renderGrid(true);
  }));
  let timer = null;
  $('#artistQ', v).addEventListener('input', (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      query = e.target.value;
      if (query.trim() && listMode !== 'popular') {
        listMode = 'popular';
        $$('[data-list]', v).forEach((x) => x.classList.toggle('on', x.dataset.list === 'popular'));
      }
      renderGrid(true);
    }, 180);
  });

  $('#mixCard', v).innerHTML = '<div class="hint">작가 목록을 읽는 중…</div>';
  try {
    await ensureIndex();
  } catch (e) {
    $('#mixCard', v).innerHTML = `<div class="empty">작가 목록을 받지 못했습니다.<br>${esc(e.message)}<br><button class="btn small" type="button" id="idxRetry" style="margin-top:10px">다시 시도</button></div>`;
    $('#idxRetry', v).addEventListener('click', () => renderStyle());
    return;
  }
  if (!mix().artists.length && mix().from !== ctx.preset().name) readFromPreset();
  renderMix();
  renderGrid(false);
}

function renderMix() {
  const card = $('#mixCard');
  if (!card) return;
  const m = mix();
  const p = ctx.preset();
  card.innerHTML = `
    <h2>지금 조합 <small>${m.artists.length}명 · 프리셋 '${esc(p.name)}' · ${A.MODEL_LABEL[idxModel]} 견본</small></h2>
    ${m.from && m.from !== p.name ? `<p class="hint" style="margin:0 0 6px">이 조합은 프리셋 '${esc(m.from)}' 에서 가져왔습니다. 지금 프리셋의 작가를 보려면 '프리셋에서 읽기'.</p>` : ''}
    <div id="mixRows">${m.artists.map((a, i) => `
      <div class="mix-row ${a.on === false ? 'off' : ''}">
        <button type="button" class="mthumb" data-artist="${esc(a.name)}" data-open="${i}"><img alt=""></button>
        <div style="min-width:0">
          <div class="mr-head"><span class="name">${esc(a.name)}</span>
            <label class="switch sm" aria-label="켜기/끄기"><input type="checkbox" data-on="${i}" ${a.on === false ? '' : 'checked'}><i></i></label>
            <button type="button" class="x" data-rm="${i}" aria-label="빼기">✕</button></div>
          <input type="range" min="0" max="2" step="0.05" value="${a.w}" data-w="${i}" aria-label="${esc(a.name)} 가중치">
        </div>
        <input type="number" class="wnum" step="0.05" min="-5" max="5" value="${A.fmtWeight(a.w)}" data-wn="${i}">
      </div>`).join('') || '<div class="empty" style="padding:16px">아래에서 작가를 눌러 더하세요</div>'}</div>
    <div class="mono" id="mixText" style="margin-top:10px">${esc(A.mixToText(m.artists)) || '(비어 있음)'}</div>
    <div class="row" style="margin-top:10px">
      <button class="btn primary" type="button" id="mixApply">프리셋에 적용</button>
      <button class="btn" type="button" id="mixGen">적용하고 생성 ▶</button>
    </div>
    <div class="row" style="margin-top:8px;gap:6px">
      <button class="btn small" type="button" id="mixReload">프리셋에서 읽기</button>
      <button class="btn small" type="button" id="mixRandom">🎲 3명 더하기</button>
      <button class="btn small" type="button" id="mixSave">저장</button>
      <button class="btn small" type="button" id="mixLoad">저장된 조합 (${(S().mixes || []).length})</button>
      <button class="btn small danger" type="button" id="mixClear" ${m.artists.length ? '' : 'disabled'}>비우기</button>
    </div>
    <p class="hint">적용하면 선행 프롬프트의 작가 부분만 이 조합으로 바뀌고 나머지 태그는 그대로입니다.</p>`;

  const updateText = () => { $('#mixText').textContent = A.mixToText(m.artists) || '(비어 있음)'; ctx.save(); };
  $$('[data-w]', card).forEach((el) => el.addEventListener('input', () => {
    const i = Number(el.dataset.w);
    m.artists[i].w = Number(el.value);
    $(`[data-wn="${i}"]`, card).value = A.fmtWeight(m.artists[i].w);
    updateText();
  }));
  $$('[data-wn]', card).forEach((el) => el.addEventListener('change', () => {
    const i = Number(el.dataset.wn);
    const n = Number(el.value);
    if (!Number.isFinite(n)) return;
    m.artists[i].w = Math.max(-5, Math.min(5, n));
    $(`[data-w="${i}"]`, card).value = m.artists[i].w;
    updateText();
  }));
  $$('[data-on]', card).forEach((el) => el.addEventListener('change', () => {
    const i = Number(el.dataset.on);
    m.artists[i].on = el.checked;
    el.closest('.mix-row').classList.toggle('off', !el.checked);
    updateText();
  }));
  $$('[data-rm]', card).forEach((b) => b.addEventListener('click', () => {
    m.artists.splice(Number(b.dataset.rm), 1);
    ctx.save();
    renderMix();
    markGrid();
  }));
  $$('[data-open]', card).forEach((b) => b.addEventListener('click', () => openArtist(m.artists[Number(b.dataset.open)].name)));
  $('#mixApply', card).addEventListener('click', () => { applyToPreset(); });
  $('#mixGen', card).addEventListener('click', () => { if (applyToPreset()) ctx.generateNow(); });
  $('#mixReload', card).addEventListener('click', () => {
    if (m.artists.length && !confirm(`지금 조합을 버리고 프리셋 '${p.name}' 의 작가를 다시 읽을까요?`)) return;
    readFromPreset();
    renderMix();
    markGrid();
  });
  $('#mixRandom', card).addEventListener('click', () => addRandom(3));
  $('#mixSave', card).addEventListener('click', saveMix);
  $('#mixLoad', card).addEventListener('click', openSavedMixes);
  $('#mixClear', card).addEventListener('click', () => {
    if (!confirm('지금 조합을 비울까요? (프리셋은 그대로입니다)')) return;
    m.artists = [];
    ctx.save();
    renderMix();
    markGrid();
  });
  if (mixObserver) mixObserver.disconnect();
  mixObserver = A.observeTiles(card, idx, { fallback: altHit });
}

function applyToPreset() {
  const m = mix();
  const p = ctx.preset();
  if (!m.artists.some((a) => a.on !== false)) {
    if (!confirm('조합이 비어 있습니다. 선행 프롬프트에서 작가를 모두 뺄까요?')) return false;
  }
  p.prefix = A.replaceArtistsInPrefix(p.prefix || '', m.artists, isArtistName);
  m.from = p.name;
  ctx.save();
  ctx.toast(`프리셋 '${p.name}' 에 적용했습니다`);
  return true;
}

function addArtist(name, w = DEFAULT_W) {
  if (inMix(name)) return false;
  mix().artists.push({ name, w, on: true });
  ctx.save();
  return true;
}

function addRandom(n) {
  const pool = idx.list.slice(0, Math.min(idx.list.length, 8000));
  let added = 0;
  for (let tries = 0; added < n && tries < 200; tries++) {
    const row = pool[Math.floor(Math.random() * pool.length)];
    const w = Math.round((0.3 + Math.random() * 0.5) * 20) / 20;
    if (addArtist(row[0], w)) added++;
  }
  renderMix();
  markGrid();
  ctx.toast(`작가 ${added}명을 무작위로 더했습니다`);
}

function saveMix() {
  const m = mix();
  if (!m.artists.length) { ctx.toast('조합이 비어 있습니다', true); return; }
  const name = (prompt('조합 이름', m.from ? `${m.from} 그림체` : '새 그림체') || '').trim();
  if (!name) return;
  S().mixes = (S().mixes || []).filter((x) => x.name !== name);
  S().mixes.unshift({ name, artists: m.artists.map((a) => ({ ...a })), time: Date.now() });
  ctx.save();
  renderMix();
  ctx.toast(`'${name}' 으로 저장했습니다`);
}

function openSavedMixes() {
  const list = S().mixes || [];
  ctx.openSheet(`
    <h3>저장된 조합</h3>
    <div>${list.map((x, i) => `<div class="result-item"><div class="grow"><div class="name">${esc(x.name)}</div>
      <div class="sub">${esc(A.mixToText(x.artists))}</div></div>
      <div class="col"><button class="btn small" type="button" data-load="${i}">불러오기</button>
      <button class="btn small danger" type="button" data-del="${i}">삭제</button></div></div>`).join('') || '<div class="empty">저장된 조합이 없습니다</div>'}</div>
    <div class="row" style="margin-top:12px"><button class="btn" type="button" id="smClose">닫기</button></div>`, (sheet) => {
    $$('[data-load]', sheet).forEach((b) => b.addEventListener('click', () => {
      const x = list[Number(b.dataset.load)];
      mix().artists = x.artists.map((a) => ({ ...a }));
      ctx.save();
      ctx.closeModal();
      renderMix();
      markGrid();
      ctx.toast(`'${x.name}' 을 불러왔습니다. 프리셋에 적용을 눌러야 생성에 쓰입니다`);
    }));
    $$('[data-del]', sheet).forEach((b) => b.addEventListener('click', () => {
      const x = list[Number(b.dataset.del)];
      if (!confirm(`'${x.name}' 조합을 지울까요?`)) return;
      S().mixes = list.filter((y) => y !== x);
      ctx.save();
      ctx.closeModal();
      renderMix();
    }));
    $('#smClose', sheet).addEventListener('click', () => ctx.closeModal());
  });
}

// ---------------------------------------------------------------- 작가 격자
function sourceRows() {
  if (listMode === 'fav') return favList().map(rowFor);
  if (listMode === 'mix') return mix().artists.map((a) => rowFor(a.name));
  if (listMode === 'random') {
    if (!randomRows) {
      const pool = idx.list.slice(0, Math.min(idx.list.length, 15000));
      randomRows = [];
      const seen = new Set();
      while (randomRows.length < 300 && seen.size < pool.length) {
        const i = Math.floor(Math.random() * pool.length);
        if (seen.has(i)) continue;
        seen.add(i);
        randomRows.push(pool[i]);
      }
    }
    return randomRows;
  }
  if (!query.trim()) return idx.list;
  // 이 모델 견본에 없는 작가도 다른 모델 견본으로 찾아 뒤에 붙인다.
  const main = A.search(idx, query, 300);
  if (!altIdx) return main;
  const seen = new Set(main.map((r) => r[0]));
  return main.concat(A.search(altIdx, query, 100).filter((r) => !seen.has(r[0])));
}

function tileHtml(row) {
  const name = row[0];
  return `<div class="atile ${inMix(name) ? 'in-mix' : ''}" data-artist="${esc(name)}" role="button" tabindex="0">
    <img alt="">
    ${isFav(name) ? '<span class="fav">★</span>' : ''}
    <button type="button" class="add" data-add aria-label="${esc(name)} 조합에 더하기">${inMix(name) ? '✓' : '+'}</button>
    <div class="cap"><span class="nm">${esc(name)}</span>${row[4] ? `<span class="ct">${ctx.fmt(row[4])}장</span>` : ''}</div>
  </div>`;
}

function renderGrid(reset) {
  const grid = $('#artistGrid');
  if (!grid || !idx) return;
  const rows = sourceRows();
  lastPages = Math.max(1, Math.ceil(rows.length / PAGE));
  if (reset) {
    page = 0;
    window.scrollTo({ top: Math.min(window.scrollY, $('#browseCard').offsetTop - 60) });
  }
  page = Math.max(0, Math.min(page, lastPages - 1));
  // 넘겨 버린 쪽의 그림은 그만 받는다(이미 받고 있는 것은 끝까지 받아 폰에 남는다).
  A.cancelQueued('grid');
  const token = ++pageToken;
  const cur = rows.slice(page * PAGE, page * PAGE + PAGE);
  grid.innerHTML = cur.map(tileHtml).join('');
  const tiles = [...grid.children];
  tiles.forEach(bindTile);
  const opts = { tag: 'grid', fallback: altHit };
  Promise.allSettled(tiles.map((t) => A.loadTile(t, idx, opts))).then(() => {
    // 이 쪽을 다 받았으면 다음 쪽을 미리 받아 둔다.
    if (token !== pageToken) return;
    for (const row of rows.slice((page + 1) * PAGE, (page + 2) * PAGE)) {
      const own = A.entryOf(idx, row[0]);
      const hit = own ? { idx, row: own } : altHit(row[0]);
      if (hit) A.thumbUrl(hit.idx, hit.row, { tag: 'grid' }).catch(() => {});
    }
  });
  renderPager();

  const hint = $('#browseHint');
  if (hint) {
    const total = rows.length;
    hint.textContent = !total
      ? (listMode === 'fav' ? '즐겨찾기가 없습니다. 작가를 눌러 ★ 를 켜세요.' : '찾는 작가가 없습니다.')
      : `${ctx.fmt(total)}명 중 ${ctx.fmt(page * PAGE + 1)}~${ctx.fmt(Math.min(total, (page + 1) * PAGE))}번째. 격자를 옆으로 밀어도 쪽이 넘어갑니다. `
        + '견본 그림은 NAIA 작가 썸네일(HuggingFace)에서 한 장씩(약 0.1~0.2MB) 받아 폰에 저장합니다.';
  }
}

function renderPager() {
  const el = $('#gridPager');
  if (!el) return;
  if (lastPages <= 1) { el.innerHTML = ''; return; }
  const first = page === 0;
  const last = page >= lastPages - 1;
  el.innerHTML = `
    <button type="button" class="btn small" data-pg="first" ${first ? 'disabled' : ''} aria-label="첫 쪽">«</button>
    <button type="button" class="btn small" data-pg="prev" ${first ? 'disabled' : ''}>‹ 이전</button>
    <button type="button" class="btn small pg-now" data-pg="jump" aria-label="쪽 번호로 가기">${ctx.fmt(page + 1)} / ${ctx.fmt(lastPages)}</button>
    <button type="button" class="btn small" data-pg="next" ${last ? 'disabled' : ''}>다음 ›</button>
    <button type="button" class="btn small" data-pg="last" ${last ? 'disabled' : ''} aria-label="마지막 쪽">»</button>`;
}

function goPage(n) {
  if (!Number.isFinite(n)) return;
  const next = Math.max(0, Math.min(lastPages - 1, n));
  if (next === page) return;
  page = next;
  renderGrid(false);
}

function bindTile(tile) {
  const name = tile.dataset.artist;
  tile.addEventListener('click', (e) => {
    if (e.target.closest('[data-add]')) {
      if (inMix(name)) {
        mix().artists = mix().artists.filter((a) => a.name !== name);
        ctx.save();
      } else {
        addArtist(name);
        ctx.toast(`${name} (가중치 ${DEFAULT_W}) 더함`);
      }
      renderMix();
      markGrid();
      return;
    }
    openArtist(name);
  });
}

function markGrid() {
  $$('#artistGrid .atile').forEach((t) => {
    const on = inMix(t.dataset.artist);
    t.classList.toggle('in-mix', on);
    const b = $('[data-add]', t);
    if (b) b.textContent = on ? '✓' : '+';
  });
}

// ---------------------------------------------------------------- 작가 한 명
function openArtist(name) {
  let row = A.entryOf(idx, name);
  let rIdx = idx;
  if (!row) {
    const h = altHit(name);
    if (h) { row = h.row; rIdx = h.idx; }
  }
  const other = A.MODEL_LABEL[idxModel === 'v5' ? 'v45' : 'v5'];
  const inside = () => mix().artists.find((a) => a.name === name);
  let url = '';
  ctx.openSheet(`
    <h3>${esc(name)}</h3>
    <div class="artist-big" id="abig">${row ? '<div class="hint">견본 그림을 받는 중…</div>' : `<div class="hint">${A.MODEL_LABEL[idxModel]} · ${other} 둘 다 견본 그림이 없는 작가입니다.</div>`}</div>
    ${row && rIdx !== idx ? `<p class="hint" style="margin:6px 0 0">${A.MODEL_LABEL[idxModel]} 견본이 없어 ${A.MODEL_LABEL[rIdx.model]} 견본을 보여 줍니다.</p>` : ''}
    <p class="hint">${row && row[4] ? `Danbooru ${ctx.fmt(row[4])}장 · ` : ''}<span class="kbd">artist:${esc(name)}</span></p>
    <div id="aw"></div>
    <div class="row" style="margin-top:10px">
      <button class="btn primary" type="button" id="aAdd"></button>
      <button class="btn" type="button" id="aFav"></button>
      <button class="btn" type="button" id="aCopy">복사</button>
      <button class="btn" type="button" id="aClose">닫기</button>
    </div>`, (sheet) => {
    const paint = () => {
      const a = inside();
      $('#aAdd', sheet).textContent = a ? '조합에서 빼기' : `조합에 더하기 (${DEFAULT_W})`;
      $('#aFav', sheet).textContent = isFav(name) ? '★ 즐겨찾기됨' : '☆ 즐겨찾기';
      $('#aw', sheet).innerHTML = a ? `<label class="field"><span>가중치 ${A.fmtWeight(a.w)}</span>
        <input type="range" min="0" max="2" step="0.05" value="${a.w}" id="awR"></label>` : '';
      const r = $('#awR', sheet);
      if (r) r.addEventListener('input', () => {
        a.w = Number(r.value);
        r.previousElementSibling.textContent = `가중치 ${A.fmtWeight(a.w)}`;
        ctx.save();
      });
    };
    paint();
    if (row) {
      A.fullBlob(rIdx, row).then((blob) => {
        if (!blob) throw new Error('없음');
        url = URL.createObjectURL(blob);
        const box = $('#abig', sheet);
        if (box) box.innerHTML = `<img src="${url}" alt="${esc(name)} 견본">`;
      }).catch((e) => {
        const box = $('#abig', sheet);
        if (box) box.innerHTML = `<div class="hint">견본 그림을 받지 못했습니다 (${esc(e.message)})</div>`;
      });
    }
    $('#aAdd', sheet).addEventListener('click', () => {
      if (inside()) mix().artists = mix().artists.filter((a) => a.name !== name);
      else addArtist(name);
      ctx.save();
      paint();
      renderMix();
      markGrid();
    });
    $('#aFav', sheet).addEventListener('click', () => {
      const on = toggleFav(name);
      paint();
      ctx.toast(on ? '즐겨찾기에 넣었습니다' : '즐겨찾기에서 뺐습니다');
      const tile = $(`#artistGrid .atile[data-artist="${CSS.escape(name)}"]`);
      if (tile) {
        const star = $('.fav', tile);
        if (on && !star) tile.insertAdjacentHTML('afterbegin', '<span class="fav">★</span>');
        if (!on && star) star.remove();
      }
    });
    $('#aCopy', sheet).addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(`artist:${name}`); ctx.toast('복사했습니다'); } catch { ctx.toast('복사하지 못했습니다', true); }
    });
    $('#aClose', sheet).addEventListener('click', () => ctx.closeModal());
    const obs = new MutationObserver(() => { if (sheet.hidden && url) { URL.revokeObjectURL(url); url = ''; obs.disconnect(); } });
    obs.observe(sheet, { attributes: true, attributeFilter: ['hidden'] });
  });
}
