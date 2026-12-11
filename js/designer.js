// 캐릭터 디자인: NAIA 캐릭터 파츠(머리 · 눈 · 신체 · 종족 · 의상 · 소품 · 소지품)를 썸네일로 골라
// 캐릭터 슬롯(NovelAI 캐릭터 프롬프트)을 만든다. NAIA 캐릭터 제작(V5)처럼 화면 안에서 바로 생성해 보고,
// 고른 그림은 그 캐릭터의 썸네일이 된다.
import { splitPromptKeepGroups } from './prompt.js';
import { setOwnThumb, shrinkForThumb, ownUrl } from './charthumbs.js';

let ctx = null;
let partsPromise = null;
const thumbCache = new Map(); // part key -> Promise<{tag: base64}>

const GENDERS = [['girl', '여자'], ['boy', '남자'], ['other', '기타']];
const GENDER_TAGS = new Set(['girl', 'boy', 'other', '1girl', '1boy', '1other']);
const RES = [['standard', '표준'], ['high', '고해상도'], ['ultra', '초고해상도']];
const STYLES = [['naia', 'NAIA 기본'], ['preset', '프리셋 그림체']];
const MAX_CANDS = 8;
const NEG_RE = /^-(?:\d+\.?\d*|\.\d+)::([\s\S]*?)::$/;

export function initDesigner(c) { ctx = c; }

const esc = (s) => ctx.esc(s);
const $ = (sel, root) => ctx.$(sel, root);
const $$ = (sel, root) => ctx.$$(sel, root);

function version() { return ctx.bundle()?.designer?.version || ''; }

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
function parsePrompt(prompt, byTag) {
  let gender = 'girl';
  let neg = '';
  const sel = [];
  const extra = [];
  splitPromptKeepGroups(String(prompt || '')).forEach((raw, i) => {
    const t = String(raw).trim();
    if (!t) return;
    const low = t.toLowerCase();
    if (i === 0 && GENDER_TAGS.has(low)) { gender = low.replace(/^1/, ''); return; }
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
export async function openDesigner(slotIndex = null, onDone = () => {}) {
  const S = ctx.S;
  const el = $('#designer');
  el.innerHTML = '<div class="dz-top"><b>캐릭터 디자인</b></div><div class="dz-body"><div class="empty">파츠 목록을 읽는 중…</div></div>';
  el.hidden = false;
  ctx.openModal('designer');
  let data;
  try {
    data = await loadParts();
  } catch (e) {
    $('.dz-body', el).innerHTML = `<div class="empty">${esc(e.message)}</div><div class="row"><button class="btn" type="button" id="dzX">닫기</button></div>`;
    $('#dzX', el).addEventListener('click', () => ctx.closeModal());
    return;
  }
  const slot = slotIndex !== null ? S.characters[slotIndex] : null;
  const st = slot ? parsePrompt(slot.prompt, data.byTag) : { gender: 'girl', sel: [], extra: '', neg: '' };
  st.name = slot ? slot.name : '';
  let blockKey = S.designerBlock && data.blocks.some((b) => b.key === S.designerBlock) ? S.designerBlock : data.blocks[0].key;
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
      <input type="text" id="dzName" class="grow" placeholder="캐릭터 이름 (메모)" value="${esc(st.name)}" autocomplete="off">
      <button class="btn small primary" type="button" id="dzSave">저장</button>
    </div>
    <div class="dz-body" id="dzBody">
      <div class="dz-preview">
        <div class="dz-stage" id="dzStage" role="button" tabindex="0" aria-label="크게 보기"></div>
        <div class="dz-cands" id="dzCands"></div>
        <div class="row dz-opts">${RES.map(([k, l]) => `<button type="button" class="toggle small ${(S.designRes || 'standard') === k ? 'on' : ''}" data-res="${k}">${l}</button>`).join('')}</div>
        <div class="row dz-opts between">
          <div class="row" style="gap:6px">${STYLES.map(([k, l]) => `<button type="button" class="toggle small ${(S.designStyle || 'naia') === k ? 'on' : ''}" data-style="${k}">${l}</button>`).join('')}</div>
          <label class="dz-check"><input type="checkbox" id="dzLock" disabled> 시드 고정 <span class="kbd" id="dzSeed" hidden></span></label>
        </div>
        <p class="hint" id="dzSpec" style="margin:6px 0 0"></p>
      </div>
      <div class="row between" style="margin-top:14px">
        <div class="row" style="gap:6px">${GENDERS.map(([k, l]) => `<button type="button" class="toggle ${st.gender === k ? 'on' : ''}" data-g="${k}">${l}</button>`).join('')}</div>
        <label class="row" style="gap:6px;font-size:13px;color:var(--muted)">성인 항목 <span class="switch"><input type="checkbox" id="dzAdult" ${adult() ? 'checked' : ''}><i></i></span></label>
      </div>
      <div class="dz-sel" id="dzSel"></div>
      <label class="field" style="margin-top:10px"><span>기타 · 직접 넣을 태그 (쉼표로)</span>
        <textarea id="dzExtra" rows="2" spellcheck="false" placeholder="예: hakurei reimu, smile">${esc(st.extra)}</textarea></label>
      <label class="field" style="margin-top:8px"><span>네거티브 · 이 캐릭터에서 빼고 싶은 것 (-1 가중치로 들어갑니다)</span>
        <textarea id="dzNeg" rows="1" spellcheck="false" placeholder="예: weapon, tail">${esc(st.neg)}</textarea></label>
      <div class="mono dz-out" id="dzOut"></div>
      <div class="dz-blocks" id="dzBlocks">${data.blocks.map((b) => `<button type="button" class="toggle ${b.key === blockKey ? 'on' : ''}" data-b="${b.key}">${esc(b.label)}</button>`).join('')}</div>
      <input type="search" id="dzQ" placeholder="이 묶음에서 찾기 (영어 · 한글)" autocomplete="off" style="margin-top:8px">
      <div id="dzParts"></div>
      <div class="row" style="margin-top:14px">
        <button class="btn primary" type="button" id="dzSave2">저장</button>
        <button class="btn" type="button" id="dzGen">저장하고 생성 탭에서 그리기 ▶</button>
      </div>
    </div>
    <div class="dz-bar">
      <button type="button" class="dz-mini" id="dzMini" aria-label="미리보기로 가기"></button>
      <button type="button" class="btn primary" id="dzGo">▶ 생성</button>
    </div>`;

  const body = $('#dzBody', el);

  // ------------------------------------------------ 미리보기
  const paintSpec = () => {
    const spec = ctx.designSpec(S.designStyle || 'naia', S.designRes || 'standard');
    $('#dzSpec', el).textContent = `${spec.label} · ${spec.width}×${spec.height} · ${spec.cost}`;
  };
  const secs = () => Math.floor((Date.now() - genStart) / 1000);
  const paintStage = () => {
    const stage = $('#dzStage', el);
    const c = cands[picked];
    let inner;
    if (c) inner = `<img src="${c.url}" alt="생성한 그림">`;
    else if (savedThumb) inner = `<img src="${savedThumb}" alt="저장된 썸네일"><span class="dz-tag">저장된 썸네일</span>`;
    else inner = '<div class="dz-ph">▶ 생성을 누르면 여기에 그립니다<br><small>고른 그림이 이 캐릭터의 썸네일이 됩니다</small></div>';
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
    go.disabled = generating;
    go.textContent = generating ? `생성 중… ${secs()}초` : '▶ 생성';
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
      const { blob, meta } = await ctx.generateDesign({ prompt, gender: st.gender, style: S.designStyle || 'naia',
        res: S.designRes || 'standard', seed: seedLock ? lockedSeed : null });
      if (el.hidden) return; // 그사이 닫혔다(생성 기록에는 남아 있다)
      cands.unshift({ blob, url: URL.createObjectURL(blob), seed: meta.seed, prompt });
      while (cands.length > MAX_CANDS) URL.revokeObjectURL(cands.pop().url);
      picked = 0;
      dirty = true;
    } catch (e) {
      ctx.toast(e.message, true);
    } finally {
      generating = false;
      clearInterval(genTimer);
      if (!el.hidden) { paintGo(); paintStage(); paintCands(); paintSeed(); }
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
    $('#dzSel', el).innerHTML = rows || '<p class="hint" style="margin:0">아래에서 고르면 묶음별로 여기에 쌓입니다</p>';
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
  const match = (t) => {
    if (!q) return true;
    const s = q.toLowerCase();
    return t[0].includes(s) || (t[1] && t[1].includes(q));
  };

  const fillPart = async (d, part) => {
    const box = $('.dz-content', d);
    const tags = part.tags.filter(match);
    if (part.kind === 'palette') {
      box.innerHTML = `<div class="swatches">${tags.map((t) => `<button type="button" class="sw" data-tag="${esc(t[0])}" title="${esc(t[0])}"><i style="background:${esc(t[2] || '#888')}"></i><span>${esc(t[1] || t[0].replace(/ (hair|eyes|skin)$/, ''))}</span></button>`).join('')}</div>`;
    } else if (part.kind === 'slider' || !part.thumbs) {
      box.innerHTML = `<div class="chipbox">${tags.map((t) => `<button type="button" class="toggle" data-tag="${esc(t[0])}">${esc(t[1] || t[0])}</button>`).join('')}</div>`;
    } else {
      box.innerHTML = '<div class="hint">썸네일을 받는 중…</div>';
      let thumbs = {};
      try { thumbs = await loadThumbs(part.key); } catch { /* 그림 없이 이름만 보인다 */ }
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
    const parts = block.parts.filter(partVisible).filter((p) => !q || p.tags.some(match));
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
    if (i !== null && S.characters[i]) {
      Object.assign(S.characters[i], { name: st.name, prompt: promptText });
    } else {
      S.characters.unshift({ id: ctx.uid(), name: st.name, prompt: promptText, uc: '', enabled: true, designed: true });
      i = 0;
    }
    const target = S.characters[i];
    if (!target.id) target.id = ctx.uid();
    ctx.save();
    const c = cands[picked];
    if (c) {
      try { await setOwnThumb(target.id, await shrinkForThumb(c.blob, 512)); } catch (e) { console.warn('썸네일 저장 실패', e); }
    }
    dirty = false;
    ctx.toast(`캐릭터 '${st.name || '이름 없음'}' 을 저장했습니다${c ? ' (썸네일 포함)' : ''}`);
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
    if (!S.useCharacters) S.useCharacters = true;
    S.characters[i].enabled = true;
    ctx.save();
    ctx.closeModal();
    onDone(i);
    ctx.generateNow();
  });
  $('#dzGo', el).addEventListener('click', runPreview);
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
  $$('[data-style]', el).forEach((b) => b.addEventListener('click', () => {
    S.designStyle = b.dataset.style;
    ctx.save();
    $$('[data-style]', el).forEach((x) => x.classList.toggle('on', x === b));
    paintSpec();
  }));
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
    S.designerBlock = blockKey;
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

  paintSpec();
  paintStage();
  paintSeed();
  paintGo();
  refreshOut();
  renderParts();
}
