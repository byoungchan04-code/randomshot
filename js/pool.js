// 프롬프트 풀: tools/export_pool.py 가 만든 naia_pool.bin.gz 를 읽고 거르고 뽑는다.
const RATING_CHARS = ['g', 's', 'q', 'e'];
const ARRAY_TYPES = { B: Uint8Array, H: Uint16Array, I: Uint32Array };

export class Pool {
  static async fromBlob(blob) {
    const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
    let buffer;
    if (head[0] === 0x1f && head[1] === 0x8b) {
      const stream = blob.stream().pipeThrough(new DecompressionStream('gzip'));
      buffer = await new Response(stream).arrayBuffer();
    } else {
      buffer = await blob.arrayBuffer();
    }
    return Pool.fromBuffer(buffer);
  }

  static fromBuffer(buffer) {
    const dv = new DataView(buffer);
    const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
    if (magic !== 'NPL1') throw new Error('프롬프트 풀 파일이 아닙니다 (naia_pool.bin.gz 를 고르세요)');
    const headLen = dv.getUint32(4, true);
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, headLen)));
    const base = 8 + headLen;
    const sections = {};
    for (const s of header.sections) {
      const T = ARRAY_TYPES[s.type];
      sections[s.name] = new T(buffer, base + s.offset, s.length);
    }
    return new Pool(header, sections);
  }

  constructor(header, sections) {
    this.header = header;
    this.count = header.count;
    this.tags = header.tags;
    this.strings = header.strings;
    this.s = sections;
    this.tagIndex = new Map();
    this.tags.forEach((t, i) => this.tagIndex.set(t, i));
    this.ko = new Array(this.tags.length);
    for (const [k, v] of Object.entries(header.ko || {})) this.ko[Number(k)] = v;
    this.characters = header.characters || []; // [name, features, count, ko]
    this.artists = header.artists || [];       // [name, count]
    this.categories = header.categories || [];
  }

  info() {
    return {
      count: this.count,
      tags: this.tags.length,
      created: this.header.created,
      ratingCounts: this.header.ratingCounts || {},
      characters: this.characters.length,
      artists: this.artists.length,
    };
  }

  rowTagIds(i) {
    const o = this.s.offsets;
    return this.s.tagIds.subarray(o[i], o[i + 1]);
  }

  row(i) {
    const ids = this.rowTagIds(i);
    return {
      index: i,
      rating: RATING_CHARS[this.s.rating[i]],
      width: this.s.width[i],
      height: this.s.height[i],
      score: this.s.score[i],
      character: this.strings[this.s.charRef[i]] || '',
      artist: this.strings[this.s.artistRef[i]] || '',
      copyright: this.strings[this.s.copyrightRef[i]] || '',
      tags: Array.from(ids, (id) => this.tags[id]),
    };
  }

  maskOf(tag) {
    const id = this.tagIndex.get(tag);
    return id === undefined ? 0 : this.s.tagMask[id];
  }

  /**
   * 조건에 맞는 행 번호 목록.
   * include 는 모두 포함(AND), exclude 는 하나라도 있으면 제외.
   * 반환: { rows: Uint32Array, missing: [사전에 없는 포함 태그] }
   */
  filter({ ratings, include = [], exclude = [], minScore = 0 }) {
    const ratingOk = new Uint8Array(4);
    for (const r of ratings || RATING_CHARS) ratingOk[RATING_CHARS.indexOf(r)] = 1;
    const flags = new Uint8Array(this.tags.length); // 1 = 포함, 2 = 제외
    const missing = [];
    const incIds = new Set();
    for (const t of include) {
      const id = this.tagIndex.get(t);
      if (id === undefined) missing.push(t);
      else incIds.add(id);
    }
    if (missing.length) return { rows: new Uint32Array(0), missing };
    for (const id of incIds) flags[id] = 1;
    for (const t of exclude) {
      const id = this.tagIndex.get(t);
      if (id !== undefined) flags[id] = 2;
    }
    const need = incIds.size;
    const out = new Uint32Array(this.count);
    let n = 0;
    const { rating, score, offsets, tagIds } = this.s;
    for (let i = 0; i < this.count; i++) {
      if (!ratingOk[rating[i]] || score[i] < minScore) continue;
      let hit = 0;
      let bad = false;
      for (let k = offsets[i], end = offsets[i + 1]; k < end; k++) {
        const f = flags[tagIds[k]];
        if (f === 2) { bad = true; break; }
        if (f === 1) hit++;
      }
      if (!bad && hit >= need) out[n++] = i;
    }
    return { rows: out.slice(0, n), missing };
  }

  /** 태그 찾기: 영어 일부 또는 한글 키워드. 사용 빈도순. */
  searchTags(query, limit = 30) {
    const q = query.trim().toLowerCase().replace(/_/g, ' ');
    if (!q) return [];
    const starts = [];
    const contains = [];
    for (let i = 0; i < this.tags.length && starts.length < limit; i++) {
      const t = this.tags[i];
      const ko = this.ko[i] || '';
      if (t.startsWith(q)) starts.push(i);
      else if (contains.length < limit && (t.includes(q) || ko.includes(q))) contains.push(i);
    }
    return [...starts, ...contains].slice(0, limit).map((i) => ({ tag: this.tags[i], ko: this.ko[i] || '' }));
  }

  searchCharacters(query, limit = 30) {
    const q = query.trim().toLowerCase().replace(/_/g, ' ');
    if (!q) return [];
    const out = [];
    for (const c of this.characters) {
      if (c[0].includes(q) || (c[3] && c[3].includes(q))) {
        out.push({ name: c[0], features: c[1], count: c[2], ko: c[3] || '' });
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  searchArtists(query, limit = 30) {
    const q = query.trim().toLowerCase().replace(/_/g, ' ');
    if (!q) return [];
    const out = [];
    for (const a of this.artists) {
      if (a[0].includes(q)) {
        out.push({ name: a[0], count: a[1] });
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  randomArtist() {
    if (!this.artists.length) return '';
    return this.artists[Math.floor(Math.random() * this.artists.length)][0];
  }
}
