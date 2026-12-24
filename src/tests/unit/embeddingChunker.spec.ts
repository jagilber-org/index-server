/**
 * #676 S2: the body chunker and the chunk key (design_676_body_vectors.md §2,
 * §7.2; the #676 slice plan by Morpheus).
 *
 * The fixtures use injected tokenizers, so every row is exact and needs no
 * model:
 *  - `numberedTokenizer`: body word `t<k>` is token id k, so a chunk's text
 *    names the exact token ids in it and a golden row can spell a window out.
 *  - `wordPieceTokenizer`: splits long words into `##` continuation pieces and
 *    decodes them the way the default model's WordPiece decoder does (a
 *    window that starts on `##x` decodes to the literal text `##x`). That is
 *    the measured case where a decoded window re-encodes to more tokens.
 * One row runs the real default-model tokenizer when its files are cached
 * locally (IDX_TEST_MODEL_CACHE); it is skipped otherwise.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { DERIVATION_VERSION, embeddingKeyFor } from '../../services/embeddingService';

// The contract under test, declared here and loaded through a variable path so
// these rows were red one by one (not a compile error) before the module existed.
interface ChunkGeometry { tokens: number; overlap: number; maxChunks: number }
interface ChunkTokenizer { encode(text: string): number[]; decode(ids: number[]): string }
interface BodyChunk { ix: number; tokenStart: number; tokenEnd: number; text: string; key: string }
interface BodyChunks { chunks: BodyChunk[]; bodyTokens: number; coveredTokens: number; capped: boolean }
interface ChunkerModule {
  CHUNK_DERIVATION_VERSION: number;
  chunkBody(body: string, tok: ChunkTokenizer, g?: ChunkGeometry): BodyChunks;
  chunkEntryBody(inst: { body: string }, tok: ChunkTokenizer, g?: ChunkGeometry): BodyChunks;
  chunkGeometryKey(g: ChunkGeometry): string;
  chunkKeyFor(text: string, g: ChunkGeometry): string;
  transformersChunkTokenizer(tok: unknown): ChunkTokenizer;
}
interface FeatureConfigModule { DEFAULT_CHUNK_GEOMETRY: ChunkGeometry }
const CHUNKER = '../../services/embeddingChunker.js';
const FEATURE_CONFIG = '../../config/featureConfig.js';
const load = async () => (await import(/* @vite-ignore */ CHUNKER)) as ChunkerModule;

const G: ChunkGeometry = { tokens: 254, overlap: 32, maxChunks: 32 };

/** `t0 t1 ... t<n-1>`, one token per word. */
const numberedBody = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `t${from + i}`).join(' ');

/** Counts calls so rows can tell token slicing from anything else. */
function numberedTokenizer(): ChunkTokenizer & { encodes: number } {
  const t = {
    encodes: 0,
    encode(text: string): number[] {
      t.encodes++;
      return text.split(/\s+/).filter(Boolean).map(w => {
        if (!/^t[0-9]+$/.test(w)) throw new Error(`numberedTokenizer: unexpected word ${JSON.stringify(w)}`);
        return Number(w.slice(1));
      });
    },
    decode: (ids: number[]) => ids.map(i => `t${i}`).join(' '),
  };
  return t;
}

/**
 * WordPiece-shaped: a word of more than 4 letters becomes its first 4 letters
 * plus `##`-prefixed 3-letter pieces; `#` is punctuation, one token each. The
 * decoder keeps the FIRST token verbatim and glues later `##` pieces onto the
 * previous token, as the HF WordPiece decoder does.
 */
function wordPieceTokenizer(): ChunkTokenizer {
  const vocab: string[] = [];
  const ids = new Map<string, number>();
  const id = (piece: string) => {
    let v = ids.get(piece);
    if (v === undefined) { v = vocab.length; vocab.push(piece); ids.set(piece, v); }
    return v;
  };
  return {
    encode(text: string): number[] {
      const out: number[] = [];
      for (const raw of text.split(/\s+/).filter(Boolean)) {
        let w = raw;
        while (w.startsWith('#')) { out.push(id('#')); w = w.slice(1); }
        if (!w) continue;
        out.push(id(w.slice(0, 4)));
        for (let i = 4; i < w.length; i += 3) out.push(id(`##${w.slice(i, i + 3)}`));
      }
      return out;
    },
    decode(list: number[]): string {
      let s = '';
      list.forEach((v, i) => {
        const piece = vocab[v];
        if (i === 0) s = piece;
        else if (piece.startsWith('##')) s += piece.slice(2);
        else s += ` ${piece}`;
      });
      return s;
    },
  };
}

const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

describe('#676 S2 chunk geometry: golden windows', () => {
  it('cuts 1,000 tokens into 254-token windows every 222 tokens (overlap 32)', async () => {
    const m = await load();
    const tok = numberedTokenizer();
    const r = m.chunkBody(numberedBody(1000), tok, G);
    expect(r.chunks.map(c => [c.ix, c.tokenStart, c.tokenEnd])).toEqual([
      [0, 0, 254],
      [1, 222, 476],
      [2, 444, 698],
      [3, 666, 920],
      [4, 888, 1000],
    ]);
    expect(r).toMatchObject({ bodyTokens: 1000, coveredTokens: 1000, capped: false });
  });

  it('each chunk is exactly the decoded token window, so it is cut on tokens, not characters', async () => {
    const m = await load();
    const tok = numberedTokenizer();
    const r = m.chunkBody(numberedBody(1000), tok, G);
    expect(r.chunks[1].text).toBe(numberedBody(254, 222));
    expect(r.chunks[4].text).toBe(numberedBody(112, 888));
    for (const c of r.chunks) expect(c.text.split(' ')).toHaveLength(c.tokenEnd - c.tokenStart);
  });

  it('consecutive chunks share exactly `overlap` tokens', async () => {
    const m = await load();
    const r = m.chunkBody(numberedBody(1000), numberedTokenizer(), G);
    for (let i = 1; i < r.chunks.length; i++) {
      expect(r.chunks[i - 1].tokenEnd - r.chunks[i].tokenStart).toBe(32);
      const prevTail = r.chunks[i - 1].text.split(' ').slice(-32);
      const head = r.chunks[i].text.split(' ').slice(0, 32);
      expect(head).toEqual(prevTail);
    }
  });

  it('stops at maxChunks: 32 windows ending at token 7,136 (32 x 222 + 32), capped', async () => {
    const m = await load();
    const r = m.chunkBody(numberedBody(10_000), numberedTokenizer(), G);
    expect(r.chunks).toHaveLength(32);
    expect(r.chunks[31]).toMatchObject({ ix: 31, tokenStart: 31 * 222, tokenEnd: 7136 });
    expect(r).toMatchObject({ bodyTokens: 10_000, coveredTokens: 7136, capped: true });
  });

  it('a body that needs exactly maxChunks windows is not capped', async () => {
    const m = await load();
    // 32 windows reach 31 x 222 + 254 = 7,136 tokens.
    const r = m.chunkBody(numberedBody(7136), numberedTokenizer(), G);
    expect(r.chunks).toHaveLength(32);
    expect(r).toMatchObject({ coveredTokens: 7136, capped: false });
    const over = m.chunkBody(numberedBody(7137), numberedTokenizer(), G);
    expect(over.chunks).toHaveLength(32);
    expect(over).toMatchObject({ coveredTokens: 7136, capped: true });
  });

  it('honours a non-default geometry (128/16/4)', async () => {
    const m = await load();
    const g = { tokens: 128, overlap: 16, maxChunks: 4 };
    const r = m.chunkBody(numberedBody(1000), numberedTokenizer(), g);
    expect(r.chunks.map(c => [c.tokenStart, c.tokenEnd])).toEqual([[0, 128], [112, 240], [224, 352], [336, 464]]);
    expect(r.capped).toBe(true);
  });
});

describe('#676 S2 edge bodies', () => {
  it('empty and whitespace-only bodies give no chunks', async () => {
    const m = await load();
    for (const body of ['', '   \n\t  ']) {
      expect(m.chunkBody(body, numberedTokenizer(), G)).toEqual({ chunks: [], bodyTokens: 0, coveredTokens: 0, capped: false });
    }
  });

  it('a short body is one chunk holding the whole body', async () => {
    const m = await load();
    const r = m.chunkBody('t5 t6 t7', numberedTokenizer(), G);
    expect(r.chunks).toEqual([{ ix: 0, tokenStart: 0, tokenEnd: 3, text: 't5 t6 t7', key: m.chunkKeyFor('t5 t6 t7', G) }]);
  });

  it('bodies of exactly tokens and tokens + 1 tokens: one window, then two', async () => {
    const m = await load();
    expect(m.chunkBody(numberedBody(254), numberedTokenizer(), G).chunks.map(c => [c.tokenStart, c.tokenEnd])).toEqual([[0, 254]]);
    expect(m.chunkBody(numberedBody(255), numberedTokenizer(), G).chunks.map(c => [c.tokenStart, c.tokenEnd])).toEqual([[0, 254], [222, 255]]);
  });

  it('a very long body (100k tokens) stays bounded by the cap', async () => {
    const m = await load();
    const r = m.chunkBody(numberedBody(100_000), numberedTokenizer(), G);
    expect(r.chunks).toHaveLength(32);
    expect(r.bodyTokens).toBe(100_000);
    expect(r.capped).toBe(true);
  });

  it('chunkEntryBody treats a missing body as empty', async () => {
    const m = await load();
    expect(m.chunkEntryBody({} as { body: string }, numberedTokenizer(), G).chunks).toEqual([]);
  });

  it.each([
    [{ tokens: 254, overlap: 254, maxChunks: 32 }, /overlap \(254\) must be less than chunk tokens \(254\)/],
    [{ tokens: 254, overlap: 300, maxChunks: 32 }, /overlap \(300\) must be less than/],
    [{ tokens: 15, overlap: 0, maxChunks: 32 }, /tokens must be an integer >= 16/],
    [{ tokens: 254, overlap: -1, maxChunks: 32 }, /overlap must be an integer >= 0/],
    [{ tokens: 254, overlap: 32, maxChunks: 0 }, /max chunks must be an integer >= 1/],
    [{ tokens: 254, overlap: 32, maxChunks: 101 }, /max chunks must be at most 100/], // #860: the store's per-write row cap
    [{ tokens: 254.5, overlap: 32, maxChunks: 32 }, /tokens must be an integer/],
  ])('rejects geometry %o instead of looping or cutting garbage', async (g, msg) => {
    const m = await load();
    expect(() => m.chunkBody('t1 t2', numberedTokenizer(), g)).toThrow(msg);
  });
});

describe('#676 S2 re-encoded chunk text fits the window', () => {
  // A word of 4 + 3k letters is 1 + k tokens. 'internationalizations' (21) is
  // 1 + 6 = 7 tokens; 40 of them are 280 tokens. A window starting inside a word
  // begins on a `##` piece, which decodes to '##xyz' and re-encodes as 3 tokens.
  const body = Array.from({ length: 40 }, () => 'internationalizations').join(' ');

  it('fixture check: a window starting on a ## piece re-encodes to more tokens than it was cut from', () => {
    // The fixture reproduces the measured shape (needs no chunker), so the next row's guard has something to guard.
    const tok = wordPieceTokenizer();
    const ids = tok.encode(body);
    const window = ids.slice(1, 7);
    expect(tok.decode(window).startsWith('##')).toBe(true);
    expect(tok.encode(tok.decode(window)).length).toBeGreaterThan(window.length);
  });

  it('every chunk re-encodes to at most `tokens` tokens', async () => {
    const m = await load();
    const tok = wordPieceTokenizer();
    const g = { tokens: 20, overlap: 4, maxChunks: 64 };
    const r = m.chunkBody(body, tok, g);
    expect(r.chunks.length).toBeGreaterThan(5);
    for (const c of r.chunks) expect(tok.encode(c.text).length).toBeLessThanOrEqual(20);
    // ...and some windows really did need trimming, so the row exercises the guard.
    expect(r.chunks.some(c => c.tokenEnd - c.tokenStart < 20 && c.tokenEnd < r.bodyTokens)).toBe(true);
  });

  it('trimming never leaves a gap: every body token is covered up to the last window', async () => {
    const m = await load();
    const tok = wordPieceTokenizer();
    const r = m.chunkBody(body, tok, { tokens: 20, overlap: 4, maxChunks: 64 });
    expect(r.capped).toBe(false);
    expect(r.coveredTokens).toBe(r.bodyTokens);
    for (let i = 1; i < r.chunks.length; i++) expect(r.chunks[i].tokenStart).toBeLessThanOrEqual(r.chunks[i - 1].tokenEnd);
  });
});

describe('#676 S2 determinism', () => {
  it('the same body gives identical chunks, run to run and across tokenizer instances', async () => {
    const m = await load();
    const body = numberedBody(3000);
    const a = m.chunkBody(body, numberedTokenizer(), G);
    const b = m.chunkBody(body, numberedTokenizer(), G);
    expect(b).toEqual(a);
    const w = Array.from({ length: 60 }, (_, i) => `word${i}internationalization`).join(' ');
    expect(m.chunkBody(w, wordPieceTokenizer(), { tokens: 32, overlap: 8, maxChunks: 64 }))
      .toEqual(m.chunkBody(w, wordPieceTokenizer(), { tokens: 32, overlap: 8, maxChunks: 64 }));
  });

  it('defaults to the 254/32/32 geometry', async () => {
    const m = await load();
    const fc = (await import(/* @vite-ignore */ FEATURE_CONFIG)) as FeatureConfigModule;
    expect(fc.DEFAULT_CHUNK_GEOMETRY).toEqual(G);
    expect(m.chunkBody(numberedBody(1000), numberedTokenizer())).toEqual(m.chunkBody(numberedBody(1000), numberedTokenizer(), G));
  });
});

describe('#676 S2 chunk key', () => {
  it('golden: sha256 of "chunk:<CHUNK_DERIVATION_VERSION>:<geometry>:<text>" (design §7.2)', async () => {
    const m = await load();
    expect(m.CHUNK_DERIVATION_VERSION).toBe(1);
    expect(m.chunkGeometryKey(G)).toBe('254/32/32');
    expect(m.chunkKeyFor('t1 t2 t3', G)).toBe(sha('chunk:1:254/32/32:t1 t2 t3'));
    // A literal, so a formula change in BOTH places still goes red (12-char prefix: the PII scan blocks long hex).
    expect(m.chunkKeyFor('t1 t2 t3', G).slice(0, 12)).toBe('cec9452e33b3');
  });

  it('changes when the chunk text changes', async () => {
    const m = await load();
    expect(m.chunkKeyFor('t1 t2 t3', G)).not.toBe(m.chunkKeyFor('t1 t2 t4', G));
  });

  it.each([
    ['tokens', { tokens: 255, overlap: 32, maxChunks: 32 }],
    ['overlap', { tokens: 254, overlap: 33, maxChunks: 32 }],
    ['maxChunks', { tokens: 254, overlap: 32, maxChunks: 33 }],
  ])('changes when the geometry %s changes, so a geometry change cannot reuse a chunk', async (_name, g) => {
    const m = await load();
    expect(m.chunkKeyFor('t1 t2 t3', g)).not.toBe(m.chunkKeyFor('t1 t2 t3', G));
  });

  it('is independent of the summary DERIVATION_VERSION (amendment D) and never equals a summary key', async () => {
    const m = await load();
    // The key formula has no DERIVATION_VERSION term; pin that against the summary key of the same text.
    expect(DERIVATION_VERSION).toBeTypeOf('number');
    expect(m.chunkKeyFor('t1 t2 t3', G)).toBe(sha(`chunk:${m.CHUNK_DERIVATION_VERSION}:254/32/32:t1 t2 t3`));
    expect(m.chunkKeyFor('t1 t2 t3', G)).not.toBe(embeddingKeyFor('t1 t2 t3'));
  });
});

describe('#676 S2 entry chunk keys follow the body only', () => {
  const entry = (over: Partial<{ title: string; semanticSummary: string; body: string }> = {}) => ({
    id: 'e1', title: 'Title A', semanticSummary: 'Summary A', body: numberedBody(1000), ...over,
  });
  const keys = (m: ChunkerModule, e: { body: string }) => m.chunkEntryBody(e, numberedTokenizer(), G).chunks.map(c => c.key);

  it('a title or semanticSummary change leaves every chunk key unchanged', async () => {
    const m = await load();
    const base = keys(m, entry());
    expect(keys(m, entry({ title: 'Title B' }))).toEqual(base);
    expect(keys(m, entry({ semanticSummary: 'a completely different summary' }))).toEqual(base);
  });

  it('a body edit re-keys exactly the windows that contain it', async () => {
    const m = await load();
    const base = keys(m, entry());
    const edit = (pos: number) => {
      const words = numberedBody(1000).split(' ');
      words[pos] = 't99999';
      return keys(m, entry({ body: words.join(' ') }));
    };
    const changed = (k: string[]) => k.map((v, i) => (v === base[i] ? null : i)).filter(i => i !== null);
    expect(changed(edit(990))).toEqual([4]);      // only in [888, 1000)
    expect(changed(edit(230))).toEqual([0, 1]);   // in the 0/1 overlap [222, 254)
    expect(changed(edit(100))).toEqual([0]);
  });
});

// The real default-model tokenizer, when it is cached locally. Point
// IDX_TEST_MODEL_CACHE at a models dir holding Xenova/all-MiniLM-L6-v2.
const MODEL_CACHE = process.env.IDX_TEST_MODEL_CACHE;
const hasCachedModel = !!MODEL_CACHE && fs.existsSync(path.join(MODEL_CACHE, 'Xenova', 'all-MiniLM-L6-v2', 'tokenizer.json'));

describe('#676 S2 with the real default-model tokenizer', () => {
  it.skipIf(!hasCachedModel)('254-token chunks of a long body re-encode to <= 254 tokens and cover it', async () => { // SKIP_OK: needs the cached model
    const m = await load();
    const TRANSFORMERS = '@huggingface/transformers';
    const t = await import(/* @vite-ignore */ TRANSFORMERS);
    t.env.allowRemoteModels = false;
    const raw = await t.AutoTokenizer.from_pretrained('Xenova/all-MiniLM-L6-v2', { cache_dir: MODEL_CACHE });
    const tok = m.transformersChunkTokenizer(raw);
    // ASCII only: accented words tokenized differently under vitest than under
    // plain node (2,900 vs 2,700 tokens for the same text), which moved every
    // window start off a ## piece. This body puts window starts on ## pieces.
    const body = Array.from({ length: 300 }, (_, i) => `uninterruptedly x${i} tokenization`).join(' ');
    const r = m.chunkBody(body, tok, G);
    expect(r.bodyTokens).toBeGreaterThan(254 * 3);
    for (const c of r.chunks) expect(tok.encode(c.text).length).toBeLessThanOrEqual(254);
    // The guard really ran: some window short of the body end was trimmed below 254.
    expect(r.chunks.filter(c => c.tokenEnd < r.bodyTokens && c.tokenEnd - c.tokenStart < 254).length).toBeGreaterThan(0);
    expect(r.coveredTokens).toBe(r.bodyTokens);
  });
});
