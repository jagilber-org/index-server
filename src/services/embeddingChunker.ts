/**
 * Body chunker for semantic search (#676, design_676_body_vectors.md §2, §7.2).
 *
 * Pure and deterministic: no model, no I/O, no config read. The tokenizer is
 * injected, so this module never imports @huggingface/transformers (which #688
 * may make optional); whoever builds chunks loads the tokenizer lazily and
 * adapts it with {@link transformersChunkTokenizer}.
 *
 * Nothing cuts chunks in production yet: the background builder slice of #676
 * does, behind INDEX_SERVER_SEMANTIC_BODY_CHUNKS (default off). Search uses
 * only {@link chunkStampFor}, to tell whether stored chunks are current.
 *
 * How a body is cut (§2.3): encode it to content token ids, take windows of
 * `tokens` ids that start every `tokens - overlap` ids, stop after `maxChunks`
 * windows, and decode each window. Windows are cut on token ids because a
 * transformers.js `pipeline(..., { max_length })` is silently ignored (#647),
 * so this is the only way to make a window exact.
 */
import crypto from 'crypto';
import type { InstructionEntry } from '../models/instruction';
import type { EmbeddingChunkStamp } from './storage/types';
import { type ChunkGeometry, DEFAULT_CHUNK_GEOMETRY, chunkGeometryProblem } from '../config/featureConfig';

/**
 * Bumped whenever the chunk text or its key changes shape. Chunks are versioned
 * on their own, never by the summary DERIVATION_VERSION (embeddingService.ts),
 * so a change to either kind of text re-embeds only that kind (#676 slice plan,
 * amendment D). The store records it as `embedding_chunk_derivation`.
 */
export const CHUNK_DERIVATION_VERSION = 1;

/** The two tokenizer operations the chunker needs. */
export interface ChunkTokenizer {
  /** Content token ids for `text`, without special tokens ([CLS]/[SEP]). */
  encode(text: string): number[];
  /** The text for `ids`, without special tokens. */
  decode(ids: number[]): string;
}

/** The subset of a transformers.js PreTrainedTokenizer the adapter calls. */
export interface TransformersTokenizerLike {
  encode(text: string, options?: { add_special_tokens?: boolean }): number[];
  decode(ids: number[], options?: { skip_special_tokens?: boolean }): string;
}

/** Adapt an already-loaded transformers.js tokenizer to {@link ChunkTokenizer}. */
export function transformersChunkTokenizer(tok: TransformersTokenizerLike): ChunkTokenizer {
  return {
    encode: text => tok.encode(text, { add_special_tokens: false }),
    decode: ids => tok.decode(ids, { skip_special_tokens: true }),
  };
}

export interface BodyChunk {
  /** 0-based position of the chunk within its entry. */
  ix: number;
  /** First body token id in the window (inclusive). */
  tokenStart: number;
  /** One past the last body token id in the window. */
  tokenEnd: number;
  /** The text handed to the embedder. */
  text: string;
  /** {@link chunkKeyFor} of `text`. */
  key: string;
}

export interface BodyChunks {
  chunks: BodyChunk[];
  /** Content tokens in the whole body. */
  bodyTokens: number;
  /** Body tokens inside at least one chunk (the #647 D5 coverage numerator). */
  coveredTokens: number;
  /** True when the body needed more than `maxChunks` windows. */
  capped: boolean;
}

/** The geometry as it appears in chunk keys and the store stamp, e.g. `254/32/32`. */
export function chunkGeometryKey(g: ChunkGeometry): string {
  return `${g.tokens}/${g.overlap}/${g.maxChunks}`;
}

/**
 * The store stamp chunks cut with `geometry` and embedded with `model` carry
 * (§7.2). Search scores a chunk set only when its stored stamp equals this one,
 * and the builder stamps with it, so both sides compare one definition.
 */
export function chunkStampFor(model: string, geometry: ChunkGeometry): EmbeddingChunkStamp {
  return { geometry: chunkGeometryKey(geometry), derivation: String(CHUNK_DERIVATION_VERSION), model };
}

/**
 * Cache key for one chunk's vector (§7.2), the #716 scheme applied to chunks:
 * keyed on the exact embedded text, never on the body `sourceHash`, so a body
 * edit re-embeds only the chunks whose text changed and a title or summary
 * patch re-embeds none. The geometry is part of the key, so changing any of
 * the three settings rebuilds every chunk (§10). The model is not: a model or
 * revision change is the store stamp's job, as it is for summaries.
 */
export function chunkKeyFor(text: string, geometry: ChunkGeometry): string {
  return crypto
    .createHash('sha256')
    .update(`chunk:${CHUNK_DERIVATION_VERSION}:${chunkGeometryKey(geometry)}:${text}`, 'utf8')
    .digest('hex');
}

function assertGeometry(g: ChunkGeometry): void {
  const problem = chunkGeometryProblem(g);
  if (problem) throw new RangeError(`[embeddingChunker] ${problem}`);
}

/**
 * Cut `body` into token windows (see the module comment).
 *
 * A decoded window can re-encode to MORE tokens than it was cut from. Measured
 * with the default model's tokenizer: a window that starts on a WordPiece
 * continuation (`##ization`) decodes to the literal text `##ization`, which
 * re-encodes as `#`, `#`, `ization`, so a 6-token window came back as 9. The
 * embedder sees the re-encoded text, so every chunk is trimmed from its end
 * until its text re-encodes to at most `tokens` ids. The next window still
 * starts on the fixed grid, and the loop runs until a window reaches the end of
 * the body or the cap. A trim eats into the overlap first: measured over the
 * repo docs (987 windows at 254/32/32), 9% of windows were trimmed, by at most
 * 3 tokens, so no gap. A trim longer than the overlap (always, at overlap 0)
 * leaves the trimmed tokens out of every chunk; `coveredTokens` counts that.
 */
export function chunkBody(body: string, tok: ChunkTokenizer, geometry: ChunkGeometry = DEFAULT_CHUNK_GEOMETRY): BodyChunks {
  assertGeometry(geometry);
  const { tokens: size, overlap, maxChunks } = geometry;
  const ids = body ? tok.encode(body) : [];
  const n = ids.length;
  const step = size - overlap;
  const chunks: BodyChunk[] = [];
  let coveredTokens = 0;
  let coveredTo = 0;
  let capped = false;
  for (let start = 0; start < n; start += step) {
    if (chunks.length === maxChunks) { capped = true; break; }
    let end = Math.min(n, start + size);
    let text = tok.decode(ids.slice(start, end));
    let over = tok.encode(text).length - size;
    while (over > 0 && end - start > 1) {
      end = Math.max(start + 1, end - over);
      text = tok.decode(ids.slice(start, end));
      over = tok.encode(text).length - size;
    }
    if (over > 0) {
      throw new RangeError(`[embeddingChunker] token ${start} alone re-encodes to ${size + over} tokens, over the ${size}-token chunk size`);
    }
    chunks.push({ ix: chunks.length, tokenStart: start, tokenEnd: end, text, key: chunkKeyFor(text, geometry) });
    coveredTokens += Math.max(0, end - Math.max(start, coveredTo));
    coveredTo = Math.max(coveredTo, end);
    if (end >= n) break;
  }
  return { chunks, bodyTokens: n, coveredTokens, capped };
}

/**
 * The chunks of one entry. Only the body is chunked: title and semanticSummary
 * already reach the summary vector (embeddingTextFor), and taking just `body`
 * here makes it a type error for chunk keys to depend on anything else.
 */
export function chunkEntryBody(
  inst: Pick<InstructionEntry, 'body'>,
  tok: ChunkTokenizer,
  geometry: ChunkGeometry = DEFAULT_CHUNK_GEOMETRY,
): BodyChunks {
  return chunkBody(inst.body ?? '', tok, geometry);
}
