// 프롬프트 엔지니어링: NAIA 의 특징 제거 · Auto-Hide · 선행/후행 고정 · 와일드카드 규칙을 따른다.

// export_pool.py 의 CATEGORY_BITS 와 같은 순서여야 한다.
export const CAT_BIT = {
  feature: 0, clothes: 1, clothing_event: 2, color: 3, location: 4,
  expression: 5, pose: 6, meta: 7, object: 8, noise: 9,
};

// [NAIA 옵션 키, 화면 이름, 분류 비트(없으면 원본 고유명사)]
export const PE_OPTIONS = [
  ['remove_character_name', '캐릭터명', null],
  ['remove_author', '작가', null],
  ['remove_work_title', '작품명', null],
  ['remove_character_features', '캐릭터 특징', 'feature'],
  ['remove_color', '색상', 'color'],
  ['remove_clothes', '의상', 'clothes'],
  ['remove_clothing_event', '의상 이벤트', 'clothing_event'],
  ['remove_expression', '표정', 'expression'],
  ['remove_pose_action', '포즈/동작', 'pose'],
  ['remove_location_and_background_color', '장소/배경', 'location'],
  ['remove_object_tags', '사물', 'object'],
  ['remove_meta_tags', '메타', 'meta'],
  ['remove_noise_tags', '저빈도', 'noise'],
];

const TAG_CONVERSION = {
  v: 'peace sign', 'double v': 'double peace', '|_|': 'bar eyes', '\\||/': 'open \\m/',
  ':|': 'neutral face', ';|': 'neutral face', 'eyepatch bikini': 'square bikini', 'tachi-e': 'character image',
};
const REVERSED_CONVERSION = Object.fromEntries(Object.entries(TAG_CONVERSION).map(([k, v]) => [v, k]));

export function splitList(text) {
  return String(text || '').split(/[,\n]/).map((t) => t.trim()).filter(Boolean);
}

/** Auto-Hide 묶음 문법: __x__ 포함, _x 단어 앞 경계, x_ 포함, 밑줄 없음 = 정확히 일치. */
function compileHidePattern(item) {
  const noLead = item.replace(/^_+/, '');
  const lead = item.length - noLead.length;
  const core = noLead.replace(/_+$/, '');
  const trail = noLead.length - core.length;
  if (!lead && !trail) return null;
  if (!core.trim()) return null;
  let needle = core.replace(/_/g, ' ');
  if (lead > 0 && trail === 0) needle = ' ' + needle;
  return (kw) => kw.includes(needle);
}

export function applyAutoHide(tags, autoHideText) {
  const items = splitList(autoHideText);
  const protectedKw = items.filter((i) => i.startsWith('~')).map((i) => i.slice(1).trim()).filter(Boolean);
  let hide = items.filter((i) => !i.startsWith('~'));
  for (const item of [...hide]) if (REVERSED_CONVERSION[item]) hide.push(REVERSED_CONVERSION[item]);
  const exact = new Set(hide);
  const patterns = hide.map(compileHidePattern).filter(Boolean);
  const isProtected = (kw) => protectedKw.some((p) => kw.includes(p) || kw === p);
  const kept = [];
  const removed = [];
  for (const kw of tags) {
    const hit = exact.has(kw) || patterns.some((p) => p(kw));
    if (hit && !isProtected(kw)) removed.push(kw);
    else kept.push(kw);
  }
  return { kept, removed };
}

/** 풀에서 뽑은 행 하나를 프리셋 규칙으로 거른다. */
export function refineRow(row, pool, preset) {
  const pe = preset.pe || {};
  const { kept, removed } = applyAutoHide(row.tags, preset.autoHide);
  let enabled = 0;
  for (const [key, , cat] of PE_OPTIONS) {
    if (cat && pe[key]) enabled |= 1 << CAT_BIT[cat];
  }
  const main = [];
  for (const t of kept) {
    if (enabled && (pool.maskOf(t) & enabled)) removed.push(t);
    else main.push(t);
  }
  const source = [];
  if (!pe.remove_character_name && row.character) source.push(...splitList(row.character));
  if (!pe.remove_author && row.artist) source.push(...splitList(row.artist).map((a) => `artist:${a}`));
  if (!pe.remove_work_title && row.copyright) source.push(...splitList(row.copyright));
  return { main, removed, source };
}

const CLOSED_EYES = new Set(['closed eyes', 'eyes closed']);
function isEyeFeature(tag) {
  const t = tag.trim().toLowerCase();
  if (CLOSED_EYES.has(t)) return false;
  return /\beyes$/.test(t) || /\bpupils$/.test(t) || t === 'heterochromia' || /\bsclera$/.test(t);
}

/** 본문에 눈 감음이 있으면 캐릭터 프롬프트의 눈 색 · 눈동자 태그를 뺀다(NAIA 감은 눈 맞추기). */
export function syncClosedEyes(body, characters) {
  const tags = splitList(body).map((t) => t.toLowerCase());
  if (!tags.some((t) => CLOSED_EYES.has(t))) return characters;
  return characters.map((c) => ({
    ...c,
    prompt: splitPromptKeepGroups(c.prompt).filter((t) => !isEyeFeature(t)).join(', '),
  }));
}

/** 쉼표로 나누되 `1.2::a, b::` 가중치 묶음과 {} [] () 안은 쪼개지 않는다. */
export function splitPromptKeepGroups(text) {
  const out = [];
  let buf = '';
  let depth = 0;
  let inWeight = false;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === ':' && s[i + 1] === ':') {
      inWeight = !inWeight;
      buf += '::';
      i++;
      continue;
    }
    if ('{[('.includes(ch)) depth++;
    if ('}])'.includes(ch)) depth = Math.max(0, depth - 1);
    if ((ch === ',' || ch === '\n') && depth === 0 && !inWeight) {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

/** __이름__ 을 와일드카드 목록의 한 줄로 바꾼다(없는 이름은 그대로 둔다). */
export function expandWildcards(text, wildcards, depth = 0) {
  if (!text || depth > 5) return text;
  let changed = false;
  const out = String(text).replace(/__([^\s,]+?)__/g, (m, name) => {
    const list = wildcards[name];
    if (!list || !list.length) return m;
    changed = true;
    return list[Math.floor(Math.random() * list.length)];
  });
  return changed ? expandWildcards(out, wildcards, depth + 1) : out;
}

/** 줄바꿈 · #주석 · 겹친 쉼표를 정리한다. */
export function cleanPrompt(text) {
  return String(text || '')
    .split('\n')
    .map((line) => line.replace(/(^|,)\s*#[^,]*/g, '$1'))
    .join(', ')
    .replace(/\s*,\s*(?:,\s*)*/g, ', ')
    .replace(/^\s*,\s*|\s*,\s*$/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export function joinParts(parts) {
  return cleanPrompt(parts.map((p) => cleanPrompt(p)).filter(Boolean).join(', '));
}

/** 최종 프롬프트 조립: [원본 고유명사] + 선행 + 본문 + 후행, 와일드카드 전개. */
// ---------------------------------------------------------------- 캐릭터 위치 (NAI V4+ char_captions[].centers)
// NovelAI 웹과 NAIA 처럼 5×5 칸: 열 A~E = x 0.1~0.9 (왼쪽→오른쪽), 행 1~5 = y 0.1~0.9 (위→아래).
export const POS_COLS = ['A', 'B', 'C', 'D', 'E'];
export function posCenter(pos) {
  const raw = String(pos || 'C3').toUpperCase();
  const f = (i) => (!Number.isInteger(i) || i < 0 || i > 4 ? 0.5 : Math.round((0.1 + i * 0.2) * 10) / 10);
  return { x: f(POS_COLS.indexOf(raw[0])), y: f(Number(raw[1]) - 1) };
}
/** n 명을 가운데 줄에 고르게 놓는 자리. */
export function posSpread(n) {
  const rows = { 1: ['C3'], 2: ['B3', 'D3'], 3: ['A3', 'C3', 'E3'], 4: ['A3', 'B3', 'D3', 'E3'], 5: ['A3', 'B3', 'C3', 'D3', 'E3'],
    6: ['A2', 'C2', 'E2', 'A4', 'C4', 'E4'] };
  return rows[Math.max(1, Math.min(6, n))];
}

/** positions 가 true 면 캐릭터마다 pos(A1~E5)를 centers 로 싣는다(NAI 'AI 선택' 끔). */
export function assemble({ preset, body, source = [], characters = [], useCharacters, wildcards = {}, expand = true, positions = false }) {
  const wc = expand ? (wildcards || {}) : {};
  const prompt = expandWildcards(joinParts([source.join(', '), preset.prefix, body, preset.postfix]), wc);
  const negative = expandWildcards(cleanPrompt(preset.negative), wc);
  let chars = useCharacters
    ? characters.filter((c) => c.enabled && String(c.prompt || '').trim()).slice(0, 6)
      .map((c) => ({ prompt: expandWildcards(cleanPrompt(c.prompt), wc), uc: expandWildcards(cleanPrompt(c.uc), wc),
        ...(positions ? { pos: c.pos || 'C3', center: posCenter(c.pos) } : {}) }))
    : [];
  if (preset.closedEyesSync !== false) chars = syncClosedEyes(body, chars);
  return { prompt: cleanPrompt(prompt), negative, characters: chars };
}
