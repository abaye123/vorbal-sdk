import { randomUUID } from 'node:crypto'
import {
  errorFromResponse,
  retryAfterSeconds,
  VoiceConnectionError,
  VoiceError,
  VoiceRateLimitError,
} from './errors.js'
import type { OperationId } from './types.js'

/**
 * How Voice API requests are addressed and authenticated.
 *
 * - `apps`, the default: every route under `/v1/apps/{app_uuid}` and
 *   `Authorization: Bearer <api_key>`, the scheme the platform introduced on
 *   2026-12-05 to match its Management API.
 * - `legacy`: the earlier `/v1/...`, `/api/v1/rooms...` and `/api/v1/app`
 *   routes with `Authorization: Bearer <app_uuid>:<api_key>`. Deprecated on
 *   2026-12-05 with no removal date yet, and kept here as a way back should the
 *   new scheme misbehave. The two cannot be mixed: a request under
 *   `/v1/apps/{app_uuid}` that sends the pair answers
 *   `400 invalid_authorization_header`.
 */
export type PathStyle = 'apps' | 'legacy'

export interface TransportOptions {
  appUuid: string
  apiKey: string
  /** Defaults to the production gateway, `https://api.vorbal.io`. */
  baseUrl?: string
  /** Defaults to `apps`. See {@link PathStyle}. */
  pathStyle?: PathStyle
  /** Per-request timeout. Defaults to 30 seconds. */
  timeoutMs?: number
  /**
   * How many times to retry a retryable failure. Defaults to 2.
   * A failure that carries `Retry-After` waits exactly that long; the rest back
   * off exponentially.
   */
  maxRetries?: number
  /** Cap on how long a single `Retry-After` will be honoured. Defaults to 30s. */
  maxRetryDelayMs?: number
  /** Swap in for tests or a proxy. Defaults to global `fetch`. */
  fetch?: typeof fetch
  /** Called for every completed attempt. Useful for logging and metrics. */
  onRequest?: (record: RequestRecord) => void
  /**
   * Extra headers on every request.
   *
   * `Authorization`, `Accept`, `Content-Type`, `Operation-UUID` and
   * `Idempotency-Key` are applied after these and win, so they cannot be
   * overridden from here. `Accept` in particular stays `application/json`
   * whatever you pass: since 2026-09-10 asking only for `text/event-stream`
   * answers `406`, and this client has no other representation to read.
   */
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
  /**
   * A `multipart/form-data` body instead of JSON, for uploads. fetch sets the
   * content type with its boundary, so none is set here.
   */
  form?: FormData
  query?: Record<string, string | number | boolean | undefined | null>
  /**
   * Correlation id, sent as the `Operation-UUID` header.
   *
   * Until 2026-08-19 this travelled inside the body as `operation_uuid`, and
   * sending it there now fails with 400. Responses and webhooks still *report*
   * it as `operation_uuid`. The header was `Operation-UUID` until 2026-11-02,
   * and the gateway ignores that name without an error, minting its own id.
   *
   * Use a new value for every new command and reuse one only to retry the same
   * command: since 2026-11-02 the platform warns that a reused value can
   * correlate events to the wrong command or replace an earlier operation.
   *
   * Must be a **lowercase RFC-4122 v4 UUID**. Uppercase, a v1 UUID and anything
   * that is not a UUID are all rejected with
   * `400 Operation-UUID must be a lowercase RFC-4122 v4 UUID`, verified against
   * the live API on 2026-08-25. The default generated here satisfies that.
   *
   * If you want your own trace id on the request, use `idempotencyKey`, which
   * accepts `[A-Za-z0-9._-]` up to 128 characters. The two headers are
   * deliberately different shapes.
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

/**
 * The platform moved every host from `vorbal.dev` to `vorbal.io` on 2026-11-30.
 * The `vorbal.dev` API keeps answering exactly as before, so an older client or
 * an explicit `baseUrl` on the old name still works; the platform asks clients
 * and network allowlists to point at the new one.
 *
 * Before that, the platform renamed its host from `api.telekesher.dev` to `api.vorbal.dev`
 * on 2026-09-01, in the OpenAPI's `servers` block and nowhere else - no
 * changelog entry, and the prose pages still called the old name canonical.
 * Both names answered identically on every endpoint checked, including the
 * webhook public keys, so this is a rename rather than a move.
 *
 * The package followed, from `@telekesher/voice` to `vorbal-sdk`. Those were
 * two separate decisions taken a day apart: the hostname moved because the
 * platform moved it, and the package name because the project chose to.
 */
export const DEFAULT_BASE_URL = 'https://api.vorbal.io'

/**
 * The single place every request passes through.
 *
 * Responsibilities kept here rather than in each resource:
 *  - auth header
 *  - `Operation-UUID` and `Idempotency-Key`
 *  - one serialisation of the body, reused across retries
 *  - 429 and 529 handling that honours the `Retry-After` header
 *  - mapping failures onto typed errors
 */
export class Transport {
  readonly baseUrl: string
  readonly appUuid: string
  readonly pathStyle: PathStyle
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
    this.appUuid = options.appUuid
    this.pathStyle = options.pathStyle ?? 'apps'
    if (this.pathStyle !== 'apps' && this.pathStyle !== 'legacy') {
      throw new TypeError(`pathStyle must be 'apps' or 'legacy', received ${String(this.pathStyle)}`)
    }
    this.#auth = authorizationFor(this.pathStyle, options.appUuid, options.apiKey)
    this.#fetch = options.fetch ?? globalThis.fetch
    this.#timeoutMs = options.timeoutMs ?? 30_000
    this.#maxRetries = options.maxRetries ?? 2
    this.#maxRetryDelayMs = options.maxRetryDelayMs ?? 30_000
    this.#onRequest = options.onRequest
    this.#extraHeaders = options.headers ?? {}
  }

  /**
   * The full path of a Voice API route, given relative to the application.
   *
   * `appPath('/sessions/x/answer')` is `/v1/apps/{app_uuid}/sessions/x/answer`,
   * and `appPath('')` is the application itself. Under the `legacy` style the
   * same suffixes map back onto the old layout, where rooms and the application
   * lived under `/api/v1` and everything else under `/v1`.
   */
  appPath(suffix: string): string {
    if (this.pathStyle === 'apps') return `/v1/apps/${encodeURIComponent(this.appUuid)}${suffix}`
    if (suffix === '') return '/api/v1/app'
    if (suffix.startsWith('/rooms')) return `/api/v1${suffix}`
    return `/v1${suffix}`
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const isMutation = method !== 'GET'
    const operationId =
      options.operationId === null ? null : (options.operationId ?? (isMutation ? randomUUID() : null))
    // Not `const`: a 503 that declines the request also burns the key, so the
    // retry below may have to carry a fresh one. See the rotation comment in
    // the retry branch.
    let idempotencyKey =
      options.idempotencyKey === null ? null : (options.idempotencyKey ?? (isMutation ? randomUUID() : null))

    // Serialised once. Retries must send byte-identical content or the
    // idempotency key is rejected.
    const rawBody = options.form ?? (options.body === undefined ? undefined : JSON.stringify(options.body))

    const headers: Record<string, string> = {
      ...this.#extraHeaders,
      Authorization: this.#auth,
      Accept: 'application/json',
    }
    if (typeof rawBody === 'string') headers['Content-Type'] = 'application/json'
    if (operationId) headers['Operation-UUID'] = operationId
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
        // Since 2026-08-28 the wait the platform asks for lives in the
        // `Retry-After` header rather than in the body, so the error cannot
        // work it out without the headers.
        headers: response.headers,
        traceparent,
        operationId,
      })

      if (error.retryable && attempt <= maxRetries) {
        lastError = error
        // A rate limit always waits, defaulting to a second when the platform
        // named no figure. Other retryable failures - 529 in particular, which
        // carries `Retry-After` too - honour a stated wait and otherwise back
        // off on their own schedule.
        const asked = error instanceof VoiceRateLimitError ? error.retryAfter : retryAfterSeconds(error)
        const wait = asked === null ? backoffMs(attempt) : Math.min(asked * 1000, this.#maxRetryDelayMs)

        /*
         * A 503 that names a wait has explicitly declined the request, and
         * declining it still consumes the idempotency key. Observed 2026-09-04
         * while new session admission was closed: the 503 arrived with
         * `Retry-After: 5`, no session was created, and every replay carrying
         * that key answered `409 Request already in progress` from then on. So
         * the retry the platform asks for is the one its idempotency layer
         * refuses, and reusing the key cannot succeed - only fail differently
         * and more confusingly.
         *
         * The key is rotated for exactly this case and no other. A timeout or a
         * 5xx that says nothing is indeterminate: the request may well have
         * been executed, and there the whole point of the key is to reuse it so
         * a retry cannot execute a second time. Narrow this condition, never
         * widen it.
         */
        if (response.status === 503 && asked !== null && idempotencyKey) {
          idempotencyKey = randomUUID()
          headers['Idempotency-Key'] = idempotencyKey
        }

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

/**
 * The `Authorization` value for a path style.
 *
 * Exported for the one request that cannot go through {@link Transport}: the
 * raw-bytes upload of a push playback.
 */
export function authorizationFor(style: PathStyle, appUuid: string, apiKey: string): string {
  return style === 'apps' ? `Bearer ${apiKey}` : `Bearer ${appUuid}:${apiKey}`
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
    // `message` is the field the error layer reads first, so the markup lands
    // where it can be recognised and replaced with something readable.
    return { message: text.slice(0, 500) }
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
