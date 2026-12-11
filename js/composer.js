// 직접 조합: 랜덤 풀 대신 구도 · 자세 · 표정 · 배경 · 사물 … 태그를 썸네일로 골라 본문 프롬프트를 만든다.
// 분류와 썸네일은 NAIA Interactive 모드(씬 슬롯 + 캐릭터의 자세 · 표정)에서 가져왔다.
// 분류마다 🎲 를 켜면 생성할 때마다 고른 것 중 하나만(고른 게 없으면 그 분류 전체에서 하나) 넣는다.

let ctx = null;
let scenePromise = null;
let scene = null; // { cats, byTag: Map<tag, {cat, sec, t}> }
const thumbCache = new Map(); // axis -> Promise<{tag: base64}>

export const COUNT_OPTIONS = [
  ['auto', '자동'], ['none', '안 넣음'], ['1girl, solo', '여자 1'], ['1boy, solo', '남자 1'],
  ['2girls', '여자 2'], ['1girl, 1boy', '남녀'], ['multiple girls', '여럿'], ['no humans', '사람 없음'],
];
const SEARCH_MAX = 80;

export function initComposer(c) { ctx = c; }

const esc = (s) => ctx.esc(s);
const $ = (sel, root) => ctx.$(sel, root);
const $$ = (sel, root) => ctx.$$(sel, root);
const S = () => ctx.S;

function version() { return ctx.bundle()?.scene?.version || ''; }
const vq = () => (version() ? `?v=${version()}` : '');

export function compose() {
  const s = S();
  if (!s.compose || typeof s.compose !== 'object') s.compose = {};
  const c = s.compose;
  if (!c.sel || typeof c.sel !== 'object') c.sel = {};
  if (!c.rand || typeof c.rand !== 'object') c.rand = {};
  if (!c.rolled || typeof c.rolled !== 'object') c.rolled = {};
  if (typeof c.extra !== 'string') c.extra = '';
  if (!c.count) c.count = 'auto';
  return c;
}

export function loadScene() {
  if (!scenePromise) {
    scenePromise = (async () => {
      const r = await fetch(`data/scene/scene.json${vq()}`);
      if (!r.ok) throw new Error(`장면 태그 목록을 받지 못했습니다 (HTTP ${r.status})`);
      const d = await r.json();
      const byTag = new Map();
      for (const cat of d.cats) for (const sec of cat.secs) for (const t of sec.tags) if (!byTag.has(t[0])) byTag.set(t[0], { cat, sec, t });
      scene = { cats: d.cats, byTag };
      return scene;
    })();
    scenePromise.catch(() => { scenePromise = null; });
  }
  return scenePromise;
}

/** 이미 받은 장면 목록(없으면 null). */
export function sceneNow() { return scene; }

export function sceneThumbs(axis) { return loadThumbs(axis); }

function loadThumbs(axis) {
  if (!thumbCache.has(axis)) {
    const p = fetch(`data/scene/thumbs/${axis}.json${vq()}`).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
    p.catch(() => thumbCache.delete(axis));
    thumbCache.set(axis, p);
  }
  return thumbCache.get(axis);
}

const adultOn = () => !!compose().adult;
const catVisible = (cat) => !cat.adult || adultOn();
const secVisible = (cat, sec) => catVisible(cat) && (!sec.adult || adultOn());
const tagVisible = (t) => !t[2] || adultOn();
const koOf = (tag) => scene?.byTag.get(tag)?.t[1] || '';

// ---------------------------------------------------------------- 본문 만들기
/** 켜진 캐릭터 슬롯의 성별로 인원 태그를 정한다(girl 2명 → 2girls, 1명뿐이면 solo). */
export function autoCountTags() {
  const s = S();
  if (!s.useCharacters) return '';
  const n = { girl: 0, boy: 0, other: 0 };
  for (const c of s.characters.filter((x) => x.enabled && String(x.prompt || '').trim()).slice(0, 6)) {
    const first = String(c.prompt).split(',')[0].trim().toLowerCase().replace(/^1/, '');
    if (first in n) n[first]++;
  }
  const part = (k, one, many) => (n[k] === 0 ? '' : n[k] === 1 ? `1${one}` : n[k] >= 6 ? `6+${many}` : `${n[k]}${many}`);
  const tags = [part('girl', 'girl', 'girls'), part('boy', 'boy', 'boys'), part('other', 'other', 'others')].filter(Boolean);
  if (n.girl + n.boy + n.other === 1) tags.push('solo');
  return tags.join(', ');
}

function countText(c = compose()) {
  if (c.count === 'none') return '';
  if (c.count === 'auto') return autoCountTags();
  return c.count;
}

/** 이 분류에서 쓸 태그들. 🎲 면 정해 둔 하나(없으면 지금 뽑아 기억한다). */
function catTags(cat, c) {
  const sel = (c.sel[cat.key] || []).filter((t) => {
    const hit = scene?.byTag.get(t);
    return !hit || (secVisible(hit.cat, hit.sec) && tagVisible(hit.t));
  });
  if (!c.rand[cat.key]) return sel;
  const pool = sel.length ? sel : (scene ? cat.secs.filter((s) => secVisible(cat, s)).flatMap((s) => s.tags.filter(tagVisible).map((t) => t[0])) : []);
  if (!pool.length) return [];
  let pick = c.rolled[cat.key];
  if (!pick || !pool.includes(pick)) {
    pick = pool[Math.floor(Math.random() * pool.length)];
    c.rolled[cat.key] = pick;
    ctx.save();
  }
  return [pick];
}

/** 지금 조합의 본문 프롬프트. 🎲 분류는 마지막으로 뽑은 값을 쓴다. skip = 뺄 분류(저장된 배경을 쓸 때 'loc'). */
export function composeBody(skip = []) {
  const c = compose();
  const parts = [countText(c)];
  const cats = scene ? scene.cats : [];
  for (const cat of cats) if (catVisible(cat) && !skip.includes(cat.key)) parts.push(catTags(cat, c).join(', '));
  if (!scene) for (const [k, tags] of Object.entries(c.sel)) if (!c.rand[k] && !skip.includes(k)) parts.push(tags.join(', '));
  parts.push(c.extra.trim().replace(/,\s*$/, ''));
  return parts.filter(Boolean).join(', ');
}

/** 🎲 분류를 새로 뽑는다. */
export async function rerollCompose() {
  await loadScene().catch(() => null);
  compose().rolled = {};
  const body = composeBody();
  ctx.save();
  return body;
}

export function hasRandom() {
  const c = compose();
  return Object.entries(c.rand).some(([k, on]) => on && (!scene || catVisible(scene.cats.find((x) => x.key === k) || {})));
}

export function isEmpty() {
  const c = compose();
  return !Object.values(c.sel).some((l) => l && l.length) && !c.extra.trim() && !hasRandom();
}

// ---------------------------------------------------------------- 생성 탭 카드
/** 생성 탭의 '직접 조합' 카드 내용. onChange 는 무엇이 바뀌면 부른다. */
export async function renderComposeCard(card, { onChange, onOpen }) {
  await loadScene().catch(() => null);
  if (!card.isConnected || !card.querySelector('#composeSummary')) return; // 그사이 랜덤으로 바꿨다
  const c = compose();
  const rows = (scene ? scene.cats : []).filter(catVisible).map((cat) => {
    const sel = c.sel[cat.key] || [];
    if (!sel.length && !c.rand[cat.key]) return '';
    const picked = c.rand[cat.key] ? c.rolled[cat.key] : null;
    const chips = sel.map((t) => `<span class="chip ${picked === t ? 'picked' : ''}">${esc(koOf(t) || t)}</span>`).join('');
    const randNote = c.rand[cat.key] ? `<span class="chip rand">🎲 ${sel.length ? '이 중 하나' : `전체에서 하나${picked ? `: ${esc(koOf(picked) || picked)}` : ''}`}</span>` : '';
    return `<div class="dz-selrow"><span class="lb">${esc(cat.label)}</span><div class="chipbox">${chips}${randNote}</div></div>`;
  }).join('');
  const cnt = countText(c);
  card.querySelector('#composeSummary').innerHTML = `
    <div class="dz-selrow"><span class="lb">인원</span><div class="chipbox"><span class="chip">${esc(cnt || '없음')}</span>${c.count === 'auto' ? '<small class="hint" style="margin:0">캐릭터 따라</small>' : ''}</div></div>
    ${rows}
    ${c.extra.trim() ? `<div class="dz-selrow"><span class="lb">직접</span><div class="chipbox"><span class="chip">${esc(c.extra.trim())}</span></div></div>` : ''}
    ${isEmpty() ? '<p class="hint" style="margin:6px 0 0">아직 고른 태그가 없습니다. <b>조합 편집</b>에서 구도 · 자세 · 배경 … 을 고르세요.</p>' : ''}`;
  card.querySelector('#composeBody').textContent = composeBody() || '(비어 있음)';
  card.querySelector('#composeEdit').onclick = () => onOpen();
  if (onChange) onChange();
}

// ---------------------------------------------------------------- 조합 화면
/** onDone(gen) - 닫을 때 부른다. gen=true 면 '완료하고 생성'. */
export async function openComposer(onDone = () => {}) {
  const el = $('#composer');
  el.innerHTML = '<div class="dz-top"><b>직접 조합</b></div><div class="dz-body"><div class="empty">장면 태그를 읽는 중…</div></div>';
  el.hidden = false;
  ctx.openModal('composer');
  try {
    await loadScene();
  } catch (e) {
    $('.dz-body', el).innerHTML = `<div class="empty">${esc(e.message)}</div><div class="row"><button class="btn" type="button" id="cpX">닫기</button></div>`;
    $('#cpX', el).addEventListener('click', () => ctx.closeModal());
    return;
  }
  const c = compose();
  // 편집은 사본에서 하고 '완료'에서 옮긴다(뒤로 가기는 고친 것을 버린다).
  const st = JSON.parse(JSON.stringify({ sel: c.sel, rand: c.rand, extra: c.extra, count: c.count, adult: !!c.adult }));
  let dirty = false;
  let catKey = S().composeCat && scene.cats.some((x) => x.key === S().composeCat) ? S().composeCat : scene.cats[0].key;
  let q = '';
  const openSecs = new Set();
  const visibleCats = () => scene.cats.filter((x) => !x.adult || st.adult);
  const adult = () => st.adult;
  const sVis = (cat, sec) => (!cat.adult || adult()) && (!sec.adult || adult());
  const tVis = (t) => !t[2] || adult();

  ctx.setModalGuard(() => !dirty || confirm('바꾼 조합을 버리고 닫을까요?'));

  el.innerHTML = `
    <div class="dz-top">
      <button class="btn small" type="button" id="cpClose" aria-label="닫기">←</button>
      <b class="grow">직접 조합</b>
      <button class="btn small primary" type="button" id="cpDone">완료</button>
    </div>
    <div class="dz-body" id="cpBody">
      <div class="row between">
        <div class="row cp-count" id="cpCount">${COUNT_OPTIONS.map(([k, l]) => `<button type="button" class="toggle small ${st.count === k ? 'on' : ''}" data-count="${esc(k)}">${l}</button>`).join('')}</div>
      </div>
      <p class="hint" id="cpCountHint" style="margin:6px 0 0"></p>
      <div class="dz-sel" id="cpSel"></div>
      <label class="field" style="margin-top:10px"><span>직접 넣을 태그 (쉼표로)</span>
        <textarea id="cpExtra" rows="2" spellcheck="false" placeholder="예: smile, cherry blossoms">${esc(st.extra)}</textarea></label>
      <div class="mono dz-out" id="cpOut"></div>
      <div class="dz-blocks" id="cpCats"></div>
      <div class="row between cp-tools">
        <label class="dz-check" id="cpRandLb"><input type="checkbox" id="cpRand"> <span>🎲 생성할 때마다 하나만</span></label>
        <label class="row" style="gap:6px;font-size:13px;color:var(--muted)">성인 항목 <span class="switch sm"><input type="checkbox" id="cpAdult" ${adult() ? 'checked' : ''}><i></i></span></label>
      </div>
      <p class="hint" id="cpRandHint" style="margin:4px 0 0"></p>
      <input type="search" id="cpQ" placeholder="모든 분류에서 찾기 (영어 · 한글)" autocomplete="off" style="margin-top:8px">
      <div id="cpSecs"></div>
    </div>
    <div class="dz-bar">
      <button type="button" class="btn" id="cpClear">비우기</button>
      <button type="button" class="btn primary" id="cpGo">완료하고 생성 ▶</button>
    </div>`;

  const body = $('#cpBody', el);
  const curCat = () => scene.cats.find((x) => x.key === catKey) || visibleCats()[0];
  const selOf = (k) => (st.sel[k] = st.sel[k] || []);

  const previewText = () => {
    const parts = [st.count === 'none' ? '' : st.count === 'auto' ? autoCountTags() : st.count];
    for (const cat of visibleCats()) {
      const sel = (st.sel[cat.key] || []).filter((t) => { const h = scene.byTag.get(t); return !h || (sVis(h.cat, h.sec) && tVis(h.t)); });
      if (st.rand[cat.key]) parts.push(sel.length > 1 ? `🎲(${sel.join(' | ')})` : sel.length ? sel[0] : `🎲(${cat.label} 전체에서 하나)`);
      else parts.push(sel.join(', '));
    }
    parts.push(st.extra.trim().replace(/,\s*$/, ''));
    return parts.filter(Boolean).join(', ');
  };

  const paintCount = () => {
    $$('[data-count]', el).forEach((b) => b.classList.toggle('on', b.dataset.count === st.count));
    const auto = autoCountTags();
    $('#cpCountHint', el).textContent = st.count === 'auto'
      ? (auto ? `인원: 켜진 캐릭터를 따라 '${auto}'` : '인원: 켜진 캐릭터가 없어 넣지 않습니다')
      : st.count === 'none' ? '인원 태그를 넣지 않습니다' : `인원: ${st.count}`;
  };

  const refreshOut = () => {
    $('#cpOut', el).textContent = previewText() || '(비어 있음)';
    const rows = visibleCats().map((cat) => {
      const sel = st.sel[cat.key] || [];
      if (!sel.length && !st.rand[cat.key]) return '';
      return `<div class="dz-selrow"><button type="button" class="lb linkish" data-gocat="${cat.key}">${esc(cat.label)}${st.rand[cat.key] ? ' 🎲' : ''} <small>${sel.length || ''}</small></button><div class="chipbox">${sel.map((t) => {
        const ko = koOf(t);
        return `<span class="chip">${esc(ko || t)}${ko ? ` <small style="color:var(--muted)">${esc(t)}</small>` : ''}<button type="button" data-unsel="${esc(cat.key)}|${esc(t)}" aria-label="빼기">×</button></span>`;
      }).join('')}${!sel.length ? `<span class="chip rand">🎲 ${esc(cat.label)} 전체에서 하나</span>` : ''}</div></div>`;
    }).join('');
    $('#cpSel', el).innerHTML = rows || '<p class="hint" style="margin:0">아래에서 고르면 분류별로 여기에 쌓입니다</p>';
    $$('[data-unsel]', el).forEach((b) => b.addEventListener('click', () => {
      const [k, t] = b.dataset.unsel.split('|');
      st.sel[k] = (st.sel[k] || []).filter((x) => x !== t);
      dirty = true;
      refreshOut();
      syncMarks();
    }));
    $$('[data-gocat]', el).forEach((b) => b.addEventListener('click', () => gotoCat(b.dataset.gocat)));
    paintCats();
  };

  const paintCats = () => {
    $('#cpCats', el).innerHTML = visibleCats().map((cat) => {
      const n = (st.sel[cat.key] || []).length;
      return `<button type="button" class="toggle ${cat.key === catKey && !q ? 'on' : ''}" data-cat="${cat.key}">${esc(cat.label)}${n ? ` <small>${n}</small>` : ''}${st.rand[cat.key] ? ' 🎲' : ''}</button>`;
    }).join('');
    $$('[data-cat]', $('#cpCats', el)).forEach((b) => b.addEventListener('click', () => gotoCat(b.dataset.cat)));
    const cat = curCat();
    $('#cpRand', el).checked = !!st.rand[cat.key];
    $('#cpRandLb span', el).textContent = `🎲 ${cat.label}: 생성할 때마다 하나만`;
    const sel = st.sel[cat.key] || [];
    $('#cpRandHint', el).textContent = st.rand[cat.key]
      ? (sel.length > 1 ? `고른 ${sel.length}개 중 하나를 생성할 때마다 바꿔 넣습니다.`
        : sel.length ? '하나만 골라 두면 늘 그것이 들어갑니다. 더 고르면 그중에서 뽑습니다.'
          : `고른 게 없으면 ${cat.label} 전체에서 하나를 뽑습니다.`)
      : '고른 태그를 모두 넣습니다.';
  };

  const gotoCat = (k) => {
    catKey = k;
    S().composeCat = k;
    ctx.save();
    if (q) { q = ''; $('#cpQ', el).value = ''; }
    openSecs.clear();
    renderSecs();
    paintCats();
    const tabs = $('#cpCats', el);
    tabs.scrollIntoView({ block: 'nearest' });
    const on = $(`[data-cat="${k}"]`, tabs);
    if (on) on.scrollIntoView({ inline: 'center', block: 'nearest' });
  };

  const syncMarks = () => {
    $$('#cpSecs [data-tag]', el).forEach((b) => b.classList.toggle('on', (st.sel[b.dataset.tcat] || []).includes(b.dataset.tag)));
    $$('#cpSecs details[data-sec]', el).forEach((d) => {
      const [ck, axis] = d.dataset.sec.split('|');
      const cat = scene.cats.find((x) => x.key === ck);
      const sec = cat && cat.secs.find((s) => s.key === axis);
      const sel = st.sel[ck] || [];
      const n = sec ? sec.tags.filter((t) => sel.includes(t[0])).length : 0;
      const badge = $('.cnt', d);
      if (badge) badge.textContent = n ? ` · ${n}` : '';
    });
  };

  const pick = (cat, sec, tag) => {
    const sel = selOf(cat.key);
    const has = sel.includes(tag);
    if (has) {
      st.sel[cat.key] = sel.filter((t) => t !== tag);
    } else {
      if (sec.single) { const own = new Set(sec.tags.map((t) => t[0])); st.sel[cat.key] = sel.filter((t) => !own.has(t)); }
      st.sel[cat.key].push(tag);
    }
    dirty = true;
    refreshOut();
    syncMarks();
  };

  const tileHtml = (cat, sec, t, thumbs) => `<button type="button" class="dt" data-tcat="${cat.key}" data-tag="${esc(t[0])}" title="${esc(t[0])}">
    ${thumbs && thumbs[t[0]] ? `<img alt="" loading="lazy" src="data:image/webp;base64,${thumbs[t[0]]}">` : '<span class="noimg">?</span>'}
    <span class="lb">${esc(t[1] || t[0])}</span><span class="en">${esc(t[0])}</span></button>`;

  const bindTiles = (box, cat, sec) => {
    $$('[data-tag]', box).forEach((b) => b.addEventListener('click', () => {
      const c2 = scene.cats.find((x) => x.key === b.dataset.tcat) || cat;
      const s2 = sec || scene.byTag.get(b.dataset.tag)?.sec;
      pick(c2, s2, b.dataset.tag);
    }));
    syncMarks();
  };

  const fillSec = async (d, cat, sec) => {
    const box = $('.dz-content', d);
    const tags = sec.tags.filter(tVis);
    box.innerHTML = '<div class="hint">썸네일을 받는 중…</div>';
    let thumbs = {};
    try { thumbs = await loadThumbs(sec.key); } catch { /* 그림 없이 이름만 */ }
    box.innerHTML = `<div class="dz-grid">${tags.map((t) => tileHtml(cat, sec, t, thumbs)).join('')}</div>`;
    bindTiles(box, cat, sec);
  };

  const renderSecs = () => {
    const box = $('#cpSecs', el);
    if (q) { renderSearch(box); return; }
    const cat = curCat();
    const secs = cat.secs.filter((s) => sVis(cat, s));
    box.innerHTML = secs.map((s) => `<details class="dz-part" data-sec="${cat.key}|${s.key}" ${openSecs.has(s.key) ? 'open' : ''}>
      <summary>${esc(s.label)} <small>${s.tags.filter(tVis).length}${s.single ? ' · 하나만' : ''}</small><small class="cnt"></small></summary>
      <div class="dz-content"></div></details>`).join('') || '<div class="empty">보이는 항목이 없습니다</div>';
    $$('details', box).forEach((d) => {
      const sec = cat.secs.find((s) => s.key === d.dataset.sec.split('|')[1]);
      const fillOnce = () => { if (d.dataset.filled) return; d.dataset.filled = '1'; fillSec(d, cat, sec); };
      if (d.open) fillOnce();
      d.addEventListener('toggle', () => {
        if (d.open) { openSecs.add(sec.key); fillOnce(); } else { openSecs.delete(sec.key); }
      });
    });
    syncMarks();
  };

  // 모든 분류에서 찾기: 맞는 태그를 분류 · 묶음별로 보여 준다. 썸네일 묶음은 맞는 게 있는 것만 받는다.
  const renderSearch = async (box) => {
    const s = q.toLowerCase();
    const groups = [];
    let total = 0;
    for (const cat of visibleCats()) {
      for (const sec of cat.secs) {
        if (!sVis(cat, sec)) continue;
        const hits = sec.tags.filter((t) => tVis(t) && (t[0].includes(s) || (t[1] && t[1].includes(q))));
        if (!hits.length) continue;
        const room = SEARCH_MAX - total;
        if (room <= 0) break;
        groups.push({ cat, sec, hits: hits.slice(0, room), more: Math.max(0, hits.length - room) });
        total += Math.min(hits.length, room);
      }
    }
    if (!groups.length) { box.innerHTML = '<div class="empty">맞는 태그가 없습니다</div>'; return; }
    const token = q;
    box.innerHTML = groups.map((g, i) => `<div class="cp-hitgrp"><div class="hint" style="margin:10px 0 6px"><b>${esc(g.cat.label)}</b> · ${esc(g.sec.label)}${g.more ? ` (+${g.more})` : ''}</div>
      <div class="dz-grid" data-g="${i}">${g.hits.map((t) => tileHtml(g.cat, g.sec, t, null)).join('')}</div></div>`).join('')
      + (total >= SEARCH_MAX ? `<p class="hint">앞의 ${SEARCH_MAX}개만 보입니다. 더 자세히 적어 보세요.</p>` : '');
    groups.forEach((g, i) => bindTiles($(`[data-g="${i}"]`, box), g.cat, g.sec));
    // 썸네일은 묶음 6개까지만 받는다(짧은 검색어로 수십 MB 를 받지 않게).
    for (const [i, g] of groups.slice(0, 6).entries()) {
      try {
        const thumbs = await loadThumbs(g.sec.key);
        if (q !== token) return;
        const grid = $(`[data-g="${i}"]`, box);
        if (!grid) return;
        grid.innerHTML = g.hits.map((t) => tileHtml(g.cat, g.sec, t, thumbs)).join('');
        bindTiles(grid, g.cat, g.sec);
      } catch { /* 그림 없이 */ }
    }
  };

  const commit = () => {
    st.extra = $('#cpExtra', el).value;
    const cur = compose();
    for (const k of Object.keys(st.sel)) if (!st.sel[k].length) delete st.sel[k];
    Object.assign(cur, { sel: st.sel, rand: Object.fromEntries(Object.entries(st.rand).filter(([, v]) => v)), extra: st.extra, count: st.count, adult: st.adult });
    cur.rolled = {};
    composeBody();
    ctx.save();
    dirty = false;
  };

  // ------------------------------------------------ 이벤트
  $('#cpClose', el).addEventListener('click', () => {
    if (dirty && !confirm('바꾼 조합을 버리고 닫을까요?')) return;
    ctx.closeModal();
  });
  $('#cpDone', el).addEventListener('click', () => { commit(); ctx.closeModal(); onDone(false); });
  $('#cpGo', el).addEventListener('click', () => { commit(); ctx.closeModal(); onDone(true); });
  $('#cpClear', el).addEventListener('click', () => {
    if (!confirm('고른 태그와 🎲 를 모두 지울까요?')) return;
    st.sel = {};
    st.rand = {};
    st.extra = '';
    $('#cpExtra', el).value = '';
    dirty = true;
    refreshOut();
    syncMarks();
  });
  $$('[data-count]', el).forEach((b) => b.addEventListener('click', () => { st.count = b.dataset.count; dirty = true; paintCount(); refreshOut(); }));
  $('#cpExtra', el).addEventListener('input', (e) => { st.extra = e.target.value; dirty = true; refreshOut(); });
  $('#cpRand', el).addEventListener('change', (e) => { st.rand[curCat().key] = e.target.checked; dirty = true; refreshOut(); });
  $('#cpAdult', el).addEventListener('change', (e) => {
    st.adult = e.target.checked;
    dirty = true;
    if (!st.adult && curCat().adult) catKey = visibleCats()[0].key;
    refreshOut();
    renderSecs();
  });
  let timer = null;
  $('#cpQ', el).addEventListener('input', (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      q = e.target.value.trim();
      paintCats();
      renderSecs();
    }, 200);
  });

  paintCount();
  refreshOut();
  renderSecs();
  body.scrollTop = 0;
}
