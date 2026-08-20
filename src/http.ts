import { randomUUID } from 'node:crypto'
import { errorFromResponse, VoiceConnectionError, VoiceError, VoiceRateLimitError } from './errors.js'
import type { OperationId } from './types.js'

export interface TransportOptions {
  appUuid: string
  apiKey: string
  /** Defaults to the production gateway. */
  baseUrl?: string
  /** Per-request timeout. Defaults to 30 seconds. */
  timeoutMs?: number
  /**
   * How many times to retry a retryable failure. Defaults to 2.
   * A 429 waits for the platform's `retry_after`; other retryable failures
   * back off exponentially.
   */
  maxRetries?: number
  /** Cap on how long a single `retry_after` will be honoured. Defaults to 30s. */
  maxRetryDelayMs?: number
  /** Swap in for tests or a proxy. Defaults to global `fetch`. */
  fetch?: typeof fetch
  /** Called for every completed attempt. Useful for logging and metrics. */
  onRequest?: (record: RequestRecord) => void
  /** Extra headers on every request. Cannot override auth or correlation headers. */
  headers?: Record<string, string>
}

export interface RequestRecord {
  method: string
  path: string
  status: number
  ok: boolean
  durationMs: number
  attempt: number
  operationId: OperationId | null
  idempotencyKey: string | null
  traceparent: string | null
}

export interface RequestOptions {
  /** JSON body. Omit entirely for commands that take none. */
  body?: unknown
  query?: Record<string, string | number | boolean | undefined | null>
  /**
   * Correlation id, sent as the `Operation-Id` header.
   *
   * Until 2026-08-19 this travelled inside the body as `operation_uuid`, and
   * sending it there now fails with 400. Responses and webhooks still *report*
   * it as `operation_uuid`.
   *
   * Pass `null` to let the platform mint one.
   */
  operationId?: OperationId | null
  /**
   * Retry key. Generated automatically for mutations; pass `null` to omit.
   *
   * The platform binds the key to the exact request bytes, so a retry with
   * different whitespace or key ordering is rejected with 422. This transport
   * serialises the body once and reuses those bytes for every attempt.
   */
  idempotencyKey?: string | null
  timeoutMs?: number
  maxRetries?: number
}

const DEFAULT_BASE_URL = 'https://api.telekesher.dev'

/**
 * The single place every request passes through.
 *
 * Responsibilities kept here rather than in each resource:
 *  - auth header
 *  - `Operation-Id` and `Idempotency-Key`
 *  - one serialisation of the body, reused across retries
 *  - 429 handling that honours `retry_after`
 *  - mapping failures onto typed errors
 */
export class Transport {
  readonly baseUrl: string
  #auth: string
  #fetch: typeof fetch
  #timeoutMs: number
  #maxRetries: number
  #maxRetryDelayMs: number
  #onRequest: ((record: RequestRecord) => void) | undefined
  #extraHeaders: Record<string, string>

  constructor(options: TransportOptions) {
    if (!options.appUuid || !options.apiKey) {
      throw new TypeError('Both appUuid and apiKey are required')
    }
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
    this.#auth = `Bearer ${options.appUuid}:${options.apiKey}`
    this.#fetch = options.fetch ?? globalThis.fetch
    this.#timeoutMs = options.timeoutMs ?? 30_000
    this.#maxRetries = options.maxRetries ?? 2
    this.#maxRetryDelayMs = options.maxRetryDelayMs ?? 30_000
    this.#onRequest = options.onRequest
    this.#extraHeaders = options.headers ?? {}
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const isMutation = method !== 'GET'
    const operationId =
      options.operationId === null ? null : (options.operationId ?? (isMutation ? randomUUID() : null))
    const idempotencyKey =
      options.idempotencyKey === null ? null : (options.idempotencyKey ?? (isMutation ? randomUUID() : null))

    // Serialised once. Retries must send byte-identical content or the
    // idempotency key is rejected.
    const rawBody = options.body === undefined ? undefined : JSON.stringify(options.body)

    const headers: Record<string, string> = {
      ...this.#extraHeaders,
      Authorization: this.#auth,
      Accept: 'application/json',
    }
    if (rawBody !== undefined) headers['Content-Type'] = 'application/json'
    if (operationId) headers['Operation-Id'] = operationId
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey

    const url = this.baseUrl + path + buildQuery(options.query)
    const maxRetries = options.maxRetries ?? this.#maxRetries
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs

    let lastError: VoiceError | undefined

    for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
      const startedAt = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)

      let response: Response
      try {
        response = await this.#fetch(url, { method, headers, body: rawBody, signal: controller.signal })
      } catch (cause) {
        clearTimeout(timer)
        lastError = new VoiceConnectionError(describeNetworkFailure(cause, timeoutMs), {
          method,
          path,
          operationId,
        })
        this.#report({
          method,
          path,
          status: 0,
          ok: false,
          durationMs: Date.now() - startedAt,
          attempt,
          operationId,
          idempotencyKey,
          traceparent: null,
        })
        if (attempt > maxRetries) break
        await sleep(backoffMs(attempt))
        continue
      }
      clearTimeout(timer)

      const traceparent = response.headers.get('traceparent')
      const payload = await readJson(response)
      const durationMs = Date.now() - startedAt

      this.#report({
        method,
        path,
        status: response.status,
        ok: response.ok,
        durationMs,
        attempt,
        operationId,
        idempotencyKey,
        traceparent,
      })

      if (response.ok) return (payload ?? {}) as T

      const error = errorFromResponse({
        method,
        path,
        status: response.status,
        body: payload,
        traceparent,
        operationId,
      })

      if (error.retryable && attempt <= maxRetries) {
        lastError = error
        const wait =
          error instanceof VoiceRateLimitError
            ? Math.min(error.retryAfter * 1000, this.#maxRetryDelayMs)
            : backoffMs(attempt)
        await sleep(wait)
        continue
      }
      throw error
    }

    throw lastError ?? new VoiceConnectionError('Request failed', { method, path, operationId })
  }

  #report(record: RequestRecord): void {
    try {
      this.#onRequest?.(record)
    } catch {
      // An observer must never break the call it observes.
    }
  }
}

function buildQuery(query: RequestOptions['query']): string {
  if (!query) return ''
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value))
  }
  const encoded = params.toString()
  return encoded ? `?${encoded}` : ''
}

/**
 * The gateway normally answers with JSON, but during a redeploy or behind a
 * filtering proxy it can return HTML. Returning that as a structured body lets
 * the error layer replace it with something readable.
 */
async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  const text = await response.text().catch(() => '')
  if (!text) return null
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return { error: text.slice(0, 500) }
  }
}

function describeNetworkFailure(cause: unknown, timeoutMs: number): string {
  if (cause instanceof Error && cause.name === 'AbortError') {
    return `Request timed out after ${timeoutMs} ms`
  }
  return cause instanceof Error ? cause.message : String(cause)
}

/** 400 ms, 800 ms, 1600 ms, with a little jitter to avoid lockstep retries. */
function backoffMs(attempt: number): number {
  return 400 * 2 ** (attempt - 1) + Math.floor(Math.random() * 100)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
