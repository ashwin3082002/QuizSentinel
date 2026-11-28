export interface CachePort {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  getJson<T>(key: string): Promise<T | null>;
  setJson<T>(key: string, value: T, ttlSeconds: number): Promise<void>;
}

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

export interface RateLimitPort {
  consume(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult>;
}

export type IdempotencyState =
  | { readonly status: 'new' }
  | { readonly status: 'in_progress' }
  | { readonly status: 'mismatch' }
  | {
      readonly status: 'completed';
      readonly responseStatus: number;
      readonly responseBody: string;
    };

export interface IdempotencyPort {
  checkOrAcquire(
    scopedKey: string,
    payloadHash: string,
    ttlSeconds: number,
  ): Promise<IdempotencyState>;
  markCompleted(
    scopedKey: string,
    responseStatus: number,
    responseBody: string,
    ttlSeconds: number,
  ): Promise<void>;
  release(scopedKey: string): Promise<void>;
}
