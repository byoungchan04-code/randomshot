// 캐릭터 썸네일.
// 1) 캐릭터 디자인 화면에서 생성한 그림 - 폰 IndexedDB 'ct:<슬롯 id>'
// 2) NAIA 캐릭터 미리보기 팩(V5 · 384px · 18,150명) - 슬롯 이름이나 프롬프트 속 캐릭터 태그로 찾아
//    HuggingFace 에서 한 명 분(약 20KB)만 받는다(작가 견본과 같은 방식).
import * as A from './artists.js';
import * as db from './db.js';
import { splitPromptKeepGroups } from './prompt.js';

let ctx = null;
const ownUrls = new Map(); // 슬롯 id -> objectURL
const SKIP = new Set(['girl', 'boy', 'other', '1girl', '1boy', '1other', 'solo']);

export function initCharThumbs(c) { ctx = c; }

export function charIndex() {
  return A.loadCharIndex(ctx.bundle()?.chars?.version || '');
}

/** 슬롯에서 NAIA 팩에 있는 캐릭터를 찾는다: 이름 메모 → 프롬프트 태그 차례. */
export function matchRow(idx, c) {
  for (const raw of [c.name, ...splitPromptKeepGroups(String(c.prompt || ''))]) {
    let t = String(raw || '').trim().toLowerCase();
    const m = t.match(/^-?(?:\d+\.?\d*|\.\d+)::([\s\S]*?)::$/);
    if (m) t = m[1].trim();
    t = t.replace(/^[{[]+|[}\]]+$/g, '').replace(/_/g, ' ').trim();
    if (!t || SKIP.has(t)) continue;
    const row = A.entryOf(idx, t);
    if (row) return row;
  }
  return null;
}

export async function ownUrl(id) {
  if (!id) return null;
  if (ownUrls.has(id)) return ownUrls.get(id);
  const blob = await db.kvGet(`ct:${id}`).catch(() => null);
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  ownUrls.set(id, url);
  return url;
}

function forget(id) {
  const old = ownUrls.get(id);
  if (old) URL.revokeObjectURL(old);
  ownUrls.delete(id);
}

export async function setOwnThumb(id, blob) {
  await db.kvSet(`ct:${id}`, blob);
  forget(id);
}

export async function removeOwnThumb(id) {
  await db.kvDel(`ct:${id}`).catch(() => {});
  forget(id);
}

/**
 * 썸네일로 둘 그림: 크기는 그대로 두고 WebP 로만 바꾼다(투명 배경을 살린다).
 * 크게 보기에서 폰 화면을 채워 보여 주므로 줄이면 흐려진다(1.6.0 까지는 긴 변 512px 로 줄였다).
 * 긴 변이 THUMB_MAX_PX 를 넘는 그림만 그 크기로 줄인다.
 */
const THUMB_MAX_PX = 2048;
export async function encodeThumb(blob) {
  const bmp = await createImageBitmap(blob);
  const scale = Math.min(1, THUMB_MAX_PX / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  return new Promise((res) => c.toBlob((b) => res(b || blob), 'image/webp', 0.92));
}

/** 슬롯 칸 하나(el 안의 <img>)를 채운다. */
export async function fillSlotThumb(el, c) {
  const img = el.querySelector('img');
  if (!img || !c) return;
  el.classList.remove('has', 'own');
  el.classList.add('loading');
  try {
    const own = await ownUrl(c.id);
    if (own) { img.src = own; el.classList.add('has', 'own'); return; }
    const idx = await charIndex();
    const row = matchRow(idx, c);
    if (!row) return;
    img.src = await A.thumbUrl(idx, row);
    el.classList.add('has');
  } catch { /* 썸네일 없이 둔다 */ } finally {
    el.classList.remove('loading');
  }
}

/** 캐릭터 찾기 결과(data-artist="이름" + <img>)에 팩 썸네일을 붙인다. */
export function fillResultThumbs(box) {
  return charIndex().then((idx) => A.observeTiles(box, idx)).catch(() => null);
}

/** 썸네일 크게 보기. onChange 는 썸네일을 지웠을 때 부른다. */
export async function openCharThumb(c, label, onChange = () => {}) {
  const own = await ownUrl(c.id);
  const idx = own ? null : await charIndex().catch(() => null);
  const row = idx ? matchRow(idx, c) : null;
  const esc = ctx.esc;
  ctx.openSheet(`
    <h3>${esc(label)}</h3>
    <div class="artist-big char-big" id="ctBig">${own || row ? '<div class="hint">그림을 여는 중…</div>' : '<div class="hint">썸네일이 없습니다</div>'}</div>
    <p class="hint">${own ? '캐릭터 디자인 화면에서 생성한 그림입니다.'
      : row ? `NAIA 캐릭터 미리보기(V5) · <span class="kbd">${esc(row[0])}</span>`
        : 'NAIA 캐릭터 미리보기에 없는 캐릭터입니다. 🎨 디자인 화면에서 생성하면 그 그림이 썸네일이 됩니다.'}</p>
    <div class="row" style="margin-top:10px">
      ${own ? '<button class="btn danger" type="button" id="ctDel">썸네일 지우기</button>' : ''}
      <button class="btn" type="button" id="ctClose">닫기</button>
    </div>`, async (sheet) => {
    const box = ctx.$('#ctBig', sheet);
    try {
      const src = own || (row ? await A.thumbUrl(idx, row) : '');
      if (src && box) box.innerHTML = `<img src="${src}" alt="">`;
    } catch (e) {
      if (box) box.innerHTML = `<div class="hint">그림을 받지 못했습니다 (${esc(e.message)})</div>`;
    }
    const del = ctx.$('#ctDel', sheet);
    if (del) del.addEventListener('click', async () => {
      if (!confirm('이 캐릭터의 썸네일을 지울까요? (생성 기록의 그림은 그대로입니다)')) return;
      await removeOwnThumb(c.id);
      ctx.closeModal();
      onChange();
    });
    ctx.$('#ctClose', sheet).addEventListener('click', () => ctx.closeModal());
  });
}
