import { randomUUID } from 'node:crypto'
import {
  errorFromResponse,
  retryAfterSeconds,
  VoiceConnectionError,
  VoiceError,
  VoiceRateLimitError,
  type VoiceErrorBody,
} from '../errors.js'

/**
 * The stable error codes the Management API documents, as of 2026-12-11.
 *
 * Errors are still raised as the library's {@link VoiceError} classes, chosen by
 * status and code exactly as on the Voice API, so one `catch` handles both. The
 * codes worth knowing here, because only the organization endpoints return them:
 *
 * - `mfa_required` (403): a signed-in person must enrol a multi-factor method.
 * - `number_pending` (409, with `retry_after`): the number's previous change is
 *   still being applied. Retried by the transport, see {@link ManagementTransport}.
 * - `organization_not_empty` (409): the organization still has apps or children.
 * - `package_required`, `package_exhausted`, `spending_limit_reached`,
 *   `payment_overdue` (402): nothing can pay for a caller id verification.
 *   Raised as `VoiceBillingBlockedError`. Since 2026-12-11, replacing
 *   `403 minutes_required`, which is no longer returned.
 * - `sms_not_receivable` (422): the number cannot receive the SMS of a
 *   verification. Nothing is charged; verify by call instead. Since 2026-11-29.
 * - `number_not_verifiable` (400): not an Israeli landline or mobile number.
 *   Since 2026-12-08, replacing a `pattern` on the request body.
 */
export type ManagementErrorCode =
  | 'invalid_request'
  | 'invalid_authorization_header'
  | 'unauthorized'
  | 'forbidden'
  | 'mfa_required'
  | 'not_found'
  | 'conflict'
  | 'organization_not_empty'
  | 'number_pending'
  | 'number_unavailable'
  | 'payload_too_large'
  | 'rate_limited'
  | 'package_required'
  | 'package_exhausted'
  | 'spending_limit_reached'
  | 'payment_overdue'
  /** No longer returned since 2026-12-11: see the `402` codes above. */
  | 'minutes_required'
  | 'sms_not_receivable'
  | 'number_not_verifiable'
  | 'unavailable'
  | 'internal_error'
  | (string & {})

/**
 * The Management API error envelope.
 *
 * Since 2026-11-20 every error from a Management API operation carries
 * `support_id`, not only a `500`. Read it from {@link VoiceError.supportId} and
 * quote it to support, or pass it to `tickets.create({ supportId })`; do not
 * parse it.
 */
export interface ManagementErrorBody extends VoiceErrorBody {
  code?: ManagementErrorCode
  /** Seconds to wait. Present on rate limiting and on retryable conflicts such as `number_pending`. */
  retry_after?: number
  /** On a refused number acquisition only, which is part of the Restricted API. */
  releases_at?: string
}

export interface ManagementTransportOptions {
  /**
   * An organization key, `sk_...`. Application keys cannot call the
   * Management API. Give this or {@link accessToken}, not both.
   */
  apiKey?: string
  /**
   * A signed-in person's access token. Some operations accept only this:
   * `user.get()`, `invitations.accept()` and deleting an organization.
   */
  accessToken?: string
  /** Defaults to `https://api.vorbal.io`. */
  baseUrl?: string
  /** Per-attempt timeout. Defaults to 30 seconds. */
  timeoutMs?: number
  /** How many times to retry a retryable failure. Defaults to 2. */
  maxRetries?: number
  /**
   * The longest wait the transport will sit through for one retry. Defaults to
   * 30 seconds. A failure that asks for longer is thrown instead of retried:
   * the verification limits, for one, answer `429` with a wait that can run to
   * hours, and that is a decision for the caller, not a sleep.
   */
  maxRetryDelayMs?: number
  /** Swap in for tests or a proxy. Defaults to global `fetch`. */
  fetch?: typeof fetch
  /** Called for every completed attempt. An exception thrown here is swallowed. */
  onRequest?: (record: ManagementRequestRecord) => void
  /**
   * Extra headers on every request. `Authorization`, `Accept`, `Content-Type`
   * and `Idempotency-Key` are applied after these and win.
   */
  headers?: Record<string, string>
}

export interface ManagementRequestRecord {
  method: string
  path: string
  /** 0 when no response arrived. */
  status: number
  ok: boolean
  durationMs: number
  attempt: number
  idempotencyKey: string | null
  /** The `support_id` of a failed response, when it carried one. */
  supportId: string | null
}

export interface ManagementRequestOptions {
  body?: unknown
  query?: Record<string, string | number | boolean | undefined | null>
  /**
   * The `Idempotency-Key` of a `POST`. Generated when omitted; pass `null` to
   * send none. Ignored on other methods.
   *
   * Since 2026-11-29 every create and every colon-named method (`:rotate`,
   * `:resend`, `:accept`, ...) takes this header in place of the `request_id`
   * body field, which is now refused with `422`. A retry with the same key and
   * the same request returns the original result for 24 hours; the same key
   * with a different request answers `422`. The key must be at most 128 of
   * `[A-Za-z0-9._-]`; anything else is refused with `400`.
   */
  idempotencyKey?: string | null
  /**
   * Whether a request that may have reached the platform, but whose answer was
   * lost (a timeout or a dropped connection), may be sent again. Defaults to
   * true, which is safe for reads, for `PATCH`, `PUT` and `DELETE`, and for a
   * `POST` the platform deduplicates by its idempotency key.
   */
  retryIndeterminate?: boolean
  timeoutMs?: number
  maxRetries?: number
}

/** Per-call options accepted by every method. */
export interface CallOptions {
  timeoutMs?: number
  maxRetries?: number
}

/** Per-call options of a `POST`, which carries an `Idempotency-Key`. */
export interface PostOptions extends CallOptions {
  /** See {@link ManagementRequestOptions.idempotencyKey}. Generated when omitted. */
  idempotencyKey?: string | null
}

/** One page of a list. */
export interface Page<T> {
  items: T[]
  /**
   * Pass as `pageToken` to fetch the next page; null on the last page.
   *
   * A token is opaque and valid only with the filters that produced it. Do not
   * stop because a page is short or even empty: only a missing token means the
   * end.
   */
  nextPageToken: string | null
}

/** Paging controls accepted by every list method. */
export interface PageOptions {
  /** 1 to 200. The platform's default is 50. */
  pageSize?: number
  /** The `nextPageToken` of the previous page. */
  pageToken?: string
}

/**
 * The production gateway. The Management API moved with every other host from
 * `vorbal.dev` to `vorbal.io` on 2026-11-30; the old name still answers.
 */
export const MANAGEMENT_BASE_URL = 'https://api.vorbal.io'

/**
 * The single place every Management API request passes through.
 *
 * Deliberately separate from the Voice API transport, which addresses one
 * application and sends `Operation-UUID` on every mutation. The Management API
 * has no application in its credential and no correlation header; what it
 * does share is the error envelope and the `Idempotency-Key` convention.
 *
 * Responsibilities:
 *  - `Authorization: Bearer <sk_... or access token>`
 *  - an `Idempotency-Key` on every `POST`, generated once and reused across
 *    retries together with byte-identical body content
 *  - `Content-Type: application/merge-patch+json` on `PATCH`, which follows
 *    JSON Merge Patch (RFC 7396): an omitted field is left alone, `null`
 *    clears it and an array replaces the whole list
 *  - retries of `429`, `503`, `529` and `409 number_pending`, honouring the
 *    wait the platform states in `Retry-After` or `retry_after`
 *  - typed errors
 *
 * A `503 unavailable` is retried with the same key on purpose: the platform
 * documents that a Management API change is either fully applied or not
 * applied, and that retrying the same request converges on the same result.
 * Since 2026-11-29 a `503` while a service restarts arrives as plain text and
 * with no `Retry-After`, so it backs off on its own schedule.
 */
export class ManagementTransport {
  readonly baseUrl: string
  #auth: string
  #fetch: typeof fetch
  #timeoutMs: number
  #maxRetries: number
  #maxRetryDelayMs: number
  #onRequest: ((record: ManagementRequestRecord) => void) | undefined
  #extraHeaders: Record<string, string>

  constructor(options: ManagementTransportOptions) {
    const credential = options.apiKey ?? options.accessToken
    if (!credential) throw new TypeError('An apiKey or an accessToken is required')
    if (options.apiKey && options.accessToken) {
      throw new TypeError('Give an apiKey or an accessToken, not both')
    }
    this.baseUrl = (options.baseUrl ?? MANAGEMENT_BASE_URL).replace(/\/+$/, '')
    this.#auth = `Bearer ${credential}`
    this.#fetch = options.fetch ?? globalThis.fetch
    this.#timeoutMs = options.timeoutMs ?? 30_000
    this.#maxRetries = options.maxRetries ?? 2
    this.#maxRetryDelayMs = options.maxRetryDelayMs ?? 30_000
    this.#onRequest = options.onRequest
    this.#extraHeaders = options.headers ?? {}
  }

  async request<T>(method: string, path: string, options: ManagementRequestOptions = {}): Promise<T> {
    const idempotencyKey =
      method === 'POST' && options.idempotencyKey !== null ? (options.idempotencyKey ?? randomUUID()) : null
    // Serialised once: the platform binds an idempotency key to the request,
    // so every attempt has to send the same bytes.
    const rawBody = options.body === undefined ? undefined : JSON.stringify(options.body)

    const headers: Record<string, string> = {
      ...this.#extraHeaders,
      Authorization: this.#auth,
      Accept: 'application/json',
    }
    if (rawBody !== undefined) {
      headers['Content-Type'] = method === 'PATCH' ? 'application/merge-patch+json' : 'application/json'
    }
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey

    const url = this.baseUrl + path + buildQuery(options.query)
    const maxRetries = options.maxRetries ?? this.#maxRetries
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs
    const retryIndeterminate = options.retryIndeterminate ?? true
    let lastError: VoiceError | undefined

    for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
      const startedAt = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      const report = (status: number, supportId: string | null) =>
        this.#report({
          method,
          path,
          status,
          ok: status >= 200 && status < 300,
          durationMs: Date.now() - startedAt,
          attempt,
          idempotencyKey,
          supportId,
        })

      let response: Response
      try {
        response = await this.#fetch(url, { method, headers, body: rawBody, signal: controller.signal })
      } catch (cause) {
        clearTimeout(timer)
        report(0, null)
        lastError = new VoiceConnectionError(describeNetworkFailure(cause, timeoutMs), { method, path })
        if (!retryIndeterminate || attempt > maxRetries) throw lastError
        await sleep(backoffMs(attempt))
        continue
      }
      clearTimeout(timer)

      const payload = await readJson(response)
      if (response.ok) {
        report(response.status, null)
        return (payload ?? undefined) as T
      }

      const error = errorFromResponse({
        method,
        path,
        status: response.status,
        body: payload as ManagementErrorBody | null,
        headers: response.headers,
        traceparent: response.headers.get('traceparent'),
      })
      report(response.status, error.supportId)

      if (attempt <= maxRetries && isRetryable(error)) {
        const asked = error instanceof VoiceRateLimitError ? error.retryAfter : retryAfterSeconds(error)
        // A wait longer than the cap is the platform saying "not soon", for
        // instance a daily verification limit. Sleeping for part of it and
        // asking again would only fail the same way.
        if (asked !== null && asked * 1000 > this.#maxRetryDelayMs) throw error
        lastError = error
        await sleep(asked === null ? backoffMs(attempt) : asked * 1000)
        continue
      }
      throw error
    }

    throw lastError ?? new VoiceConnectionError('Request failed', { method, path })
  }

  #report(record: ManagementRequestRecord): void {
    try {
      this.#onRequest?.(record)
    } catch {
      // An observer must never break the call it observes.
    }
  }
}

/** `/api/v1/organizations/{organization}` followed by `suffix`. */
export function orgPath(organization: string, suffix = ''): string {
  return `/api/v1/organizations/${segment(organization)}${suffix}`
}

/** One path segment, encoded. A phone number's `+` becomes `%2B`. */
export function segment(value: string): string {
  if (typeof value !== 'string' || value === '') throw new TypeError('A path id must be a non-empty string')
  return encodeURIComponent(value)
}

/** Reads one page off a list response, whose array lives under `field`. */
export function toPage<T>(raw: any, field: string, map: (item: any) => T): Page<T> {
  const items = Array.isArray(raw?.[field]) ? (raw[field] as unknown[]) : []
  return { items: items.map(map), nextPageToken: raw?.next_page_token || null }
}

/** The wire form of {@link PageOptions}. */
export function pageQuery(options: PageOptions | undefined): Record<string, string | number | undefined> {
  return { page_size: options?.pageSize, page_token: options?.pageToken }
}

/**
 * Every item of a list, page after page, following `nextPageToken` until the
 * platform stops returning one. Pages are fetched lazily, so breaking out of
 * the loop stops the requests.
 */
export async function* paginate<T>(
  fetchPage: (pageToken: string | undefined) => Promise<Page<T>>,
  firstPageToken?: string,
): AsyncGenerator<T, void, undefined> {
  let token = firstPageToken
  do {
    const page = await fetchPage(token)
    yield* page.items
    token = page.nextPageToken ?? undefined
  } while (token)
}

function isRetryable(error: VoiceError): boolean {
  if (error.code === 'number_pending') return true
  if (error.status === 429) return error.code === 'rate_limited' || error.code === 'internal'
  return error.status === 503 || error.status === 529
}

function buildQuery(query: ManagementRequestOptions['query']): string {
  if (!query) return ''
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value))
  }
  const encoded = params.toString()
  return encoded ? `?${encoded}` : ''
}

/** A `204` has no body, and a `503` during a restart is plain text. */
async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  const text = await response.text().catch(() => '')
  if (!text) return null
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return { message: text.slice(0, 500) }
  }
}

function describeNetworkFailure(cause: unknown, timeoutMs: number): string {
  if (cause instanceof Error && cause.name === 'AbortError') return `Request timed out after ${timeoutMs} ms`
  return cause instanceof Error ? cause.message : String(cause)
}

/** 400 ms, 800 ms, 1600 ms, with a little jitter. */
function backoffMs(attempt: number): number {
  return 400 * 2 ** (attempt - 1) + Math.floor(Math.random() * 100)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
