// NovelAI 이미지 API. 요청 모양은 NAIA 2.0 Portable(core/api_service.py, nai_model_contract.py)을 따른다.
const GENERATE_URL = 'https://image.novelai.net/ai/generate-image';
const SUBSCRIPTION_URL = 'https://image.novelai.net/user/subscription';

export const MODELS = {
  NAID5F: { label: 'V5 Full', api: 'nai-diffusion-5-full', profile: 'v5' },
  NAID5FM: {
    label: 'V5 Full Medium (14스텝 고정)', api: 'nai-diffusion-5-full-medium', profile: 'v5', noNegative: true,
    fixed: { steps: 14, sampler: 'k_euler_ancestral', scheduler: 'karras', rescale: 0 },
  },
  NAID5C: { label: 'V5 Curated', api: 'nai-diffusion-5-curated', profile: 'v5' },
  'NAID4.5F': { label: 'V4.5 Full', api: 'nai-diffusion-4-5-full', profile: 'v4.5' },
  NAID4: { label: 'V4 Full', api: 'nai-diffusion-4-full', profile: 'v4' },
  NAID3: { label: 'V3 (Anime)', api: 'nai-diffusion-3', profile: 'v3' },
};
const MODEL_ALIASES = {
  'NAID5.0F': 'NAID5F', 'NAID5.0C': 'NAID5C', 'NAID4.5': 'NAID4.5F', 'NAID4.5C': 'NAID4.5F',
  'NAID4.0F': 'NAID4', 'NAID4.0C': 'NAID4',
};
export const DEFAULT_MODEL = 'NAID4.5F';

export const SAMPLERS = [
  ['k_euler_ancestral', 'Euler Ancestral'], ['k_euler', 'Euler'], ['k_dpmpp_2s_ancestral', 'DPM++ 2S Ancestral'],
  ['k_dpmpp_2m_sde', 'DPM++ 2M SDE'], ['k_dpmpp_2m', 'DPM++ 2M'], ['k_dpmpp_sde', 'DPM++ SDE'], ['ddim', 'DDIM (V3)'],
];
export const SCHEDULERS = ['karras', 'native', 'exponential', 'polyexponential'];

export function normalizeModelKey(key) {
  const k = String(key || '').trim().toUpperCase();
  const fixed = MODEL_ALIASES[k] || k;
  return MODELS[fixed] ? fixed : DEFAULT_MODEL;
}

export function isV5(key) {
  return MODELS[normalizeModelKey(key)].profile === 'v5';
}

/** 서버가 고정하는 값까지 반영한, 실제로 나갈 파라미터. */
export function effectiveParams(p) {
  const spec = MODELS[normalizeModelKey(p.model)];
  return { ...p, ...(spec.fixed || {}) };
}

/** Opus 무료 생성 조건(V4.5 이하): 1MP 이하 · 28스텝 이하. V5 는 별도 사용량. */
export function costHint(p) {
  const e = effectiveParams(p);
  if (isV5(e.model)) return { kind: 'v5', text: 'V5 사용량 차감' };
  if (e.width * e.height <= 1048576 && e.steps <= 28) return { kind: 'free', text: 'Opus 무료 범위' };
  return { kind: 'anlas', text: 'Anlas 소모' };
}

export function buildPayload({ prompt, negative, characters = [], model, width, height, steps, cfg, rescale,
  sampler, scheduler, seed, varPlus }) {
  const key = normalizeModelKey(model);
  const spec = MODELS[key];
  const fx = spec.fixed || {};
  const neg = spec.noNegative ? '' : (negative || '');
  const p = {
    width: snap64(width),
    height: snap64(height),
    n_samples: 1,
    seed,
    extra_noise_seed: seed,
    sampler: fx.sampler || sampler || 'k_euler_ancestral',
    steps: fx.steps || steps || 28,
    scale: Number(cfg ?? 5),
    negative_prompt: neg,
    cfg_rescale: fx.rescale ?? Number(rescale ?? 0),
    noise_schedule: fx.scheduler || scheduler || 'karras',
    params_version: 3,
    legacy: false,
    legacy_v3_extend: false,
  };
  if (varPlus) {
    const sigma = spec.profile === 'v4.5' ? 58 : (spec.profile === 'v4' || spec.profile === 'v3') ? 19 : null;
    if (sigma !== null) p.skip_cfg_above_sigma = sigma;
  } else {
    p.skip_cfg_above_sigma = null;
  }
  if (spec.profile === 'v3') {
    p.sm = false;
    p.sm_dyn = false;
  } else {
    Object.assign(p, {
      add_original_image: true,
      legacy_uc: false,
      autoSmea: true,
      prefer_brownian: true,
      ucPreset: 0,
      use_coords: false,
      v4_negative_prompt: { caption: { base_caption: neg, char_captions: [] }, legacy_uc: false },
      v4_prompt: { caption: { base_caption: prompt, char_captions: [] }, use_coords: false, use_order: true },
    });
    // 모든 캐릭터에 자리가 있을 때만 use_coords 를 켠다(NAIA 와 같음). 아니면 NAI 가 알아서 놓는다.
    const coords = characters.length > 0 && characters.every((c) => c.center);
    p.use_coords = coords;
    p.v4_prompt.use_coords = coords;
    for (const c of characters) {
      const centers = [coords ? { x: c.center.x, y: c.center.y } : { x: 0.5, y: 0.5 }];
      p.v4_prompt.caption.char_captions.push({ char_caption: c.prompt, centers });
      p.v4_negative_prompt.caption.char_captions.push({ char_caption: spec.noNegative ? '' : (c.uc || ''), centers });
    }
  }
  return {
    payload: { input: prompt, model: spec.api, action: 'generate', parameters: p },
    multipart: spec.profile === 'v5',
  };
}

function snap64(v) {
  const n = Math.round(Number(v) / 64) * 64;
  return Math.max(64, Math.min(n || 1024, 2048));
}

export class NaiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/** 생성 요청. PNG Blob 을 돌려준다. */
export async function generateImage(token, { payload, multipart }, signal) {
  const headers = { Authorization: `Bearer ${token}` };
  let body;
  if (multipart) {
    // V5: multipart/form-data 의 `request` 파트(파일명 blob)에 JSON 을 담는다.
    body = new FormData();
    body.append('request', new Blob([JSON.stringify(payload)], { type: 'application/json' }), 'blob');
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(payload);
  }
  let res;
  try {
    res = await fetch(GENERATE_URL, { method: 'POST', headers, body, signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new NaiError(`네트워크 오류: ${e.message}`, 0);
  }
  if (!res.ok) {
    let msg = '';
    try {
      const text = await res.text();
      try { msg = JSON.parse(text).message || text; } catch { msg = text; }
    } catch { /* 본문 없음 */ }
    throw new NaiError(explainStatus(res.status, msg), res.status);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return new Blob([bytes], { type: 'image/png' });
  const file = await unzipFirst(bytes);
  return new Blob([file], { type: sniffImageType(file) });
}

function explainStatus(status, msg) {
  const detail = msg ? ` (${String(msg).slice(0, 200)})` : '';
  switch (status) {
    case 400: return `요청이 거부되었습니다${detail}`;
    case 401: return `토큰이 올바르지 않습니다. 설정에서 영구 토큰(pst-…)을 확인하세요${detail}`;
    case 402: return `Anlas 또는 사용량이 부족합니다${detail}`;
    case 403: return `권한이 없습니다(구독 상태 확인)${detail}`;
    case 429: return `다른 생성이 진행 중이거나 요청이 너무 잦습니다${detail}`;
    default: return `NovelAI 오류 HTTP ${status}${detail}`;
  }
}

function sniffImageType(b) {
  if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) return 'image/webp';
  return 'application/octet-stream';
}

/** 응답 zip 의 첫 파일을 꺼낸다(중앙 디렉터리 기준이라 data descriptor 가 있어도 된다). */
export async function unzipFirst(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new NaiError('응답을 해석할 수 없습니다(zip 아님)', 0);
  const cd = dv.getUint32(eocd + 16, true);
  if (dv.getUint32(cd, true) !== 0x02014b50) throw new NaiError('응답 zip 이 손상되었습니다', 0);
  const method = dv.getUint16(cd + 10, true);
  const compSize = dv.getUint32(cd + 20, true);
  const localOff = dv.getUint32(cd + 42, true);
  const nameLen = dv.getUint16(localOff + 26, true);
  const extraLen = dv.getUint16(localOff + 28, true);
  const start = localOff + 30 + nameLen + extraLen;
  const data = bytes.subarray(start, start + compSize);
  if (method === 0) return data;
  if (method === 8) {
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  throw new NaiError(`지원하지 않는 압축 방식(${method})`, 0);
}

const TIERS = ['Paper', 'Tablet', 'Scroll', 'Opus'];

/** 구독 정보: Anlas, V5 사용량(%), 등급. */
export async function fetchSubscription(token) {
  const res = await fetch(SUBSCRIPTION_URL, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new NaiError(explainStatus(res.status, ''), res.status);
  const d = await res.json();
  const t = d.trainingStepsLeft || {};
  const anlas = (Number(t.fixedTrainingStepsLeft) || 0) + (Number(t.purchasedTrainingSteps) || 0);
  const usage = d.usage && typeof d.usage === 'object' ? Number(d.usage.percent) : null;
  return {
    anlas,
    usage: Number.isFinite(usage) ? usage : null,
    tier: TIERS[d.tier] || `tier ${d.tier}`,
    active: d.active,
    expiresAt: d.expiresAt || null,
  };
}

export function randomSeed() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] % 4294967295;
}
