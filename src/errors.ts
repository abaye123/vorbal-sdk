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
  | 'rate_limited'
  | 'playback_source_error'
  | 'unavailable'
  | 'internal'
  // The vocabulary may grow; unknown codes stay usable instead of being lost.
  | (string & {})

export interface VoiceErrorBody {
  success?: false
  error?: string
  code?: VoiceErrorCode
  retry_after?: number
  /** Present on `playback_source_error`. See {@link PlaybackSourceDetail}. */
  detail?: PlaybackSourceDetail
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
  readonly traceparent: string | null
  /** Correlation id we sent as `Operation-Id`, when the call had one. */
  readonly operationId: string | null

  constructor(message: string, context: VoiceErrorContext & { operationId?: string | null }) {
    super(message)
    this.name = new.target.name
    this.code = context.body?.code ?? 'internal'
    this.status = context.status
    this.method = context.method
    this.path = context.path
    this.body = context.body
    this.traceparent = context.traceparent ?? null
    this.operationId = context.operationId ?? null
  }

  /** True when retrying the identical request has a realistic chance. */
  get retryable(): boolean {
    return this.status === 429 || this.status === 503 || this.status === 502 || this.status === 529
  }
}

/** 401. Credentials missing, malformed, or no longer current. */
export class VoiceAuthError extends VoiceError {}

/** 403. Authenticated but not permitted, e.g. caller ID not on the allow-list. */
export class VoiceForbiddenError extends VoiceError {}

/** 404. Includes sessions that have already ended. */
export class VoiceNotFoundError extends VoiceError {}

/** 409. Conflicts with current state, e.g. a relay already exists. */
export class VoiceConflictError extends VoiceError {}

/** 409 with `code: room_full`. A count cap, not a rate limit: there is no retry_after. */
export class VoiceRoomFullError extends VoiceConflictError {}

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
  /** Seconds to wait, as reported by the platform. Defaults to 1 when absent. */
  get retryAfter(): number {
    return this.body?.retry_after ?? 1
  }
}

/** 502/503/529. Gateway overloaded or a dependency is down. */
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
 * Note the ordering: `room_full` is a 409 but deserves its own class because
 * it has no `retry_after` and is resolved by freeing a slot, not by waiting.
 */
export function errorFromResponse(context: VoiceErrorContext & { operationId?: string | null }): VoiceError {
  const { status, body } = context
  const code = body?.code
  const message = describe(context)

  if (code === 'room_full') return new VoiceRoomFullError(message, context)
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
      return new VoiceNotFoundError(message, context)
    case 409:
      return new VoiceConflictError(message, context)
    case 400:
    case 405:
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
 * The gateway sometimes answers with an HTML page rather than the JSON
 * envelope, for example when it is being redeployed or a proxy intervenes.
 * Surfacing that raw markup as the message is useless, so it is replaced.
 */
function describe(context: VoiceErrorContext): string {
  const raw = context.body?.error
  const looksLikeHtml = typeof raw === 'string' && /^\s*<(!doctype|html)/i.test(raw)

  if (!raw || looksLikeHtml) {
    if (context.status === 0) return 'Could not reach the platform'
    if (context.status >= 502) return `Platform unavailable (HTTP ${context.status})`
    return `Request failed with HTTP ${context.status}`
  }
  return raw
}
