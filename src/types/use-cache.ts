export type Timestamp = number;

export interface UseCacheEntry {
  value: ReadableStream<Uint8Array>,
  tags: string[],
  stale: number,
  timestamp: Timestamp,
  expire: number,
  revalidate: number,
}

export interface SerializedUseCacheEntry {
  value: string,
  tags: string[],
  stale: number,
  timestamp: Timestamp,
  expire: number,
  revalidate: number,
}

export interface TagManifestEntry {
  stale?: Timestamp,
  expired?: Timestamp,
}

export interface UseCacheHandler {
  get(cacheKey: string, softTags: string[]): Promise<undefined | UseCacheEntry>,
  set(cacheKey: string, pendingEntry: Promise<UseCacheEntry>): Promise<void>,
  refreshTags(): Promise<void>,
  getExpiration(tags: string[]): Promise<Timestamp>,
  updateTags(tags: string[], durations?: { expire?: number }): Promise<void>,
}
