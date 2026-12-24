/**
 * JsonEmbeddingStore — IEmbeddingStore backed by a flat JSON file.
 *
 * Wraps the existing embeddings.json disk cache format.
 * Search is brute-force cosine similarity (no indexing).
 */

import fs from 'fs';
import { atomicWriteString } from '../atomicFs.js';
import type { IEmbeddingStore, EmbeddingCacheData, EmbeddingSearchResult } from './types.js';

/**
 * Cosine similarity between two numeric arrays.
 */
function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dot / denom;
}

export class JsonEmbeddingStore implements IEmbeddingStore {
  private filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  load(): EmbeddingCacheData | null {
    try {
      if (!fs.existsSync(this.filePath)) return null;
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const data = JSON.parse(raw);
      // Backwards-compat: older caches used 'catalogHash'
      if (data && typeof data.catalogHash === 'string' && typeof data.indexHash !== 'string') {
        data.indexHash = data.catalogHash;
        delete data.catalogHash;
      }
      if (!data || typeof data.indexHash !== 'string' || typeof data.embeddings !== 'object') return null;
      return data as EmbeddingCacheData;
    } catch {
      return null;
    }
  }

  /**
   * Publish by temp file + rename (#853), as `.index-version` is (#839).
   * Written in place, a reader in another process could parse half a payload:
   * load() returned null, and a MUTATION=1 reader then took the store as stale
   * and rewrote it.
   */
  save(data: EmbeddingCacheData): void {
    atomicWriteString(this.filePath, JSON.stringify(data));
  }

  /**
   * Change token for the file (#743): mtime, size and inode, read as bigints.
   * save() publishes a new file by rename (#853). Its temp file exists next to
   * the file it replaces, so on a filesystem with stable file ids (ext4, APFS,
   * NTFS) one save always moves the inode, even when the size and mtime do
   * not. It is still a hint, not a guarantee: a reader that misses two or more
   * saves can find a freed id handed out again, and a filesystem without
   * stable ids (FAT; some network shares report 0) leaves only mtime and size,
   * which a same-size rewrite within one mtime tick does not move. A missed
   * change costs re-embeds, never a stale vector, because the #716 text key
   * gates reuse. 'absent' when there is no file.
   */
  generation(): string {
    try {
      const st = fs.statSync(this.filePath, { bigint: true });
      return `${st.mtimeNs}:${st.size}:${st.ino}`;
    } catch {
      return 'absent';
    }
  }

  search(queryVector: Float32Array, limit: number): EmbeddingSearchResult[] {
    if (limit <= 0) return [];
    const cached = this.load();
    if (!cached) return [];

    const query = Array.from(queryVector);
    const results: EmbeddingSearchResult[] = [];

    for (const [id, vec] of Object.entries(cached.embeddings)) {
      const similarity = cosineSimilarity(query, vec);
      // Distance = 1 - similarity (lower is closer)
      results.push({ id, distance: 1 - similarity });
    }

    results.sort((a, b) => a.distance - b.distance);
    return results.slice(0, limit);
  }

  close(): void {
    // No resources to release for file-based store
  }
}
