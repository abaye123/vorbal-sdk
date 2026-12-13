/**
 * Errors are keyed on the platform's stable `code` enum, never on the human
 * message. The docs are explicit that message wording may change without
 * notice, so branching on it would break silently.
 */

/** The stable error codes the platform documents. */
export type VoiceErrorCode =
  | 'invalid_request'
  | 'payload_too_large'
  | 'result_set_too_large'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'recording_not_active'
  | 'room_full'
  /** Deleting a room that still has participants. See {@link VoiceRoomNotEmptyError}. */
  | 'room_not_empty'
  /** A session's usage is not recorded yet. See {@link VoiceUsageNotAvailableError}. */
  | 'usage_not_available'
  | 'rate_limited'
  | 'playback_source_error'
  | 'unavailable'
  /** The documented code on a `500` since at least 2026-10. Carries `support_id`. */
  | 'internal_error'
  /** What this library reports when a failure arrived with no `code` at all. */
  | 'internal'
  /**
   * A monthly quota is exhausted. A `429`, but not a rate limit: waiting
   * seconds will not clear it. See {@link VoiceQuotaExceededError}.
   */
  | 'resource_limit_exceeded'
  /**
   * `402` since 2026-12-11: billing blocks outbound calls to phone numbers, or
   * the verification of a caller id. See {@link VoiceBillingBlockedError}.
   */
  | 'package_required'
  | 'package_exhausted'
  | 'spending_limit_reached'
  | 'payment_overdue'
  /** A fifth concurrent Session recording. See {@link VoiceRecordingLimitError}. */
  | 'concurrent_recording_limit_reached'
  /**
   * The `Authorization` header is missing or malformed: since 2026-12-05,
   * `Bearer <api_key>` under `/v1/apps/{app_uuid}`, and the deprecated
   * `Bearer <app_uuid>:<key>` only on the old paths.
   * Arrives as a 400, not a 401. See {@link VoiceAuthError}.
   */
  | 'invalid_authorization_header'
  // The vocabulary may grow; unknown codes stay usable instead of being lost.
  | (string & {})

export interface VoiceErrorBody {
  /**
   * Dropped on 2026-08-27 when the response envelope was standardised. Still
   * described here because a deployment that has not caught up yet will send it.
   */
  success?: false
  /** The human-readable explanation. Named `message` since 2026-08-27. */
  message?: string
  /** The pre-2026-08-27 name for {@link VoiceErrorBody.message}. */
  error?: string
  code?: VoiceErrorCode
  /**
   * Seconds to wait. Superseded by the `Retry-After` response header on
   * 2026-08-28 and read only as a fallback. See {@link VoiceRateLimitError}.
   */
  retry_after?: number
  /** Present on `playback_source_error`. See {@link PlaybackSourceDetail}. */
  detail?: PlaybackSourceDetail
  /**
   * Opaque reference on a `500 internal_error`. Quote it to support; do not
   * parse it.
   */
  support_id?: string
}

/** Why the gateway could not admit one of the audio sources you supplied. */
export type PlaybackSourceReason =
  | 'unsupported'
  | 'not_found'
  | 'access_denied'
  | 'timeout'
  | 'unreachable'
  | 'rejected'
  | 'invalid_response'
  | 'preparation_failed'
  | (string & {})

/**
 * The diagnostic block on a `playback_source_error`.
 *
 * The platform deliberately never echoes the source URL, its credentials, the
 * upstream response body, or anything about its own infrastructure, so this is
 * as specific as the failure gets. `sourceIndex` is what makes it actionable:
 * it says which entry of the playlist you sent is at fault.
 */
export interface PlaybackSourceDetail {
  reason?: PlaybackSourceReason
  /** Zero-based index into the `urls` or `prompt_files` you sent. */
  source_index?: number
  retryable?: boolean
  /** Status the source origin returned, when one was received at all. */
  upstream_status?: number
}

export interface VoiceErrorContext {
  method: string
  path: string
  status: number
  body: VoiceErrorBody | null
  /**
   * The response headers, when a response arrived at all.
   *
   * Retry timing moved out of the body and into the standard `Retry-After`
   * header on 2026-08-28, so an error that cannot see the headers cannot say
   * how long the platform asked it to wait.
   */
  headers?: Headers | null
  /** W3C trace id from the response. Support asks for this when investigating. */
  traceparent?: string | null
  requestId?: string | null
}

/** Base class for every error surfaced by this library. */
export class VoiceError extends Error {
  readonly code: VoiceErrorCode
  readonly status: number
  readonly method: string
  readonly path: string
  readonly body: VoiceErrorBody | null
  /** The response headers, or null when the request never got a response. */
  readonly headers: Headers | null
  readonly traceparent: string | null
  /** Correlation id we sent as `Operation-UUID`, when the call had one. */
  readonly operationId: string | null

  constructor(message: string, context: VoiceErrorContext & { operationId?: string | null }) {
    super(message)
    this.name = new.target.name
    this.code = context.body?.code ?? 'internal'
    this.status = context.status
    this.method = context.method
    this.path = context.path
    this.body = context.body
    this.headers = context.headers ?? null
    this.traceparent = context.traceparent ?? null
    this.operationId = context.operationId ?? null
  }

  /** The opaque `support_id` of a `500`, or null when the platform sent none. */
  get supportId(): string | null {
    return typeof this.body?.support_id === 'string' ? this.body.support_id : null
  }

  /** True when retrying the identical request has a realistic chance. */
  get retryable(): boolean {
    return this.status === 429 || this.status === 503 || this.status === 502 || this.status === 529
  }
}

/**
 * Credentials missing, malformed, or no longer current.
 *
 * Usually a 401, but not always. Since 2026-08-27 the platform splits the two
 * halves of the check: a header that is absent or is not
 * `Bearer <app_uuid>:<api_key>` fails the request format and comes back as
 * `400 invalid_authorization_header`, while a well-formed header carrying a key
 * the platform does not know comes back as `401 unauthorized`. Both are the
 * same problem for the caller, and letting the first surface as a
 * {@link VoiceValidationError} would send them looking for a bad field in a
 * request body that is perfectly fine.
 */
export class VoiceAuthError extends VoiceError {}

/** 403. Authenticated but not permitted, e.g. caller ID not on the allow-list. */
export class VoiceForbiddenError extends VoiceError {}

/** 404. Includes sessions that have already ended. */
export class VoiceNotFoundError extends VoiceError {}

/**
 * 404 with `code: usage_not_available`: the session's usage is not recorded
 * yet. It is recorded after the session ends, usually within about a minute,
 * so this is worth retrying with backoff, and it does not mean zero usage.
 * Since 2026-11-14.
 *
 * Verified live on 2026-12-09: a session id that never existed answers the
 * same, not `not_found`. Cap the retries, or a mistyped id is retried forever.
 */
export class VoiceUsageNotAvailableError extends VoiceNotFoundError {
  override get retryable(): boolean {
    return true
  }
}

/**
 * 404 because the **path** does not exist, not because the session does not.
 *
 * The platform returns `code: not_found` for both, and only the prose differs:
 * `Session not found` against `No route matches this path`. Without the
 * distinction a withdrawn endpoint looks exactly like an expired session, which
 * is the difference between "this call is over" and "this feature is gone".
 *
 * This matters right now: the seven sidecar-relay routes under
 * `/v1/sessions/{uuid}/websocket-relay` answer with this, verified on
 * 2026-08-25. They are still documented and were withdrawn without a changelog
 * entry. See {@link RelayResource}.
 *
 * The match is on the message text, which is the only signal available. If the
 * wording changes you get the plain {@link VoiceNotFoundError} back, so nothing
 * that works today starts failing.
 */
export class VoiceRouteNotFoundError extends VoiceNotFoundError {}

/** 409. Conflicts with current state, e.g. a relay already exists. */
export class VoiceConflictError extends VoiceError {}

/** 409 with `code: room_full`. A count cap, not a rate limit: there is no Retry-After. */
export class VoiceRoomFullError extends VoiceConflictError {}

/**
 * 409 with `code: room_not_empty`: a room is deleted only once it is empty.
 *
 * Since 2026-11-04. Before, the delete answered `202` and disconnected
 * everyone; now the room is left as it was. A participant still joining, or one
 * whose removal has not finished, counts. Remove each participant, wait for its
 * `room.participant.left`, then delete again.
 */
export class VoiceRoomNotEmptyError extends VoiceConflictError {}

/**
 * 409 with `code: concurrent_recording_limit_reached`: the Session already has
 * four recordings, counting ones still starting or finishing.
 *
 * Added 2026-10-18. Another count cap, so it is resolved by stopping a
 * recording and waiting for its `recording.ended` or `recording.failed`, then
 * retrying with a **new** idempotency key. The limit is per Session; other
 * Sessions and Rooms do not count towards it.
 */
export class VoiceRecordingLimitError extends VoiceConflictError {}

/**
 * 409 `Request already in progress`: an idempotency key that is still held.
 *
 * Normally this is a race you created yourself by sending the same key twice
 * concurrently, and it clears once the first request finishes.
 *
 * It also has a stuck form, observed on 2026-09-04. A `503` refusing new
 * session admission registers the idempotency key before declining, so a retry
 * carrying the same key - which is what a correct client sends - answers `409`
 * for good, while no session was ever created. The platform's own `Retry-After`
 * therefore asks for a retry its idempotency layer refuses. {@link Transport}
 * works around it by rotating the key after such a `503`; this class exists so
 * that anyone who hits the stuck state from their own code can recognise it
 * rather than reading it as a genuine state conflict.
 */
export class VoiceRequestInProgressError extends VoiceConflictError {}

/**
 * 429 with `code: resource_limit_exceeded`: a monthly quota is used up.
 *
 * Deliberately **not** a {@link VoiceRateLimitError}, although both arrive as a
 * 429. A rate limit clears in seconds; this clears when the calendar month
 * turns over in `Asia/Jerusalem`, or when an operator raises the limit. Code
 * that catches rate limits in order to sleep and retry would otherwise loop
 * against it for the rest of the month.
 *
 * Introduced on 2026-10-18 for SMS, where the quota is counted in units of 70
 * characters (see `smsQuotaUnits`). A rejected message consumes nothing and is
 * not submitted.
 */
export class VoiceQuotaExceededError extends VoiceError {
  override get retryable(): boolean {
    return false
  }
}

/**
 * 402: billing blocks the request, and nothing was done. Since 2026-12-11.
 *
 * Returned by `sessions.dial()` to a phone number (calls to client identities
 * are not affected) and by the Management API's caller id verification, with
 * one of these codes:
 *
 * - `package_required`: no package for outbound calls, or the trial has ended.
 * - `package_exhausted`: the package's or trial's outbound minutes, or the
 *   trial's dial attempts, are used up.
 * - `spending_limit_reached`: usage beyond the package reached its cap.
 * - `payment_overdue`: the renewal has not been paid.
 *
 * The platform's `message` says exactly what happened and how to fix it, and
 * is meant for the account owner: show it. Not retryable, and waiting for the
 * next month does not help. Requests are accepted again about a minute after
 * the cause is fixed, and the same `Idempotency-Key` may be reused then.
 *
 * Before 2026-12-11 the dial refusal was `429 resource_limit_exceeded`, which
 * still answers for other monthly limits (see {@link VoiceQuotaExceededError}),
 * and the verification refusal was `403 minutes_required`.
 */
export class VoiceBillingBlockedError extends VoiceError {
  override get retryable(): boolean {
    return false
  }
}

/** 400/415/422. Malformed or semantically invalid request. */
export class VoiceValidationError extends VoiceError {}

/**
 * 429. Carries the wait the platform asked for.
 *
 * Buckets are per command type, with one exception: `playback/seek`,
 * `recording/mask` and `recording/unmask` share a single bucket, so a burst of
 * one starves the others.
 */
export class VoiceRateLimitError extends VoiceError {
  /**
   * Seconds to wait, as reported by the platform. Defaults to 1 when absent.
   *
   * Taken from the `Retry-After` response header, which is where the platform
   * has stated it since 2026-08-28. See {@link retryAfterSeconds}.
   */
  get retryAfter(): number {
    return retryAfterSeconds(this) ?? 1
  }
}

/**
 * The wait the platform asked for, or null when it did not ask for one.
 *
 * On 2026-08-28 retry timing moved from a `retry_after` body field to the
 * standard `Retry-After` response header, on both 429 and 529. The header is
 * read first and the old body field is kept as a fallback, so a gateway that
 * has not been redeployed yet is still obeyed rather than being given this
 * library's own guess.
 */
export function retryAfterSeconds(error: VoiceError): number | null {
  const fromHeader = parseRetryAfterHeader(error.headers?.get('retry-after'))
  if (fromHeader !== null) return fromHeader

  const fromBody = error.body?.retry_after
  if (typeof fromBody === 'number' && Number.isFinite(fromBody) && fromBody >= 0) return fromBody
  return null
}

/**
 * RFC 9110 allows `Retry-After` to be either a count of seconds or an HTTP-date,
 * and both forms are in use, so both are read here.
 *
 * A date is turned into a wait against the local clock, which is the one thing
 * about it that can go wrong: a date already in the past, whether because the
 * response sat in a queue or because the clock is skewed, would otherwise become
 * a negative delay. Anything that parses as neither form yields null, so the
 * caller falls back rather than passing NaN to a timer.
 */
function parseRetryAfterHeader(value: string | null | undefined): number | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw) return null

  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return seconds > 0 ? Math.ceil(seconds) : 0

  const at = Date.parse(raw)
  if (Number.isNaN(at)) return null
  return Math.max(0, Math.ceil((at - Date.now()) / 1000))
}

/**
 * 502/503/529. Gateway overloaded or a dependency is down.
 *
 * Since 2026-10-21 an outbound dial has two flavours of this that are worth
 * telling apart. `529` with `Retry-After: 5` means every eligible route is
 * saturated, or the application's `maxConcurrentDialSetups` is full, and does
 * clear by waiting. A `503` with no wait means no route matches the caller ID
 * and destination price at all, which is configuration and does not.
 */
export class VoiceUnavailableError extends VoiceError {}

/**
 * 502 with `code: playback_source_error`. One of your audio URLs could not be
 * admitted.
 *
 * This is a synchronous failure: the gateway fetches and validates every source
 * before accepting the command, so there is no webhook to wait for and no
 * playback was started. Which is good news, because it means the failing URL is
 * named by index while you still have the request in hand.
 *
 * Since 2026-08-21 it has its own code. It was previously reported as the
 * generic `unavailable`, which made a permanently broken URL look like a
 * transient platform problem and invited a pointless retry loop.
 */
export class VoicePlaybackSourceError extends VoiceUnavailableError {
  get detail(): PlaybackSourceDetail | null {
    return this.body?.detail ?? null
  }

  /** Which entry of the list you sent failed, or null if the platform did not say. */
  get sourceIndex(): number | null {
    return this.body?.detail?.source_index ?? null
  }

  get reason(): PlaybackSourceReason | null {
    return this.body?.detail?.reason ?? null
  }

  /**
   * Follows the platform's own verdict rather than the status code.
   *
   * A 502 is retryable in general, but most reasons here are not: a 404 source
   * or an unsupported format will fail identically forever. The platform says
   * which case this is, so believe it over the status.
   */
  override get retryable(): boolean {
    return this.body?.detail?.retryable ?? false
  }
}

/** The request never reached the platform: DNS, TLS, socket, or timeout. */
export class VoiceConnectionError extends VoiceError {
  constructor(
    message: string,
    context: Omit<VoiceErrorContext, 'status' | 'body'> & { operationId?: string | null },
  ) {
    super(message, { ...context, status: 0, body: { code: 'connection_error' } })
  }

  override get retryable(): boolean {
    return true
  }
}

/** A local wait expired. The command itself may still be running remotely. */
export class VoiceTimeoutError extends Error {
  readonly operationId: string | null
  readonly waitedMs: number

  constructor(message: string, options: { operationId?: string | null; waitedMs: number }) {
    super(message)
    this.name = 'VoiceTimeoutError'
    this.operationId = options.operationId ?? null
    this.waitedMs = options.waitedMs
  }
}

/**
 * Chooses the right class for a failed response.
 *
 * Note the ordering: the `code` is consulted before the status, because the two
 * do not always agree. `room_full` is a 409 but deserves its own class because
 * it has no retry timing and is resolved by freeing a slot, not by waiting, and
 * `invalid_authorization_header` arrives as a 400 while being an auth problem.
 */
export function errorFromResponse(context: VoiceErrorContext & { operationId?: string | null }): VoiceError {
  const { status, body } = context
  const code = body?.code
  const message = describe(context)

  if (code === 'room_full') return new VoiceRoomFullError(message, context)
  if (code === 'room_not_empty') return new VoiceRoomNotEmptyError(message, context)
  if (code === 'usage_not_available') return new VoiceUsageNotAvailableError(message, context)
  // A malformed or missing Authorization header is reported as a 400, so the
  // status alone would file it under "fix your request body" when the thing to
  // fix is the credentials.
  if (code === 'invalid_authorization_header') return new VoiceAuthError(message, context)
  // Checked before the 429 below: a spent monthly quota must not be mistaken
  // for a rate limit, or it is retried every second until the month ends.
  if (code === 'resource_limit_exceeded') return new VoiceQuotaExceededError(message, context)
  if (status === 429 && isMessageQuota(context)) return new VoiceQuotaExceededError(message, context)
  if (status === 402) return new VoiceBillingBlockedError(message, context)
  if (code === 'concurrent_recording_limit_reached') return new VoiceRecordingLimitError(message, context)
  if (code === 'rate_limited' || status === 429) return new VoiceRateLimitError(message, context)
  // A broken audio URL is not a platform outage, and conflating the two costs a
  // retry loop against something that will never succeed.
  if (code === 'playback_source_error') return new VoicePlaybackSourceError(message, context)

  switch (status) {
    case 401:
      return new VoiceAuthError(message, context)
    case 403:
      return new VoiceForbiddenError(message, context)
    case 404:
      return /no route matches/i.test(messageOf(body))
        ? new VoiceRouteNotFoundError(message, context)
        : new VoiceNotFoundError(message, context)
    case 409:
      // `code` is the generic `conflict` here, so the message is the only
      // signal. A reworded message falls through to the plain conflict, which
      // keeps working code working.
      return /already in progress/i.test(messageOf(body))
        ? new VoiceRequestInProgressError(message, context)
        : new VoiceConflictError(message, context)
    case 400:
    case 405:
    // 406 since 2026-09-10: asking for `text/event-stream` without also
    // allowing JSON. This client always sends `Accept: application/json`, so it
    // is here for a caller who overrode the header rather than for us.
    case 406:
    case 413:
    case 415:
    case 422:
      return new VoiceValidationError(message, context)
    case 502:
    case 503:
    case 529:
      return new VoiceUnavailableError(message, context)
    default:
      return new VoiceError(message, context)
  }
}

/**
 * A `429` from sending a message that is not a rate limit.
 *
 * Since 2026-12-11 a fax sent after the account's fax pool is used up answers
 * `429` with "The monthly fax limit is reached". The changelog announces it
 * without naming its `code`, and the published contract does not list it yet.
 * If it is not `resource_limit_exceeded`, the status alone would make it a
 * retryable rate limit, and a sleep-and-retry loop would spin on it until the
 * month ends. So on the send-message route only an explicit `rate_limited`
 * stays a rate limit, and a message naming a monthly limit is a quota anywhere.
 */
function isMessageQuota(context: VoiceErrorContext): boolean {
  const code = context.body?.code
  if (code === 'rate_limited') return false
  if (/\bmonthly\b.*\blimit\b/i.test(messageOf(context.body))) return true
  return context.method === 'POST' && /\/messages\/?(\?|$)/.test(context.path)
}

/**
 * The prose the platform sent, under whichever name it used.
 *
 * The envelope was standardised on 2026-08-27 and the field became `message`;
 * before that it was `error`. The new name is read first, but the old one is
 * still read after it: the platform has changed the shape of this envelope more
 * than once, and a released library that meets an older or reverted gateway
 * should still be able to say what went wrong instead of falling back to a bare
 * status code.
 */
function messageOf(body: VoiceErrorBody | null | undefined): string {
  const raw = body?.message ?? body?.error
  return typeof raw === 'string' ? raw : ''
}

/**
 * The gateway sometimes answers with an HTML page rather than the JSON
 * envelope, for example when it is being redeployed or a proxy intervenes.
 * Surfacing that raw markup as the message is useless, so it is replaced.
 */
function describe(context: VoiceErrorContext): string {
  const raw = messageOf(context.body)
  const looksLikeHtml = /^\s*<(!doctype|html)/i.test(raw)

  if (!raw || looksLikeHtml) {
    if (context.status === 0) return 'Could not reach the platform'
    if (context.status >= 502) return `Platform unavailable (HTTP ${context.status})`
    return `Request failed with HTTP ${context.status}`
  }
  return raw
}
