/**
 * Typed HTTP client for the VisionFlow FastAPI backend.
 *
 * Works identically in Vite browser runtimes and Node.js unit tests (with an
 * injectable fetch implementation). Never places Bearer tokens in query params
 * or console logs.
 */

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface ApiErrorEnvelope {
  error?: {
    code?: string;
    message?: string;
    request_id?: string | null;
    details?: unknown;
  };
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly requestId: string | null;

  constructor(params: {
    message: string;
    status: number;
    code: string;
    retryable: boolean;
    requestId?: string | null;
  }) {
    super(params.message);
    this.name = 'ApiClientError';
    this.status = params.status;
    this.code = params.code;
    this.retryable = params.retryable;
    this.requestId = params.requestId ?? null;
  }
}

export interface HealthReadyResponse {
  status: 'ready' | 'not_ready';
  database: 'connected' | 'unavailable';
  service?: string;
  version?: string;
  timestamp?: string;
}

export function resolveDefaultApiBaseUrl(): string {
  try {
    const configured = import.meta.env?.VITE_API_BASE_URL?.trim();
    if (configured) {
      return configured.replace(/\/+$/, '');
    }
  } catch {
    // Non-Vite test environment
  }
  return '';
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  token?: string;
  idempotencyKey?: string;
  timeoutMs?: number;
  keepalive?: boolean;
}

export class VisionFlowApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly defaultTimeoutMs: number;

  constructor(options?: {
    baseUrl?: string;
    fetchImpl?: FetchLike;
    defaultTimeoutMs?: number;
  }) {
    this.baseUrl = (options?.baseUrl ?? resolveDefaultApiBaseUrl()).replace(
      /\/+$/,
      '',
    );
    this.fetchImpl =
      options?.fetchImpl ??
      ((input: string, init?: RequestInit) => globalThis.fetch(input, init));
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 8000;
  }

  get isConfigured(): boolean {
    return this.baseUrl.length > 0;
  }

  get apiBaseUrl(): string {
    return this.baseUrl;
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    if (!this.baseUrl) {
      throw new ApiClientError({
        message: 'Backend API base URL is not configured.',
        status: 0,
        code: 'BACKEND_UNCONFIGURED',
        retryable: false,
      });
    }

    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    if (options.idempotencyKey) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }

    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const timer =
      typeof globalThis.setTimeout === 'function'
        ? globalThis.setTimeout(() => controller.abort(), timeoutMs)
        : null;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: options.method ?? 'GET',
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
        keepalive: options.keepalive,
      });
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      throw new ApiClientError({
        message: isAbort
          ? 'Backend request timed out.'
          : 'Unable to reach VisionFlow backend.',
        status: 0,
        code: isAbort ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
        retryable: true,
      });
    } finally {
      if (timer !== null) {
        globalThis.clearTimeout(timer);
      }
    }

    if (response.status === 204) {
      return undefined as T;
    }

    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const envelope = parsed as ApiErrorEnvelope | null;
      const code = envelope?.error?.code ?? `HTTP_${response.status}`;
      const message =
        envelope?.error?.message ??
        `Backend responded with HTTP ${response.status}.`;
      const retryable =
        response.status === 429 || response.status >= 500;
      throw new ApiClientError({
        message,
        status: response.status,
        code,
        retryable,
        requestId: envelope?.error?.request_id ?? null,
      });
    }

    return parsed as T;
  }

  async checkHealthReady(): Promise<HealthReadyResponse> {
    return this.request<HealthReadyResponse>('/health/ready', {
      method: 'GET',
      timeoutMs: 4000,
    });
  }
}
