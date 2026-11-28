import { ProblemDetailSchema, type ProblemDetail, type FieldError } from '@quizsentinel/contracts';

let inMemoryAccessToken: string | null = null;

export function setAccessToken(token: string | null): void {
  inMemoryAccessToken = token;
}

export function getAccessToken(): string | null {
  return inMemoryAccessToken;
}

export function clearAccessToken(): void {
  inMemoryAccessToken = null;
}

export class ProblemDetailError extends Error {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail: string;
  readonly traceId?: string;
  readonly errors?: readonly FieldError[];

  constructor(problem: ProblemDetail) {
    super(problem.detail);
    this.name = 'ProblemDetailError';
    this.status = problem.status;
    this.code = problem.code;
    this.title = problem.title;
    this.detail = problem.detail;
    this.traceId = problem.trace_id;
    this.errors = problem.errors;
  }
}

export interface RuntimeConfig {
  readonly appName: string;
  readonly apiBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly realtimeMode: string;
  readonly features: {
    readonly publicSignup: boolean;
    readonly examFocusZoomLevels: readonly number[];
  };
}

export interface ApiRequestOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly body?: unknown;
  readonly idempotencyKey?: string;
  readonly etag?: string | null;
  readonly signal?: AbortSignal;
}

export interface ApiResponse<T> {
  readonly status: number;
  readonly notModified: boolean;
  readonly etag: string | null;
  readonly data: T;
}

export interface ApiClient {
  request<T>(path: string, options?: ApiRequestOptions): Promise<ApiResponse<T>>;
  get<T>(path: string, options?: Omit<ApiRequestOptions, 'method' | 'body'>): Promise<ApiResponse<T>>;
  post<T>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, 'method' | 'body'>): Promise<ApiResponse<T>>;
  put<T>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, 'method' | 'body'>): Promise<ApiResponse<T>>;
  patch<T>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, 'method' | 'body'>): Promise<ApiResponse<T>>;
  delete<T>(path: string, options?: Omit<ApiRequestOptions, 'method' | 'body'>): Promise<ApiResponse<T>>;
}

export interface CreateApiClientOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export function createApiClient(config: CreateApiClientOptions = {}): ApiClient {
  const baseUrl = config.baseUrl ?? '/api/v1';
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;

  async function request<T>(path: string, options: ApiRequestOptions = {}): Promise<ApiResponse<T>> {
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };

    if (inMemoryAccessToken !== null) {
      headers['Authorization'] = `Bearer ${inMemoryAccessToken}`;
    }

    if (options.etag) {
      headers['If-None-Match'] = options.etag;
    }

    if (method !== 'GET') {
      headers['Idempotency-Key'] = options.idempotencyKey ?? globalThis.crypto.randomUUID();
    }

    let serializedBody: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      serializedBody = JSON.stringify(options.body);
    }

    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers,
      body: serializedBody,
      credentials: 'include',
      signal: options.signal,
    });

    const etag = response.headers.get('ETag');

    if (response.status === 304) {
      return {
        status: 304,
        notModified: true,
        etag,
        data: null as T,
      };
    }

    if (!response.ok) {
      let rawPayload: unknown = null;
      try {
        rawPayload = await response.json();
      } catch {
        rawPayload = null;
      }
      const parsed = ProblemDetailSchema.safeParse(rawPayload);
      if (parsed.success) {
        throw new ProblemDetailError(parsed.data);
      }
      throw new ProblemDetailError({
        type: 'https://quizsentinel.dev/problems/http-error',
        title: response.statusText || 'Request Failed',
        status: response.status,
        detail: `HTTP ${response.status} error on ${method} ${path}`,
        code: 'HTTP_ERROR',
      });
    }

    if (response.status === 204) {
      return {
        status: 204,
        notModified: false,
        etag,
        data: undefined as T,
      };
    }

    const data = (await response.json()) as T;
    return {
      status: response.status,
      notModified: false,
      etag,
      data,
    };
  }

  return {
    request,
    get: (path, options) => request(path, { ...options, method: 'GET' }),
    post: (path, body, options) => request(path, { ...options, method: 'POST', body }),
    put: (path, body, options) => request(path, { ...options, method: 'PUT', body }),
    patch: (path, body, options) => request(path, { ...options, method: 'PATCH', body }),
    delete: (path, options) => request(path, { ...options, method: 'DELETE' }),
  };
}

export const apiClient = createApiClient();

export async function loadRuntimeConfig(fetchImpl: typeof fetch = globalThis.fetch): Promise<RuntimeConfig> {
  const response = await fetchImpl('/config.json', { cache: 'no-store' });
  if (!response.ok) {
    throw new Error(`Failed to load /config.json (${response.status})`);
  }
  return (await response.json()) as RuntimeConfig;
}
