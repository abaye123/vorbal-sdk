import { authorizationFor, type Transport, type RequestOptions } from './http.js'
import { errorFromResponse, VoiceValidationError } from './errors.js'
import type { VoiceErrorBody } from './errors.js'
import type {
  AppConfiguration,
  ChargeOptions,
  CollectOptions,
  CommandAck,
  CreateRoomOptions,
  DialAck,
  DialOptions,
  DtmfSequenceItem,
  DtmfTerminator,
  IngestTarget,
  ListSessionsQuery,
  ParticipantVolume,
  MessageUuid,
  OperationId,
  PaymentCollectOptions,
  PlaybackSource,
  PlayStream,
  PushMediaFormat,
  PushPlaybackAck,
  RecordingChannels,
  RecordingDirection,
  RecordingOptions,
  RecordingStartAck,
  RecordingUuid,
  RelayMediaFormat,
  RelayOptions,
  RejectReason,
  RoomAudience,
  RoomId,
  RoomParticipant,
  RoomPlaybackVolume,
  RoomStatus,
  RoomSummary,
  RoomVoiceActivityConfig,
  ClientToken,
  ClientTokenId,
  CreateClientTokenOptions,
  CreatedClientToken,
  MessageDocument,
  SendFaxOptions,
  SendMessageOptions,
  UploadedFile,
  SessionDetails,
  SessionUsage,
  SessionRecording,
  SessionSummary,
  SessionUuid,
  SmsMessage,
  VolumeDirection,
} from './types.js'

/** Options accepted by every command that maps onto one HTTP call. */
export interface CommandOptions extends Pick<
  RequestOptions,
  'operationId' | 'idempotencyKey' | 'timeoutMs'
> {}

/**
 * The same options, minus the ability to switch the idempotency key off.
 *
 * Two endpoints - sending a message and charging a card - make
 * `Idempotency-Key` mandatory, and both of them can cost real money if a retry
 * is replayed without one. The transport always generates a key, so the only
 * way to end up without one is to pass `null` deliberately; forbidding that at
 * the type level makes the mistake unrepresentable rather than diagnosable.
 *
 * It is worth being unrepresentable because the platform's diagnosis is wrong:
 * omitting the header answers
 * `400 Idempotency-Key contains invalid characters or exceeds maximum length`,
 * which sends you looking at a key that was never sent.
 */
export interface IdempotentCommandOptions extends Omit<CommandOptions, 'idempotencyKey'> {
  idempotencyKey?: string
}

const cmd = (options?: CommandOptions): RequestOptions => ({ ...options })

/** A bare RFC 4122 v4, with no node prefix in front of it. */
const BARE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A node-prefixed session id, capturing the UUID the platform sometimes reports alone. */
const PREFIXED_UUID = /^.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

// ------------------------------------------------------------------ sessions

export class SessionsResource {
  constructor(private readonly t: Transport) {}

  /**
   * Historical query. A result set above the system ceiling is rejected before
   * `limit` is applied, so narrow with filters rather than a smaller limit.
   *
   * **WebSocket sessions are listed twice, and half of those ids do not work.**
   * Observed on 2026-08-31: five standalone sessions came back as ten rows, one
   * carrying the node-prefixed id the create call returned and reporting
   * `answered`, one carrying the bare UUID with the prefix stripped and
   * reporting `connecting`. Only the prefixed id is addressable - fetching or
   * hanging up the bare one answers `404 Session not found`. It is stable, not
   * a race: the pairs survived a minute of polling every fifteen seconds. It is
   * the same lost-node-prefix defect this library already tolerates in failure
   * webhooks, surfacing in a plain read.
   *
   * So `sessions` is deduplicated: where a bare row is the tail of a prefixed
   * one, only the prefixed row survives, because it is the only one a caller
   * can do anything with, and its state is the accurate one. Left alone, the
   * obvious loop - list, then act on each row - would 404 on every second
   * entry, and counting the rows would report double the calls in progress.
   *
   * Nothing is thrown away silently: the shadow rows are returned as
   * `unaddressable`, so the collapse is visible and you can see the platform's
   * disagreement with itself if you want to. A bare row with no prefixed
   * partner is left in `sessions` untouched, since it is then the only record
   * of that session that exists.
   */
  async list(query: ListSessionsQuery = {}): Promise<ListSessionsResult> {
    const raw = await this.t.request<{ sessions: any[]; has_more: boolean }>(
      'GET',
      this.t.appPath('/sessions'),
      {
        query: {
          limit: query.limit,
          state: query.state,
          caller_id: query.callerId,
          did: query.did,
          created_after: query.createdAfter,
          created_before: query.createdBefore,
        },
      },
    )
    const all = (raw.sessions ?? []).map(toSessionSummary)
    const shadowed = new Set(
      all
        .map((session) => PREFIXED_UUID.exec(session.sessionUuid)?.[1]?.toLowerCase())
        .filter(Boolean) as string[],
    )

    const sessions: SessionSummary[] = []
    const unaddressable: SessionSummary[] = []
    for (const session of all) {
      const isShadow = BARE_UUID.test(session.sessionUuid) && shadowed.has(session.sessionUuid.toLowerCase())
      ;(isShadow ? unaddressable : sessions).push(session)
    }

    return { sessions, unaddressable, hasMore: Boolean(raw.has_more) }
  }

  /**
   * The measured usage of an ended session. Since 2026-11-14.
   *
   * Recorded after the session ends, usually within a minute; until then this
   * throws {@link VoiceUsageNotAvailableError}, which is retryable. Retry with
   * backoff rather than reading its absence as zero, but cap the attempts: an
   * id that never existed answers the same, verified live on 2026-12-09.
   */
  async usage(uuid: SessionUuid): Promise<SessionUsage> {
    const raw = await this.t.request<any>(
      'GET',
      this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/usage`),
    )
    return {
      sessionUuid: raw.session_uuid,
      direction: raw.direction,
      leg: raw.leg,
      outcome: raw.outcome,
      createdAt: raw.created_at,
      answeredAt: raw.answered_at ?? null,
      endedAt: raw.ended_at,
      setupMs: raw.setup_ms,
      connectedMs: raw.connected_ms ?? null,
      usageMs: raw.usage_ms ?? null,
      billable: Boolean(raw.billable),
      ...(raw.not_billable_reason !== undefined ? { notBillableReason: raw.not_billable_reason } : {}),
    }
  }

  async get(uuid: SessionUuid): Promise<SessionDetails> {
    const raw = await this.t.request<any>('GET', this.t.appPath(`/sessions/${encodeURIComponent(uuid)}`))
    // `state` is the documented name; `status` is what this library used to
    // read, and is kept as a fallback in case a deployment still sends it.
    const state = raw.state ?? raw.status
    return {
      sessionUuid: raw.session_uuid,
      state,
      status: state,
      type: raw.type,
      callerId: raw.caller_id ?? null,
      did: raw.did ?? null,
      createdAt: raw.created_at,
    }
  }

  /**
   * Answer an incoming call.
   *
   * Success is signalled by the `session.established` webhook, which replaced
   * `session.answered` on 2026-11-05; a call that is never answered surfaces as
   * `session.ended` with `answered: false`.
   */
  answer(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>('POST', this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/answer`), cmd(options))
      .then(toAck)
  }

  /**
   * Hang up.
   *
   * Admission only: a resolved promise means the platform accepted the request,
   * not that the call is over. Termination is reported by the deferred
   * `session.ended` webhook, and until it arrives the session can still appear
   * in {@link list} - five standalone sessions deleted on 2026-08-31 answered
   * `202 in_progress` and were still listed as `answered` a minute later. Use
   * `Call.hangup()`, which resolves on the terminal event, when you need to
   * know the call has actually ended.
   */
  hangup(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>('DELETE', this.t.appPath(`/sessions/${encodeURIComponent(uuid)}`), cmd(options))
      .then(toAck)
  }

  /**
   * Refuse an inbound call **without answering it**.
   *
   * The difference from `hangup()` is what the caller experiences and what they
   * are billed. Answering and hanging up connects the call: the caller pays for
   * it and hears silence. Rejecting maps `reason` onto a SIP response, so they
   * get a busy tone or a "number not in service" from their own carrier, and no
   * call is ever connected.
   *
   * Only valid before answer. Added 2026-08-30.
   */
  reject(uuid: SessionUuid, reason: RejectReason, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>('POST', this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/reject`), {
        ...cmd(options),
        body: { reason },
      })
      .then(toAck)
  }

  /**
   * Stop an outbound call that is still dialling.
   *
   * The counterpart to {@link reject}: that one refuses a call coming in, this
   * one gives up on one going out before the far end answers. Takes no body.
   * Added 2026-08-30.
   */
  cancel(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>('POST', this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/cancel`), cmd(options))
      .then(toAck)
  }

  /**
   * Place an outbound call. Returns as soon as the dial is admitted; progress
   * arrives through `session.ringing_started`, `session.established` and
   * `session.ended`.
   *
   * Since 2026-10-21 admission says even less than it did: the platform paces
   * call starts per route, so a `202` does not mean the far end is ringing yet.
   * With every eligible route saturated a dial answers `529` with
   * `Retry-After: 1`, which the transport honours. Since 2026-11-30 a `503`
   * means only that routing is briefly unavailable, and a dial no route could
   * ever carry answers `500 internal_error` with a `support_id` to quote.
   *
   * Three shapes: a number from one of your caller IDs, a forward of a live
   * inbound call showing its caller, or a browser identity.
   */
  async dial(options: DialOptions, request?: CommandOptions): Promise<DialAck> {
    const raw = await this.t.request<any>('POST', this.t.appPath('/sessions:dial'), {
      ...cmd(request),
      body: dialBody(options),
    })
    return { sessionUuid: raw.session_uuid, status: raw.status }
  }

  /**
   * Create a standalone WebSocket session: a participant with no phone leg,
   * existing only to bridge audio to your own server.
   *
   * Use this when your server should behave like a caller in its own right,
   * for example an agent that moves between calls without reconnecting. It can
   * join rooms and accepts the ordinary session commands. To attach your server
   * to one existing call instead, create a sidecar relay.
   *
   * Its life is bound to that socket: a normal close ends the session. Since
   * 2026-11-03 an unexpected loss instead starts up to 30 seconds of automatic
   * reconnect attempts, so your server must accept a reconnect and restore its
   * own state. Audio lost meanwhile is not replayed. Since 2026-11-05 the loss
   * is reported as `session.reconnecting` and a recovery as
   * `session.reconnected`, never as a second `session.established`. Wait for
   * `session.ended` before replacing a session.
   *
   * **The reported state does not tell you whether the connection succeeded.**
   * A session created against `wss://example.com/ws`, where no WebSocket server
   * exists at all, reported exactly the same `answered` as one pointed at a
   * working server; verified 2026-08-31, before `connected` took its place on
   * 2026-11-03. Treat the state as optimistic: the evidence of a real
   * connection is the `session.established` webhook with `type: 'websocket'`,
   * which replaced `websocket.connected` on 2026-11-05, and the evidence of
   * failure is `websocket.failed`. A Session whose connection could not start
   * ends right after that, with `hangup_cause: 'failed'`, since 2026-11-11.
   * It also emits `session.created` first, with empty `caller_id` and `did`.
   */
  async connectWebsocket(
    options: StandaloneWebsocketOptions,
    request?: CommandOptions,
  ): Promise<SessionSummary> {
    assertCanonicalWss(options.url)
    const raw = await this.t.request<any>('POST', this.t.appPath('/sessions:connectWebsocket'), {
      ...cmd(request),
      body: {
        type: 'websocket',
        websocket: {
          url: options.url,
          media_format: {
            from_session: {
              encoding: options.mediaFormat.fromSession.encoding,
              sample_rate: options.mediaFormat.fromSession.sampleRate,
            },
            to_session: {
              encoding: options.mediaFormat.toSession.encoding,
              sample_rate: options.mediaFormat.toSession.sampleRate,
            },
          },
          ...(options.connectionHeaders ? { connection_headers: options.connectionHeaders } : {}),
          start_muted: Boolean(options.startMuted),
        },
      },
    })
    return toSessionSummary(raw)
  }
}

/**
 * The wire body of a dial, from whichever of the three shapes was given.
 *
 * Untyped callers are checked for the combinations the platform refuses,
 * because each refusal reads like a malformed body rather than naming the
 * conflict.
 */
function dialBody(options: DialOptions): Record<string, unknown> {
  const loose = options as DialOptions & { trunkId?: unknown; callerIdSessionUuid?: string }
  if (loose.trunkId !== undefined) {
    throw new TypeError('dial(): trunkId is refused with 422 since 2026-11-15; remove it')
  }
  const forwarded = options.forwardedSessionUuid ?? loose.callerIdSessionUuid
  const timing = { ring_timeout_sec: options.ringTimeoutSec, max_duration_sec: options.maxDurationSec }

  if (typeof options.to === 'object') {
    if (options.from !== undefined || forwarded !== undefined) {
      throw new TypeError('dial(): a call to an identity takes no from and no forwarded session')
    }
    return { to: { identity: options.to.identity }, ...timing }
  }
  if (forwarded !== undefined) {
    if (options.forwardedSessionUuid !== undefined && options.from !== undefined) {
      throw new TypeError('dial(): a forwarded call takes its caller ID from the session; leave from off')
    }
    return { to: options.to, forwarded_session_uuid: forwarded, ...timing }
  }
  return { to: options.to, from: options.from, ...timing }
}

export interface ListSessionsResult {
  /** Every session, each under the id the platform will actually accept. */
  sessions: SessionSummary[]
  /**
   * Rows the platform returned under a stripped id that duplicate a session
   * already in `sessions`. Kept so the collapse is inspectable; acting on one
   * of these ids answers 404.
   */
  unaddressable: SessionSummary[]
  hasMore: boolean
}

/**
 * How to open a standalone WebSocket session.
 *
 * This used to be declared as `Omit<RelayOptions, 'url'>`, on the theory that
 * the two endpoints took the same body. They no longer do, and inheriting from
 * a type that describes a route which has answered 404 since 2026-08-25 only
 * hid that. The fields are spelled out here instead, so this type can follow
 * the endpoint it actually describes.
 *
 * On the wire everything below is nested under `websocket`, and the whole body
 * is wrapped as `{type: 'websocket', websocket: {...}}`.
 *
 * Protocol rules the signature cannot express, worth knowing before you write
 * the server:
 *  - Binary frames only, raw audio, no envelope. No JSON, no base64, no
 *    Twilio-style control messages. A text frame that is not a platform
 *    control closes the connection with code 1003.
 *  - A PCM16 message is at most 64 KiB and must contain whole 16-bit samples.
 *  - A mulaw message going `to_session` is at most 32 KiB, so that its PCM16
 *    expansion still fits inside the 64 KiB bound.
 */
export interface StandaloneWebsocketOptions {
  /** `ws://` or `wss://`, any port from 1 to 65535, a non-empty path, no query string. */
  url: string
  /**
   * Chosen per direction and independently: a mixed pair is fine, and
   * `from_session` pcm_s16le at 16 kHz with `to_session` mulaw at 8 kHz was
   * verified accepted on 2026-08-31.
   *
   * The old flat `media_format: {encoding, sample_rate}` is gone and is
   * rejected with `400 The "websocket.media_format.encoding" field is not
   * allowed`. That change was never announced in the changelog; it was found by
   * probing on 2026-08-31.
   */
  mediaFormat: RelayMediaFormat
  /**
   * Headers sent when the platform opens the connection, intended for
   * authenticating yourself to your own server.
   *
   * The platform owns, and rejects, `User-Agent`, `Origin`, `Host`,
   * `Connection`, `Upgrade`, `Sec-WebSocket-*`, `Content-Length`,
   * `Transfer-Encoding`, `Proxy-*`, `Forwarded`, `X-Forwarded-*`, `X-Real-IP`
   * and `CF-Connecting-IP`. They are not validated here on purpose: the list is
   * the platform's to change, and a client library that enforced a stale copy
   * of it would reject headers that work.
   */
  connectionHeaders?: Record<string, string>
  /** Hold the session's audio back until the socket unmutes it. */
  startMuted?: boolean
}

function toSessionSummary(raw: any): SessionSummary {
  return {
    sessionUuid: raw.session_uuid,
    state: raw.state,
    type: raw.type,
    callerId: raw.caller_id ?? null,
    did: raw.did ?? null,
    ...(raw.identity !== undefined ? { identity: raw.identity } : {}),
    createdAt: raw.created_at,
  }
}

function toAck(raw: any): CommandAck {
  const ack: CommandAck = { operationUuid: raw.operation_uuid, status: raw.status }
  if (raw.already_ended) ack.alreadyEnded = true
  return ack
}

/** Shared by session and room playback, which take the same stream body. */
function streamBody(source: PlayStream): Record<string, unknown> {
  return {
    type: 'stream',
    url: source.url,
    ...(source.format !== undefined ? { format: source.format } : {}),
  }
}

// ------------------------------------------------------------------ playback

export class PlaybackResource {
  constructor(private readonly t: Transport) {}

  /**
   * Start playback.
   *
   * An active playback is stopped and replaced automatically, so there is no
   * need to call `stop()` first.
   *
   * Finite sources are fetched and validated before the command is admitted:
   * an unreachable file fails synchronously and emits no webhook.
   */
  async play(uuid: SessionUuid, source: PlaybackSource, options?: CommandOptions): Promise<CommandAck> {
    const body =
      source.type === 'files'
        ? {
            type: 'files',
            urls: source.urls,
            ...(source.offsetMs !== undefined ? { offset_ms: source.offsetMs } : {}),
          }
        : source.type === 'stream'
          ? streamBody(source)
          : { type: 'silence' }

    if (source.type === 'files') {
      if (source.urls.length === 0) throw new TypeError('play(): urls must not be empty')
      if (source.offsetMs !== undefined && source.urls.length > 1) {
        throw new TypeError('play(): offsetMs is only valid with exactly one file')
      }
    }
    return this.t
      .request<any>('POST', this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/playback/play`), {
        ...cmd(options),
        body,
      })
      .then(toAck)
  }

  /**
   * Ask for somewhere to push audio you generate yourself.
   *
   * Splitting this out from {@link play} is not a stylistic choice: `push` is
   * the one playback command whose response carries more than an
   * acknowledgement. It answers with an {@link IngestTarget}, and a caller who
   * threw that away would have started a playback that can never receive any
   * audio. Reach for {@link pushAudio} unless you want to own the upload.
   *
   * `mediaFormat.sampleRate` is sent as an **integer**. The published OpenAPI
   * types it as a string enum here and the gateway rejects the string with
   * `400 The request body is invalid`; verified 2026-08-31.
   */
  async push(
    uuid: SessionUuid,
    mediaFormat: PushMediaFormat,
    options?: CommandOptions,
  ): Promise<PushPlaybackAck> {
    const raw = await this.t.request<any>(
      'POST',
      this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/playback/play`),
      {
        ...cmd(options),
        body: {
          type: 'push',
          media_format: { encoding: mediaFormat.encoding, sample_rate: mediaFormat.sampleRate },
        },
      },
    )
    const ack = toAck(raw) as PushPlaybackAck
    if (!raw.ingest?.url) {
      throw new VoiceValidationError('Push playback was accepted without an ingest target', {
        method: 'POST',
        path: this.t.appPath(`/sessions/${uuid}/playback/play`),
        status: 0,
        body: raw,
      })
    }
    ack.ingest = {
      url: raw.ingest.url,
      method: raw.ingest.method ?? 'POST',
      headers: raw.ingest.headers ?? { 'Content-Type': 'application/octet-stream' },
      expiresAt: raw.ingest.expires_at,
    }
    return ack
  }

  /**
   * Start a push playback and stream the audio into it.
   *
   * Accepts a whole buffer, or anything async-iterable that yields chunks -
   * which includes a Node `Readable`, so an ffmpeg or TTS process can be piped
   * straight in without being buffered first.
   *
   * Exactly one unframed stream is sent and the body is closed at EOF; the
   * platform reads it as a single continuous take. `ingest.expiresAt` bounds
   * when the request may be *opened*, not how long it may run, so a long
   * generation that has already started is safe.
   *
   * **Why `credentials` is here.** The ingest leg is the only request in the
   * whole API that is not JSON, and the shared {@link Transport} serialises
   * every body it is given. Rather than route binary through something that
   * would corrupt it, this method makes its own request - and the ingest target
   * is scoped to the operation, not signed in place of your credentials, so the
   * platform still requires the ordinary `Authorization` header on it. This is
   * the one place in the library where you re-state the pair you gave the
   * client. It goes away the day the transport grows a binary path.
   */
  async pushAudio(
    uuid: SessionUuid,
    audio: PushAudioBody,
    options: PushAudioOptions,
  ): Promise<PushPlaybackAck> {
    const { credentials, mediaFormat, fetch: fetchImpl, signal, ...request } = options
    const ack = await this.push(uuid, mediaFormat, request)
    await uploadPushedAudio(ack.ingest, audio, { credentials, fetch: fetchImpl, signal })
    return ack
  }

  pause(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.#control(uuid, 'pause', options)
  }

  resume(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.#control(uuid, 'resume', options)
  }

  /** Fails with `playback.failed` `{reason: "no_active_playback"}` when nothing is playing. */
  restart(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.#control(uuid, 'restart', options)
  }

  stop(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.#control(uuid, 'stop', options)
  }

  /**
   * Jump forward from the current position.
   *
   * Seeking is relative, not absolute. There is deliberately no `seek(ms)`:
   * the platform treats zero as a one-second forward jump, which is a trap.
   *
   * Only finite playback can be sought. Seeking a hosted `type: 'stream'`
   * answers `400 invalid_request` as of 2026-09-13; before that it was admitted
   * and then quietly did nothing, which is the worse of the two.
   */
  async seekForward(uuid: SessionUuid, ms: number, options?: CommandOptions): Promise<CommandAck> {
    return this.#seek(uuid, Math.abs(assertNonZero(ms)), options)
  }

  /** Rewind from the current position. */
  async seekBack(uuid: SessionUuid, ms: number, options?: CommandOptions): Promise<CommandAck> {
    return this.#seek(uuid, -Math.abs(assertNonZero(ms)), options)
  }

  #seek(uuid: SessionUuid, seekMs: number, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>('POST', this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/playback/seek`), {
        ...cmd(options),
        body: { seek_ms: seekMs },
      })
      .then(toAck)
  }

  #control(uuid: SessionUuid, action: string, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>(
        'POST',
        this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/playback/${action}`),
        cmd(options),
      )
      .then(toAck)
  }
}

function assertNonZero(ms: number): number {
  if (!Number.isFinite(ms) || ms === 0) {
    throw new TypeError('seek: milliseconds must be a non-zero number')
  }
  return ms
}

/**
 * Audio to push: a whole buffer, or chunks as they are produced.
 *
 * A Node `Readable` satisfies the async-iterable arm, which is why there is no
 * separate variant for it and no `node:stream` import in this file.
 */
export type PushAudioBody = Uint8Array | AsyncIterable<Uint8Array>

/** The same pair given to the client. See {@link PlaybackResource.pushAudio}. */
export interface PushCredentials {
  appUuid: string
  apiKey: string
}

export interface PushAudioOptions extends CommandOptions {
  mediaFormat: PushMediaFormat
  credentials: PushCredentials
  /** Swap in for tests or a proxy. Defaults to global `fetch`. */
  fetch?: typeof fetch
  /** Abandons the upload. The playback itself is stopped through `stop()`. */
  signal?: AbortSignal
}

/**
 * Sends raw bytes to an ingest target.
 *
 * Exported separately from {@link PlaybackResource.pushAudio} so that a caller
 * who wants to keep the two halves apart - admit the playback now, produce the
 * audio somewhere else later - can still hand off the target rather than
 * reimplementing the upload rules.
 *
 * A `204` means the whole body was accepted. It does not mean the caller heard
 * anything: playback completion is reported by webhook, as always.
 */
export async function uploadPushedAudio(
  ingest: IngestTarget,
  audio: PushAudioBody,
  options: { credentials: PushCredentials; fetch?: typeof fetch; signal?: AbortSignal },
): Promise<void> {
  const doFetch = options.fetch ?? globalThis.fetch
  const init: Record<string, unknown> = {
    method: ingest.method,
    headers: {
      ...ingest.headers,
      Authorization: ingestAuthorization(ingest.url, options.credentials),
    },
    body: audio instanceof Uint8Array ? audio : toByteStream(audio),
    // Required by Node's fetch whenever the body is a stream, and absent from
    // the standard init type, which is why this object is built loosely.
    duplex: 'half',
  }
  if (options.signal) init.signal = options.signal

  const response = await doFetch(ingest.url, init as Parameters<typeof fetch>[1])

  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as VoiceErrorBody | null
    throw errorFromResponse({
      method: 'POST',
      path: new URL(ingest.url).pathname,
      status: response.status,
      body: payload,
      traceparent: response.headers.get('traceparent'),
      operationId: null,
    })
  }
}

/**
 * The credential an ingest target expects, read off the target itself.
 *
 * Since 2026-12-05 a push started under `/v1/apps/{app_uuid}` returns an
 * `ingest.url` under that path, and those routes take the key alone; the pair
 * is refused there with `400 invalid_authorization_header`. A push started on
 * the legacy routes returns a legacy target, which still takes the pair. Going
 * by the URL rather than by a setting means the upload follows whichever
 * scheme admitted the playback.
 */
function ingestAuthorization(url: string, credentials: PushCredentials): string {
  const style = new URL(url).pathname.startsWith('/v1/apps/') ? 'apps' : 'legacy'
  return authorizationFor(style, credentials.appUuid, credentials.apiKey)
}

/**
 * Adapts chunks onto a web stream, pulling one at a time.
 *
 * Pulling rather than pushing matters for generated audio: it keeps the
 * producer in step with what the socket has actually taken, instead of letting
 * a fast generator build an unbounded buffer in memory.
 */
function toByteStream(chunks: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = chunks[Symbol.asyncIterator]()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next()
      if (next.done) controller.close()
      else controller.enqueue(next.value)
    },
    async cancel(reason) {
      await iterator.return?.(reason)
    },
  })
}

// ---------------------------------------------------------------------- DTMF

/**
 * The values the platform applies when a collection parameter is omitted.
 *
 * Kept here as one named constant rather than scattered `??` literals, because
 * they are the platform's choices and not ours: if it publishes different ones,
 * this is the single place to change.
 */
export const COLLECT_DEFAULTS = {
  minDigits: 1,
  maxDigits: 10,
  firstDigitTimeoutMs: 5000,
  betweenDigitsTimeoutMs: 2000,
  terminators: ['#'],
} satisfies {
  minDigits: number
  maxDigits: number
  firstDigitTimeoutMs: number
  betweenDigitsTimeoutMs: number
  terminators: DtmfTerminator[]
}

/**
 * Refuses a validation pattern the platform refuses, naming the rule.
 *
 * Each of these answers `400` since 2026-12-06 with a message that names the
 * field but not what in it is wrong, and a pattern is usually a constant, so a
 * clear error at the first call is worth the duplication. The 256 limit counts
 * characters, as the platform now does, not UTF-8 bytes.
 */
function assertCollectRegex(regex: string): void {
  const length = [...regex].length
  if (length > 256) throw new TypeError(`collect(): regex must be at most 256 characters, got ${length}`)
  // oxlint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(regex))
    throw new TypeError('collect(): regex must not contain a control character')
  if (/\$[\\']*\{/.test(regex)) {
    throw new TypeError(
      "collect(): regex must not contain '$' followed by '{'; write [$]\\{ to match it literally",
    )
  }
  if (/\\[QE]/.test(regex)) throw new TypeError('collect(): regex must not use a \\Q...\\E quote')
}

/** The platform's own default press length, sent explicitly. */
export const DEFAULT_KEY_DURATION_MS = 250

export class DtmfResource {
  constructor(private readonly t: Transport) {}

  /**
   * Play an optional prompt, then collect digits.
   *
   * The gateway runs exactly one cycle and never retries on its own. Inspect
   * the `status` on `digits.collected` and issue a fresh command if needed.
   * The high-level `call.gather()` does that for you.
   */
  async collect(
    uuid: SessionUuid,
    options: CollectOptions = {},
    request?: CommandOptions,
  ): Promise<CommandAck> {
    if (
      options.minDigits !== undefined &&
      options.maxDigits !== undefined &&
      options.maxDigits < options.minDigits
    ) {
      throw new TypeError('collect(): maxDigits must be greater than or equal to minDigits')
    }
    const body: Record<string, unknown> = {}
    if (options.promptFiles?.length) body.prompt_files = options.promptFiles
    /**
     * Every collection parameter is sent explicitly, using {@link COLLECT_DEFAULTS}
     * when the caller omitted it.
     *
     * The platform announced on 2026-08-23 that it will stop supplying defaults
     * for non-boolean fields, and that an omitted one becomes a `400`. The
     * values below are the ones it applies today, so sending them changes
     * nothing now and keeps working the day the change lands. The alternative
     * is every collection in every integration breaking at once.
     */
    body.min_digits = options.minDigits ?? COLLECT_DEFAULTS.minDigits
    body.max_digits = options.maxDigits ?? COLLECT_DEFAULTS.maxDigits
    body.first_digit_timeout_ms = options.firstDigitTimeoutMs ?? COLLECT_DEFAULTS.firstDigitTimeoutMs
    body.between_digits_timeout_ms = options.betweenDigitsTimeoutMs ?? COLLECT_DEFAULTS.betweenDigitsTimeoutMs
    // An explicit empty array disables terminators, so `?? []` would be wrong:
    // only an absent value may be replaced, never one the caller chose.
    body.terminators = options.terminators ?? COLLECT_DEFAULTS.terminators
    if (options.regex) {
      assertCollectRegex(options.regex)
      body.validation = { regex: options.regex }
    }

    return this.t
      .request<any>('POST', this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/dtmf/collect`), {
        ...cmd(request),
        body,
      })
      .then(toAck)
  }

  /**
   * Since 2026-11-04 this ends the collection at once, without waiting out its
   * timers: `digits.collected` with `status: 'cancelled'` follows within tens of
   * milliseconds, and the next prompt is not held behind it.
   */
  cancelCollect(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>(
        'DELETE',
        this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/dtmf/collect`),
        cmd(options),
      )
      .then(toAck)
  }

  /**
   * Send keypresses to the remote party, for navigating another system's menu.
   * Only one sequence may be active per session, and the call must be answered.
   */
  async send(uuid: SessionUuid, sequence: DtmfSequenceItem[], options?: CommandOptions): Promise<CommandAck> {
    if (!sequence.some((item) => item.type === 'key')) {
      throw new TypeError('send(): the sequence must contain at least one key press')
    }
    const body = {
      sequence: sequence.map((item) =>
        item.type === 'key'
          ? {
              type: 'key',
              digit: item.digit,
              // Explicit for the same reason as the collect parameters above.
              duration_ms: item.durationMs ?? DEFAULT_KEY_DURATION_MS,
            }
          : { type: 'wait', duration_ms: item.durationMs },
      ),
    }
    return this.t
      .request<any>('POST', this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/dtmf/send`), {
        ...cmd(options),
        body,
      })
      .then(toAck)
  }

  cancelSend(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>('DELETE', this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/dtmf/send`), cmd(options))
      .then(toAck)
  }
}

// ----------------------------------------------------------------- recording

/**
 * The values sent for the two fields the platform made mandatory.
 *
 * Kept as one named constant for the same reason as {@link COLLECT_DEFAULTS}:
 * they are not this library's preferences, they are the behaviour the endpoint
 * had before `channels` and `direction` existed - one mixed mono file. Sending
 * them explicitly means an application that upgrades gets the recordings it
 * already had rather than a `400`, and there is one place to change if the
 * platform picks different ones.
 */
export const RECORDING_DEFAULTS = {
  channels: 'mono',
  direction: 'both',
} satisfies { channels: RecordingChannels; direction: RecordingDirection }

/**
 * Session recordings.
 *
 * Reshaped on 2026-08-30, when a recording stopped being a property of the
 * session and became a resource with an id. Every route moved:
 * `recording/start` is now `recordings`, and stop, mask and unmask hang off
 * `recordings/{recording_uuid}`. The old paths are gone and answer 404.
 *
 * The practical consequence is that {@link start} hands back a
 * `recordingUuid` which every later command needs. `Call.record()` closes over
 * it for you; at this level you keep it yourself.
 */
export class RecordingResource {
  constructor(private readonly t: Transport) {}

  /**
   * Begin recording.
   *
   * `recording.became_available` then carries a `mediaUrl` for the whole
   * recording so far and a `liveUrl` for a live tail. Both are signed and
   * expire, by default 24 hours after the event. That field was `pullUrl` until
   * 2026-08-29 and was renamed with no compatibility alias. Since 2026-10-25 a
   * recording allows three concurrent `liveUrl` listeners; a fourth gets HTTP
   * 429 from that URL. `mediaUrl` is unaffected.
   */
  async start(
    uuid: SessionUuid,
    options: RecordingOptions = {},
    request?: CommandOptions,
  ): Promise<RecordingStartAck> {
    if (options.voiceActivity && !options.enableVoiceActivityEvents) {
      throw new TypeError('start(): voiceActivity requires enableVoiceActivityEvents to be true')
    }
    if (options.channels === 'stereo') {
      throw new TypeError("start(): channels 'stereo' was renamed 'dual' on 2026-11-05 and is refused")
    }
    // Documented as refused with 400. Checked here because the gateway checks
    // it only after finding the session (seen live on 2026-12-09), so a test
    // against a missing session cannot show the refusal.
    if (options.channels === 'dual' && options.direction && options.direction !== 'both') {
      throw new TypeError(`start(): channels 'dual' needs direction 'both', not '${options.direction}'`)
    }
    const body: Record<string, unknown> = {
      // Required since 2026-08-30: omitting `channels` answers
      // `400 The "channels" field is required`.
      channels: options.channels ?? RECORDING_DEFAULTS.channels,
      direction: options.direction ?? RECORDING_DEFAULTS.direction,
    }
    if (options.includeGaps !== undefined) body.include_gaps = options.includeGaps
    if (options.startOnlyAfterAnswer !== undefined) {
      body.start_only_after_answer = options.startOnlyAfterAnswer
    }
    if (options.enableVoiceActivityEvents) {
      body.enable_voice_activity_events = true
      const vad = options.voiceActivity ?? { sensitivity: 50, speechDurationMs: 200, silenceDurationMs: 1000 }
      body.voice_activity_config = {
        sensitivity: vad.sensitivity,
        speech_duration_ms: vad.speechDurationMs,
        silence_duration_ms: vad.silenceDurationMs,
      }
    }
    const raw = await this.t.request<any>(
      'POST',
      this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/recordings`),
      {
        ...cmd(request),
        body,
      },
    )
    return { ...toAck(raw), recordingUuid: raw.recording_uuid }
  }

  /**
   * The session's active and stopping recordings. A finished one is not listed:
   * keep the URL from its `recording.ended`.
   */
  async list(uuid: SessionUuid): Promise<SessionRecording[]> {
    const raw = await this.t.request<any>(
      'GET',
      this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/recordings`),
    )
    return (raw.recordings ?? []).map(toSessionRecording)
  }

  /**
   * One recording.
   *
   * The published response schema for this route is the list envelope, which is
   * a copy-paste of the collection route rather than a description of what it
   * returns. Both shapes are unwrapped here so that whichever one the gateway
   * sends, the caller gets a recording.
   */
  async get(uuid: SessionUuid, recordingUuid: RecordingUuid): Promise<SessionRecording> {
    const raw = await this.t.request<any>(
      'GET',
      this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/recordings/${encodeURIComponent(recordingUuid)}`),
    )
    return toSessionRecording(Array.isArray(raw.recordings) ? raw.recordings[0] : raw)
  }

  stop(uuid: SessionUuid, recordingUuid: RecordingUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.#control(uuid, recordingUuid, 'stop', options)
  }

  /**
   * Stop writing audio into the recording without ending it, for example while
   * a card number is read aloud. Requires an active recording, otherwise 409.
   *
   * For card and CVV digits specifically, prefer the payment collection
   * endpoints: they keep the digits out of the audio path altogether rather
   * than relying on this being called in time.
   */
  mask(uuid: SessionUuid, recordingUuid: RecordingUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.#control(uuid, recordingUuid, 'mask', options)
  }

  unmask(uuid: SessionUuid, recordingUuid: RecordingUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.#control(uuid, recordingUuid, 'unmask', options)
  }

  #control(
    uuid: SessionUuid,
    recordingUuid: RecordingUuid,
    action: string,
    options?: CommandOptions,
  ): Promise<CommandAck> {
    return this.t
      .request<any>(
        'POST',
        this.t.appPath(
          `/sessions/${encodeURIComponent(uuid)}/recordings/${encodeURIComponent(recordingUuid)}/${action}`,
        ),
        cmd(options),
      )
      .then(toAck)
  }
}

function toSessionRecording(raw: any): SessionRecording {
  return {
    recordingUuid: raw?.recording_uuid,
    status: raw?.status,
    channels: raw?.channels,
    direction: raw?.direction,
    includeGaps: Boolean(raw?.include_gaps),
    createdAt: raw?.created_at,
  }
}

// --------------------------------------------------------------------- rooms

export class RoomsResource {
  constructor(private readonly t: Transport) {}

  async list(): Promise<{ rooms: RoomSummary[]; hasMore: boolean }> {
    const raw = await this.t.request<any>('GET', this.t.appPath('/rooms'))
    return {
      rooms: (raw.rooms ?? []).map(toRoomSummary),
      hasMore: Boolean(raw.has_more),
    }
  }

  /**
   * Rejected with 403 when the per-app room cap is reached. That is a count
   * cap, not a rate limit, so retrying will not clear it; read
   * `limits.maxRooms` from the app configuration to know what it is.
   *
   * `voiceActivityEvents` can only be chosen here. A room created without it
   * never emits `room.member.voice_activity_changed`, and there is no way to
   * turn it on later.
   */
  async create(
    roomOptions: CreateRoomOptions = {},
    options?: CommandOptions,
  ): Promise<{
    roomId: RoomId
    voiceActivityEvents: boolean
    voiceActivityConfig: RoomVoiceActivityConfig | null
  }> {
    if (roomOptions.voiceActivity && !roomOptions.voiceActivityEvents) {
      throw new TypeError('create(): voiceActivity requires voiceActivityEvents to be true')
    }
    const body: Record<string, unknown> = {}
    if (roomOptions.voiceActivityEvents) body.voice_activity_events = true
    if (roomOptions.voiceActivity) {
      body.voice_activity_config = {
        speech_duration_ms: roomOptions.voiceActivity.speechDurationMs,
        silence_duration_ms: roomOptions.voiceActivity.silenceDurationMs,
      }
    }
    const raw = await this.t.request<any>('POST', this.t.appPath('/rooms'), { ...cmd(options), body })
    return {
      roomId: raw.room_id,
      voiceActivityEvents: Boolean(raw.voice_activity_events),
      voiceActivityConfig: toRoomVoiceActivityConfig(raw.voice_activity_config),
    }
  }

  async get(roomId: RoomId): Promise<RoomStatus> {
    const raw = await this.t.request<any>('GET', this.t.appPath(`/rooms/${encodeURIComponent(roomId)}`))
    return {
      ...toRoomSummary(raw),
      playbackStatus: raw.playback_status,
      playbackUrls: raw.playback_urls ?? [],
      playbackOperationUuid: raw.playback_operation_uuid,
      playbackVolume: raw.playback_volume,
    }
  }

  delete(roomId: RoomId, options?: CommandOptions): Promise<{ roomId: RoomId; status: string }> {
    return this.t
      .request<any>('DELETE', this.t.appPath(`/rooms/${encodeURIComponent(roomId)}`), cmd(options))
      .then((raw) => ({ roomId: raw.room_id, status: raw.status }))
  }

  async listParticipants(roomId: RoomId): Promise<{ participants: RoomParticipant[]; hasMore: boolean }> {
    const raw = await this.t.request<any>(
      'GET',
      this.t.appPath(`/rooms/${encodeURIComponent(roomId)}/participants`),
    )
    return {
      participants: (raw.participants ?? []).map(toRoomParticipant),
      hasMore: Boolean(raw.has_more),
    }
  }

  /** @deprecated Renamed on 2026-09-07. Use {@link RoomsResource.listParticipants}. */
  async listMembers(roomId: RoomId): Promise<{ members: RoomParticipant[]; hasMore: boolean }> {
    const { participants, hasMore } = await this.listParticipants(roomId)
    return { members: participants, hasMore }
  }

  /** Fetch one participant. Useful to read its audience without listing the room. */
  async getParticipant(roomId: RoomId, sessionUuid: SessionUuid): Promise<RoomParticipant> {
    const raw = await this.t.request<any>(
      'GET',
      this.t.appPath(`/rooms/${encodeURIComponent(roomId)}/participants/${encodeURIComponent(sessionUuid)}`),
    )
    return toRoomParticipant({ ...raw, uuid: raw.uuid ?? sessionUuid })
  }

  /** @deprecated Renamed on 2026-09-07. Use {@link RoomsResource.getParticipant}. */
  getMember(roomId: RoomId, sessionUuid: SessionUuid): Promise<RoomParticipant> {
    return this.getParticipant(roomId, sessionUuid)
  }

  /**
   * Add a session to the room. A session already in another room is moved,
   * not rejected. Rejected with 409 `room_full` when the participant cap is
   * reached.
   *
   * `audience` chooses who hears the participant from the start; omitted, the
   * whole room does. A `participants` audience joins as `nobody` and switches
   * once it takes effect, reported by `room.participant.audience_changed`.
   */
  addParticipant(
    roomId: RoomId,
    sessionUuid: SessionUuid,
    participantOptions: AddParticipantOptions = {},
    request?: CommandOptions,
  ): Promise<{ roomId: RoomId; status: string }> {
    const audience = audienceFromOptions(participantOptions)
    if (audience) assertAudience(audience, sessionUuid)
    return this.t
      .request<any>('POST', this.t.appPath(`/rooms/${encodeURIComponent(roomId)}/participants`), {
        ...cmd(request),
        body: { session_uuid: sessionUuid, ...(audience ? { audience } : {}) },
      })
      .then((raw) => ({ roomId: raw.room_id, status: raw.status }))
  }

  /** @deprecated Renamed on 2026-09-07. Use {@link RoomsResource.addParticipant}. */
  addMember(
    roomId: RoomId,
    sessionUuid: SessionUuid,
    memberOptions: AddParticipantOptions = {},
    request?: CommandOptions,
  ): Promise<{ roomId: RoomId; status: string }> {
    return this.addParticipant(roomId, sessionUuid, memberOptions, request)
  }

  removeParticipant(
    roomId: RoomId,
    sessionUuid: SessionUuid,
    options?: CommandOptions,
  ): Promise<{ roomId: RoomId; status: string }> {
    return this.t
      .request<any>(
        'DELETE',
        this.t.appPath(
          `/rooms/${encodeURIComponent(roomId)}/participants/${encodeURIComponent(sessionUuid)}`,
        ),
        cmd(options),
      )
      .then((raw) => ({ roomId: raw.room_id, status: raw.status }))
  }

  /** @deprecated Renamed on 2026-09-07. Use {@link RoomsResource.removeParticipant}. */
  removeMember(
    roomId: RoomId,
    sessionUuid: SessionUuid,
    options?: CommandOptions,
  ): Promise<{ roomId: RoomId; status: string }> {
    return this.removeParticipant(roomId, sessionUuid, options)
  }

  /**
   * Replace who hears a participant. Addressed to the session, not the room.
   *
   * Answers `202` with `status: 'in_progress'` and the room; the change is
   * confirmed by `room.participant.audience_changed`, or for a whisper possibly
   * by `room.participant.audience_change_failed`. Requests apply in the order
   * they are accepted, so the last one wins. Asking for the audience already in
   * effect is accepted and emits **no** event, so do not wait for one
   * unconditionally. `409` only while the participant is still joining.
   *
   * Replaced `room/mute` and `room/unmute` on 2026-11-04; the rate-limit group
   * is now `room/audience`, 15 burst and 10 per second.
   */
  setAudience(
    sessionUuid: SessionUuid,
    audience: RoomAudience,
    options?: CommandOptions,
  ): Promise<{ roomId: RoomId; status: string }> {
    assertAudience(audience, sessionUuid)
    return this.t
      .request<any>('PUT', this.t.appPath(`/sessions/${encodeURIComponent(sessionUuid)}/room/audience`), {
        ...cmd(options),
        body: audience,
      })
      .then((raw) => ({ roomId: raw.room_id, status: raw.status }))
  }

  /**
   * @deprecated The platform removed `room/mute` on 2026-11-04. This now sets
   * the audience to `nobody`, which is what muting meant. Use
   * {@link RoomsResource.setAudience}.
   */
  mute(sessionUuid: SessionUuid, options?: CommandOptions) {
    return this.setAudience(sessionUuid, { type: 'nobody' }, options)
  }

  /**
   * @deprecated The platform removed `room/unmute` on 2026-11-04. This now sets
   * the audience to `everyone`. Use {@link RoomsResource.setAudience}.
   */
  unmute(sessionUuid: SessionUuid, options?: CommandOptions) {
    return this.setAudience(sessionUuid, { type: 'everyone' }, options)
  }

  /**
   * Participant volume is 1 to 9, where 5 is unchanged. Distinct from room
   * playback volume, which is 0 to 200 on a different route.
   *
   * Both arguments are checked here rather than left to the gateway, because
   * both changed recently and both fail in ways that read as something else.
   * `direction` has been renamed twice: `in`/`out` became
   * `from_member`/`to_member` on 2026-08-30, and those became
   * `from_participant`/`to_participant` on 2026-09-07. Passing a retired value
   * from untyped JavaScript gets a 400 that does not say a rename happened. And
   * the published OpenAPI still advertises 0 to 200 for `volume` on this route,
   * so a caller who trusts the spec sends 150 and is told, correctly but
   * confusingly, that the maximum is 9.
   *
   * Since 2026-08-30 the outcome arrives as exactly one terminal webhook:
   * `room.participant.volume_changed` or
   * `room.participant.volume_change_failed`.
   *
   * Sent as a `PATCH` since 2026-11-05, which says what it does: one direction
   * changes and the other is left as it was. A whisper's volume is not set
   * here but in the audience, per recipient.
   */
  setParticipantVolume(
    sessionUuid: SessionUuid,
    volume: ParticipantVolume,
    direction: VolumeDirection = 'both',
    options?: CommandOptions,
  ) {
    const path = this.t.appPath(`/sessions/${sessionUuid}/room/volume`)
    if (!Number.isInteger(volume) || volume < 1 || volume > 9) {
      throw new VoiceValidationError(
        `Participant volume must be an integer between 1 and 9, received ${String(volume)}. ` +
          'The 0-to-200 scale in the published spec belongs to room playback volume, not to this route.',
        { method: 'PATCH', path, status: 0, body: null },
      )
    }
    if (direction !== 'both' && direction !== 'from_participant' && direction !== 'to_participant') {
      throw new VoiceValidationError(
        `Volume direction must be one of to_participant, from_participant, both, received ${String(direction)}. ` +
          "This field has been renamed twice: 'in'/'out' became 'from_member'/'to_member' on 2026-08-30, " +
          "and those became 'from_participant'/'to_participant' on 2026-09-07.",
        { method: 'PATCH', path, status: 0, body: null },
      )
    }
    // A PATCH since 2026-11-05: the POST answers `405 Method Not Allowed`.
    return this.t.request<any>(
      'PATCH',
      this.t.appPath(`/sessions/${encodeURIComponent(sessionUuid)}/room/volume`),
      {
        ...cmd(options),
        body: { volume, direction },
      },
    )
  }

  /** @deprecated Renamed on 2026-09-07. Use {@link RoomsResource.setParticipantVolume}. */
  setMemberVolume(
    sessionUuid: SessionUuid,
    volume: ParticipantVolume,
    direction: VolumeDirection = 'both',
    options?: CommandOptions,
  ) {
    return this.setParticipantVolume(sessionUuid, volume, direction, options)
  }

  // ------------------------------------------------------------ room playback

  /**
   * Plays each request once. `loop` was removed on 2026-11-02: to repeat, send a
   * new request when `room.playback.ended` arrives with `reason: 'completed'`.
   */
  async playbackPlay(
    roomId: RoomId,
    source: PlaybackSource & { type: 'files' | 'stream' },
    options?: CommandOptions,
  ): Promise<CommandAck> {
    assertNoLoop(source)
    const body =
      source.type === 'files'
        ? {
            type: 'files',
            urls: source.urls,
            ...(source.offsetMs !== undefined ? { offset_ms: source.offsetMs } : {}),
          }
        : streamBody(source)
    return this.t
      .request<any>('POST', this.t.appPath(`/rooms/${encodeURIComponent(roomId)}/playback/play`), {
        ...cmd(options),
        body,
      })
      .then(toAck)
  }

  playbackPause(roomId: RoomId, options?: CommandOptions) {
    return this.#roomControl(roomId, 'pause', options)
  }
  playbackResume(roomId: RoomId, options?: CommandOptions) {
    return this.#roomControl(roomId, 'resume', options)
  }
  playbackStop(roomId: RoomId, options?: CommandOptions) {
    return this.#roomControl(roomId, 'stop', options)
  }

  async playbackSeekForward(roomId: RoomId, ms: number, options?: CommandOptions) {
    return this.#roomSeek(roomId, Math.abs(assertNonZero(ms)), options)
  }
  async playbackSeekBack(roomId: RoomId, ms: number, options?: CommandOptions) {
    return this.#roomSeek(roomId, -Math.abs(assertNonZero(ms)), options)
  }

  /** Room playback volume is 0 to 200, where 100 is unchanged. */
  async setPlaybackVolume(
    roomId: RoomId,
    volume: RoomPlaybackVolume,
    options?: CommandOptions,
  ): Promise<CommandAck> {
    if (!Number.isInteger(volume) || volume < 0 || volume > 200) {
      throw new VoiceValidationError('Room playback volume must be an integer between 0 and 200', {
        method: 'POST',
        path: this.t.appPath(`/rooms/${roomId}/playback/volume`),
        status: 0,
        body: null,
      })
    }
    return this.t
      .request<any>('POST', this.t.appPath(`/rooms/${encodeURIComponent(roomId)}/playback/volume`), {
        ...cmd(options),
        body: { volume },
      })
      .then(toAck)
  }

  /** Records the room mix. Start and stop share one rate-limit bucket. */
  startRecording(roomId: RoomId, options?: CommandOptions) {
    return this.t.request<any>(
      'POST',
      this.t.appPath(`/rooms/${encodeURIComponent(roomId)}/playback/record`),
      cmd(options),
    )
  }

  stopRecording(roomId: RoomId, options?: CommandOptions) {
    return this.t.request<any>(
      'POST',
      this.t.appPath(`/rooms/${encodeURIComponent(roomId)}/playback/record/stop`),
      cmd(options),
    )
  }

  #roomSeek(roomId: RoomId, seekMs: number, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>('POST', this.t.appPath(`/rooms/${encodeURIComponent(roomId)}/playback/seek`), {
        ...cmd(options),
        body: { seek_ms: seekMs },
      })
      .then(toAck)
  }

  #roomControl(roomId: RoomId, action: string, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>(
        'POST',
        this.t.appPath(`/rooms/${encodeURIComponent(roomId)}/playback/${action}`),
        cmd(options),
      )
      .then(toAck)
  }
}

/** Options for adding a participant. */
export interface AddParticipantOptions {
  /** Who hears the participant. Omit for the whole room, the platform's default. */
  audience?: RoomAudience
  /**
   * `true` is `audience: {type: 'nobody'}`, `false` is `{type: 'everyone'}`.
   * Sending `muted` itself has been refused since 2026-11-04, so it is
   * translated rather than passed on.
   *
   * @deprecated Use `audience`.
   */
  muted?: boolean
}

function audienceFromOptions(options: AddParticipantOptions): RoomAudience | undefined {
  if (options.audience && options.muted !== undefined) {
    throw new TypeError('addParticipant(): pass audience or the deprecated muted, not both')
  }
  if (options.audience) return options.audience
  if (options.muted === undefined) return undefined
  return { type: options.muted ? 'nobody' : 'everyone' }
}

/**
 * Refuses an audience the platform refuses, naming the rule.
 *
 * The platform answers each of these with `400 invalid_request`. They are
 * checked here because a whisper list is usually assembled at runtime, and the
 * reason is worth more than the status. A listed Session that is not in the
 * room is deliberately not checked: the platform accepts it and drops it.
 */
function assertAudience(audience: RoomAudience, sessionUuid: SessionUuid): void {
  if (audience.type === 'everyone' || audience.type === 'nobody') return
  if (audience.type !== 'participants') {
    throw new TypeError(
      `Audience type must be everyone, nobody or participants, received ${String((audience as { type?: unknown }).type)}`,
    )
  }
  const list = audience.participants ?? []
  if (list.length === 0) {
    throw new TypeError('A participants audience must list at least one participant; use nobody for silence')
  }
  const seen = new Set<string>()
  for (const recipient of list) {
    if (recipient.uuid === sessionUuid) {
      throw new TypeError('A participants audience cannot list the participant itself')
    }
    if (seen.has(recipient.uuid)) {
      throw new TypeError(`A participants audience lists ${recipient.uuid} twice`)
    }
    seen.add(recipient.uuid)
    const volume = recipient.volume
    if (volume !== undefined && (!Number.isInteger(volume) || volume < 1 || volume > 9)) {
      throw new TypeError(`A whisper volume must be an integer between 1 and 9, received ${String(volume)}`)
    }
  }
}

function toRoomSummary(raw: any): RoomSummary {
  return {
    roomId: raw.room_id,
    participantCount: raw.participant_count,
    createdAt: raw.created_at,
    voiceActivityEvents: Boolean(raw.voice_activity_events),
    voiceActivityConfig: toRoomVoiceActivityConfig(raw.voice_activity_config),
  }
}

function toRoomVoiceActivityConfig(raw: any): RoomVoiceActivityConfig | null {
  if (!raw) return null
  return { speechDurationMs: raw.speech_duration_ms, silenceDurationMs: raw.silence_duration_ms }
}

function toRoomParticipant(raw: any): RoomParticipant {
  // A participant listed before 2026-11-04 only had `muted`; read either.
  const audience: RoomAudience = raw.audience ?? { type: raw.muted ? 'nobody' : 'everyone' }
  return { uuid: raw.uuid, audience, status: raw.status ?? null, muted: audience.type !== 'everyone' }
}

/**
 * Refuses `loop: true` from callers the types did not reach. Dropping it quietly
 * would turn hold music into one pass and then silence.
 */
export function assertNoLoop(options: object): void {
  if ('loop' in options && options.loop) {
    throw new TypeError(
      "Room playback stopped looping on 2026-11-02. Send a new play request when room.playback.ended arrives with reason 'completed'.",
    )
  }
}

// ------------------------------------------------------------ websocket relay

/**
 * The sidecar relay: a live audio connection alongside an existing call.
 *
 * **Every route in this class currently answers `404 No route matches this
 * path`**, verified against the live API on 2026-08-25. All seven were removed
 * from the published OpenAPI between 2026-08-23 and 2026-08-25, with no
 * changelog entry, while the prose documentation still describes them in full.
 * They have not moved: `/api/v1/...`, `websocket_relay`, `/relay` and a
 * `:attachWebsocket` verb form were all probed and none exists.
 *
 * The methods are kept, and kept working, because the removal looks like a
 * deployment regression rather than a decision: nothing announced it and the
 * documentation was not updated. Deleting them would turn a platform outage
 * into a breaking change in this library, and would have to be reverted when
 * the routes come back.
 *
 * Failures surface as {@link VoiceRouteNotFoundError}, which is distinguishable
 * from an expired session, so a caller can tell "this feature is gone" from
 * "this call is over" and stop retrying.
 *
 * Until then the standalone session, {@link SessionsResource.connectWebsocket},
 * is unaffected. To carry audio for a live call, put that call and a standalone
 * WebSocket session in a room.
 */
export class RelayResource {
  constructor(private readonly t: Transport) {}

  /**
   * Attach a sidecar relay to an existing call.
   *
   * One relay per session: creating a second returns 409. While a relay is
   * attached you cannot play a file into the same session; put the call and a
   * standalone WebSocket session in a room and use room playback instead.
   *
   * Withdrawn from the deployment as of 2026-08-25; see {@link RelayResource}.
   */
  async create(uuid: SessionUuid, options: RelayOptions, request?: CommandOptions): Promise<CommandAck> {
    assertCanonicalWss(options.url)
    return this.t
      .request<any>('POST', this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/websocket-relay`), {
        ...cmd(request),
        body: {
          url: options.url,
          media_format: {
            from_session: {
              encoding: options.mediaFormat.fromSession.encoding,
              sample_rate: options.mediaFormat.fromSession.sampleRate,
            },
            to_session: {
              encoding: options.mediaFormat.toSession.encoding,
              sample_rate: options.mediaFormat.toSession.sampleRate,
            },
          },
          ...(options.connectionHeaders ? { connection_headers: options.connectionHeaders } : {}),
          start_muted: Boolean(options.startMuted),
        },
      })
      .then(toAck)
  }

  delete(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>(
        'DELETE',
        this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/websocket-relay`),
        cmd(options),
      )
      .then(toAck)
  }

  /** Discard audio you have already sent but that has not played yet. */
  flush(uuid: SessionUuid, options?: CommandOptions) {
    return this.#control(uuid, 'flush', options)
  }
  mute(uuid: SessionUuid, options?: CommandOptions) {
    return this.#control(uuid, 'mute', options)
  }
  unmute(uuid: SessionUuid, options?: CommandOptions) {
    return this.#control(uuid, 'unmute', options)
  }
  pause(uuid: SessionUuid, options?: CommandOptions) {
    return this.#control(uuid, 'pause', options)
  }
  resume(uuid: SessionUuid, options?: CommandOptions) {
    return this.#control(uuid, 'resume', options)
  }

  #control(uuid: SessionUuid, action: string, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>(
        'POST',
        this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/websocket-relay/${action}`),
        cmd(options),
      )
      .then(toAck)
  }
}

/**
 * Rejects a relay URL the gateway is going to reject anyway.
 *
 * Two rules survive: the scheme must be `ws:` or `wss:`, and the path must be
 * non-empty. There must also be no query string; per-connection data belongs in
 * `connectionHeaders`.
 *
 * The port is deliberately **not** constrained. Until 2026-08-23 only the
 * scheme's default was allowed and it had to be written out, so this function
 * enforced that. Any TCP port from 1 to 65535 is now accepted, and a client
 * library that still insisted on 443 would reject working URLs - the worst
 * thing a validator can do. The lesson is worth keeping: check only what the
 * platform actually refuses, because every extra rule here is one that can rot.
 *
 * `ws://` was added on 2026-08-21, alongside `http://` for webhook delivery,
 * and plaintext no longer needs an operator flag. It is accepted because the
 * platform accepts it, but `wss://` remains the right choice across any network
 * you do not control: the relay carries live call audio.
 */
function assertCanonicalWss(url: string): void {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new TypeError(`Relay URL is not a valid URL: ${url}`)
  }

  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    throw new TypeError(`Relay URL must use the wss:// or ws:// scheme, received ${parsed.protocol}//`)
  }
  if (parsed.search) {
    throw new TypeError('Relay URL must not carry a query string; use connectionHeaders instead')
  }
  if (!parsed.pathname || parsed.pathname === '/') {
    throw new TypeError('Relay URL must include a path, as wss://host/path')
  }
}

// --------------------------------------------------------------------- SMS

/**
 * Outbound SMS.
 *
 * Sending requires an entry in the app's `smsIdentities`, which is provisioning
 * state rather than anything a client can arrange: an app with none gets a 403
 * on every send however well-formed the request is. Read
 * {@link AppResource.get} first if you want to fail early with a clear reason.
 */
export class MessagesResource {
  constructor(private readonly t: Transport) {}

  /**
   * Queue a message.
   *
   * `from` must be one of the app's `smsIdentities`; anything else answers
   * `403 SMS identity is not permitted for this application`, which surfaces
   * here as a {@link VoiceForbiddenError}. That list is provisioning state, so
   * an app with none cannot send at all no matter what it passes.
   *
   * `Idempotency-Key` is required by this endpoint rather than optional, which
   * is why {@link IdempotentCommandOptions} does not let you switch it off. The
   * transport supplies one for every mutation, so there is nothing to do.
   *
   * The response only confirms that the provider queued the message, and
   * acceptance emits no webhook. Later progress arrives as `message.sent` and
   * `message.delivery_status`, either of which may be skipped.
   *
   * Since 2026-11-04 that progress depends on a configured delivery-report
   * integration. Without a final report a message stays `queued`/`pending`
   * until monitoring closes it as `unknown` after 72 hours. `unknown` is not a
   * failure, so do not resend on it.
   *
   * Each message consumes {@link smsQuotaUnits} of the monthly quota. Once that
   * cannot cover the whole message, the send fails with
   * `VoiceQuotaExceededError` and nothing is submitted or counted.
   */
  async send(message: SendMessageOptions, options?: IdempotentCommandOptions): Promise<SmsMessage> {
    const body =
      message.channel === 'fax'
        ? {
            channel: 'fax',
            from: message.from,
            to: message.to,
            content: { type: 'document', file_uuid: message.fileUuid },
          }
        : {
            channel: 'sms',
            from: message.from,
            to: message.to,
            content: { type: 'text', text: message.text },
          }
    const raw = await this.t.request<any>('POST', this.t.appPath('/messages'), { ...cmd(options), body })
    // The 202 carries no from, to or content: fill them from the request.
    return { from: message.from, to: message.to, ...stripUndefined(toSmsMessage(raw)) }
  }

  /**
   * Send a PDF as a fax: a shorthand for `send({ channel: 'fax', ... })`.
   *
   * Faxes to one number go out one at a time, so a fax can stay `queued`
   * behind others. `message.sending` fires when its first page starts,
   * `message.progress` as more pages arrive, and `message.delivery_status`
   * last; a fax never has `message.sent`.
   */
  sendFax(fax: Omit<SendFaxOptions, 'channel'>, options?: IdempotentCommandOptions): Promise<SmsMessage> {
    return this.send({ channel: 'fax', ...fax }, options)
  }

  /** The latest known state. The right way to reconcile after a missed webhook. */
  async get(messageUuid: MessageUuid): Promise<SmsMessage> {
    const raw = await this.t.request<any>(
      'GET',
      this.t.appPath(`/messages/${encodeURIComponent(messageUuid)}`),
    )
    return toSmsMessage(raw)
  }

  /**
   * One page of retained messages, newest first.
   *
   * Paginated since 2026-11-28: up to `pageSize` messages (1 to 200, default
   * 50), with `nextPageToken` when more may remain. A page can be short or
   * even empty with more to come, so stop only when there is no token.
   */
  async listPage(page: { pageSize?: number; pageToken?: string } = {}): Promise<MessagePage> {
    const raw = await this.t.request<any>('GET', this.t.appPath('/messages'), {
      query: { page_size: page.pageSize, page_token: page.pageToken },
    })
    return { messages: (raw.messages ?? []).map(toSmsMessage), nextPageToken: raw.next_page_token ?? null }
  }

  /** Every retained message, newest first, fetched a page at a time as you iterate. */
  async *iterate(page: { pageSize?: number } = {}): AsyncGenerator<SmsMessage> {
    let pageToken: string | undefined
    do {
      const result = await this.listPage({ ...page, ...(pageToken ? { pageToken } : {}) })
      yield* result.messages
      pageToken = result.nextPageToken ?? undefined
    } while (pageToken)
  }

  /**
   * Every retained message, newest first.
   *
   * Until 2026-11-28 one request returned them all, or `413` when there were
   * too many. The list is paginated now, so this follows every page to keep
   * that meaning; use {@link listPage} or {@link iterate} for a large history.
   */
  async list(): Promise<SmsMessage[]> {
    const all: SmsMessage[] = []
    for await (const message of this.iterate({ pageSize: 200 })) all.push(message)
    return all
  }
}

/** One page of {@link MessagesResource.listPage}. */
export interface MessagePage {
  messages: SmsMessage[]
  /** Pass unchanged as `pageToken` for the next page; null on the last. */
  nextPageToken: string | null
}

/**
 * How many units of `limits.monthlyMessages` one message consumes.
 *
 * One unit per 70 characters or part thereof, counting Unicode code points
 * for every alphabet, so Hebrew costs the same as Latin and an emoji counts
 * once. 70 characters cost one unit, 71 cost two, 1,600 cost 23. This is the
 * platform's accounting since 2026-10-18, not the carrier's segmentation, so
 * it says nothing about how many SMS the recipient's phone receives.
 */
export function smsQuotaUnits(text: string): number {
  return Math.ceil([...text].length / 70)
}

function toSmsMessage(raw: any): SmsMessage {
  const content = raw.content
  return {
    messageUuid: raw.message_uuid,
    channel: raw.channel,
    direction: raw.direction,
    from: raw.from,
    to: raw.to,
    text: content?.type === 'document' ? undefined : content?.text,
    document: content?.type === 'document' ? toMessageDocument(content) : undefined,
    pages: raw.pages,
    pagesDelivered: raw.pages_delivered,
    sendingStatus: raw.sending_status,
    deliveryStatus: raw.delivery_status,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  }
}

function toMessageDocument(raw: any): MessageDocument {
  return {
    fileUuid: raw.file_uuid,
    ...(raw.media_url !== undefined ? { mediaUrl: raw.media_url } : {}),
    ...(raw.expires_at !== undefined ? { expiresAt: raw.expires_at } : {}),
  }
}

function stripUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T
}

const CLIENT_IDENTITY = /^[a-z0-9._-]{1,64}$/

/**
 * Browser calling: tokens a browser uses to connect as an `identity` over SIP
 * over WebSocket, place calls and be dialled. Since 2026-11-05, and only once
 * support has approved browser calling for the application.
 *
 * Each call a browser makes or takes is an ordinary Session of type `webrtc`.
 * An identity may hold two live tokens, which is what lets a token be rotated
 * without dropping the user: create the new one, switch the client to it, then
 * revoke the old. A newer token that connects replaces the device on the older
 * one.
 */
export class ClientTokensResource {
  constructor(private readonly t: Transport) {}

  /**
   * Create a token. `409` when the identity already holds two live tokens.
   * Call this from your server only, and send the result to that user's
   * browser.
   */
  async create(
    options: CreateClientTokenOptions,
    request?: IdempotentCommandOptions,
  ): Promise<CreatedClientToken> {
    if (!CLIENT_IDENTITY.test(options.identity)) {
      throw new TypeError('clientTokens.create(): identity must be 1 to 64 of a-z, 0-9, ".", "_" or "-"')
    }
    const raw = await this.t.request<any>('POST', this.t.appPath('/client_tokens'), {
      ...cmd(request),
      body: {
        identity: options.identity,
        ...(options.ttlSeconds !== undefined ? { ttl_seconds: options.ttlSeconds } : {}),
      },
    })
    return {
      clientTokenId: raw.client_token_id,
      identity: raw.identity,
      protocol: raw.protocol,
      wsUrl: raw.ws_url,
      sipUri: raw.sip_uri,
      username: raw.username,
      password: raw.password,
      iceServers: raw.ice_servers ?? [],
      createdAt: raw.created_at,
      expiresAt: raw.expires_at,
    }
  }

  /** The application's live tokens, optionally of one identity. */
  async list(filter: { identity?: string } = {}): Promise<ClientToken[]> {
    const raw = await this.t.request<any>('GET', this.t.appPath('/client_tokens'), {
      query: { identity: filter.identity },
    })
    return (raw.client_tokens ?? []).map(toClientToken)
  }

  async get(clientTokenId: ClientTokenId): Promise<ClientToken> {
    const raw = await this.t.request<any>(
      'GET',
      this.t.appPath(`/client_tokens/${encodeURIComponent(clientTokenId)}`),
    )
    return toClientToken(raw)
  }

  /**
   * Stop a token from authenticating new connections. A call already in
   * progress on it continues: end it with `sessions.hangup()` if it must stop.
   */
  async revoke(clientTokenId: ClientTokenId, request?: CommandOptions): Promise<void> {
    await this.t.request(
      'DELETE',
      this.t.appPath(`/client_tokens/${encodeURIComponent(clientTokenId)}`),
      cmd(request),
    )
  }
}

function toClientToken(raw: any): ClientToken {
  return {
    clientTokenId: raw.client_token_id,
    identity: raw.identity,
    registered: Boolean(raw.registered),
    lastUsedAt: raw.last_used_at ?? null,
    createdAt: raw.created_at,
    expiresAt: raw.expires_at,
  }
}

/** What {@link FilesResource.upload} accepts: the PDF bytes. */
export type FileBody = Blob | ArrayBuffer | Uint8Array

/**
 * Short-lived PDF uploads, to send as faxes. Since 2026-11-18.
 *
 * Fax must be enabled for the application, and the key needs the `fax`
 * permission.
 */
export class FilesResource {
  constructor(private readonly t: Transport) {}

  /**
   * Store a PDF of at most 25 MB and return its `fileUuid`.
   *
   * The `201` confirms a PDF was stored, not that it can be faxed. Uploads
   * take no idempotency key, so a retry after a lost response may store a
   * second copy; the copy is harmless and expires on its own.
   */
  async upload(pdf: FileBody, options: { filename?: string } = {}): Promise<UploadedFile> {
    const blob = pdf instanceof Blob ? pdf : new Blob([pdf as ArrayBuffer], { type: 'application/pdf' })
    const form = new FormData()
    form.append('file', blob, options.filename ?? 'document.pdf')
    const raw = await this.t.request<any>('POST', this.t.appPath('/files'), {
      form,
      idempotencyKey: null,
      operationId: null,
    })
    return {
      fileUuid: raw.file_uuid,
      mediaType: raw.media_type,
      sizeBytes: raw.size_bytes,
      expiresAt: raw.expires_at,
    }
  }
}

// ----------------------------------------------------------------- payments

const MAX_PAYMENT_PROMPT_FILES = 4

/**
 * Card payments taken from the caller's keypad.
 *
 * **This class never handles card data.** The digits are collected inside the
 * platform's trusted path and are never sent to your server, never returned by
 * any method here, and never placed in a path or query string. What comes back
 * is an opaque `card_...`/`cvv_...` reference plus safe display values such as
 * the last four digits. Nothing in this library logs a request body, and there
 * is deliberately no method that would accept a PAN, an expiry read from a
 * caller, or a CVV: if you find yourself holding those, the flow has gone
 * wrong.
 *
 * The rules that matter and are invisible from the signatures:
 *  - A charge's first provider attempt **atomically consumes** both references.
 *    They are single-use: a second charge needs a fresh collection of each.
 *  - An unused reference expires no later than an hour after collection, and
 *    usually sooner, when the session is cleaned up.
 *  - A charge is only possible while the session is still connected, and an
 *    accepted charge always reports a terminal outcome even if the session ends
 *    first. Deduplicate `payment.charge.completed` by `operation_uuid`.
 *  - Secure collection and room participation are mutually exclusive: starting a
 *    collection for a session that is in a room answers 409.
 *
 * Added 2026-08-31.
 */
export class PaymentsResource {
  /**
   * Prompt files a single payment collection will accept.
   *
   * Was 128 until 2026-09-02. DTMF collection was not narrowed with it and
   * still takes more, so this is a payments-specific limit rather than a
   * platform-wide one.
   */
  static readonly MAX_PROMPT_FILES = MAX_PAYMENT_PROMPT_FILES

  constructor(private readonly t: Transport) {}

  /**
   * Collect a card number: 12 to 19 digits, Luhn-checked inside the platform.
   *
   * A rejection is reported as a sanitised outcome such as
   * `reason: "luhn_check_failed"` on `payment.card.collected`, without the
   * digits that failed. Fails with 409 if the session is a room member.
   */
  collectCard(
    uuid: SessionUuid,
    options: PaymentCollectOptions,
    request?: CommandOptions,
  ): Promise<CommandAck> {
    return this.#collect(uuid, 'card', options, request)
  }

  /** Collect a CVV: exactly three digits. Fails with 409 if the session is a room member. */
  collectCvv(
    uuid: SessionUuid,
    options: PaymentCollectOptions,
    request?: CommandOptions,
  ): Promise<CommandAck> {
    return this.#collect(uuid, 'cvv', options, request)
  }

  // `async` so that the length check below rejects rather than throwing
  // synchronously, which is what every other command in this class does.
  async #collect(
    uuid: SessionUuid,
    kind: 'card' | 'cvv',
    options: PaymentCollectOptions,
    request?: CommandOptions,
  ): Promise<CommandAck> {
    const body: Record<string, unknown> = {
      first_digit_timeout_ms: options.firstDigitTimeoutMs,
      between_digits_timeout_ms: options.betweenDigitsTimeoutMs,
      terminators: options.terminators,
    }
    if (options.promptFiles?.length) {
      // The cap fell from 128 to 4 on 2026-09-02. The platform's own answer is
      // `The "prompt_files" field is invalid`, which does not say what is wrong
      // with it, so the number is named here instead.
      if (options.promptFiles.length > MAX_PAYMENT_PROMPT_FILES) {
        throw new RangeError(
          `A payment collection accepts at most ${MAX_PAYMENT_PROMPT_FILES} prompt files, got ${options.promptFiles.length}`,
        )
      }
      body.prompt_files = options.promptFiles
    }
    return this.t
      .request<any>('POST', this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/payment/${kind}/collect`), {
        ...cmd(request),
        body,
      })
      .then(toAck)
  }

  /**
   * Charge a collected card.
   *
   * **This call is never retried automatically, and that is deliberate.** The
   * transport retries a timeout or a 5xx like any other request; here that
   * would be wrong. A charge that times out is reported as `indeterminate` with
   * `retryable: false` precisely because the first provider attempt may already
   * have consumed the references and taken the money - so a transparent retry
   * could charge the caller twice, or fail confusingly against references that
   * no longer exist. `maxRetries: 0` is forced below for that reason. If a
   * charge times out, resolve it from the `payment.charge.completed` webhook
   * rather than by sending it again.
   *
   * `Idempotency-Key` is always sent, and {@link IdempotentCommandOptions} does
   * not let you switch it off. The platform stopped marking the header required
   * on 2026-09-02 and now accepts a charge without one - this library did not
   * follow, because the key is what stops a retried network failure from
   * charging somebody twice, and an endpoint that moves money is the last place
   * to take a guarantee away. Note that new keys now draw on an
   * application-wide allocation budget: a burst of high-cardinality keys can
   * answer `429` with `Retry-After`, which the transport already honours.
   *
   * `amount` is in **major currency units** - shekels for `ils`, so `18` is
   * eighteen shekels - and is checked here for being positive with at most two
   * decimal places, which is what the gateway enforces (`multipleOf: 0.01`,
   * `exclusiveMinimum: 0`).
   *
   * That was wrong here until 2026-09-07. This library documented the field as
   * the currency's smallest unit and required a whole number, which would have
   * told a caller to send `1800` for an eighteen shekel charge - a hundredfold
   * overcharge that nothing downstream would have caught, since `1800` is a
   * perfectly valid amount. It also rejected `18.50`, which the platform
   * accepts. See the changelog entry for 2026-09-07.
   *
   * An unassigned `terminalNumber` answers 403, although the endpoint's own
   * description currently contradicts that.
   */
  async charge(
    uuid: SessionUuid,
    charge: ChargeOptions,
    options?: IdempotentCommandOptions,
  ): Promise<CommandAck> {
    // Compared in integer minor units: 18.55 * 100 is 1854.9999999999998 in
    // binary floating point, so a bare modulo would reject a legal amount.
    const minorUnits = Math.round(charge.amount * 100)
    if (!(charge.amount > 0) || Math.abs(minorUnits - charge.amount * 100) > 1e-9) {
      throw new RangeError(
        `A charge amount must be greater than zero with at most two decimal places, got ${charge.amount}. ` +
          'It is in major units: 18 means eighteen shekels, not eighteen agorot.',
      )
    }
    return this.t
      .request<any>('POST', this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/payment/charges`), {
        ...cmd(options),
        maxRetries: 0,
        body: {
          card_uuid: charge.cardUuid,
          cvv_uuid: charge.cvvUuid,
          exp_month: charge.expMonth,
          exp_year: charge.expYear,
          amount: charge.amount,
          currency: charge.currency,
          provider: charge.provider,
          terminal_number: charge.terminalNumber,
          category: charge.category,
          customer_name: charge.customerName,
          customer_address: charge.customerAddress,
          ...(charge.customerEmail !== undefined ? { customer_email: charge.customerEmail } : {}),
          ...(charge.customerPhone !== undefined ? { customer_phone: charge.customerPhone } : {}),
          ...(charge.note !== undefined ? { note: charge.note } : {}),
        },
      })
      .then(toAck)
  }

  /**
   * Abandon a collection that is still running.
   *
   * Added 2026-09-07, and undocumented: it appears in the OpenAPI with no
   * changelog entry. Without it a collection could only be ended by the caller
   * hanging up or by its own timeout, which matters because an active
   * collection holds the session's media controls and blocks new recordings.
   *
   * Takes no `Idempotency-Key`: the platform does not offer one on this route.
   */
  cancelCardCollection(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.#cancel(uuid, 'card', options)
  }

  /** Abandon a running CVV collection. See {@link PaymentsResource.cancelCardCollection}. */
  cancelCvvCollection(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.#cancel(uuid, 'cvv', options)
  }

  #cancel(uuid: SessionUuid, kind: 'card' | 'cvv', options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>(
        'DELETE',
        this.t.appPath(`/sessions/${encodeURIComponent(uuid)}/payment/${kind}/collect`),
        {
          ...cmd(options),
          idempotencyKey: null,
        },
      )
      .then(toAck)
  }
}

// ------------------------------------------------------------ app configuration

/**
 * The application's own configuration.
 *
 * Replaces `WebhookConfigResource`. On 2026-08-27 `GET /api/v1/app/webhook`
 * became `GET /api/v1/app` and `PUT` became `PATCH`, and the document grew from
 * a single URL into everything the platform will tell an app about itself:
 * which numbers it can receive on, which caller IDs and SMS identities it may
 * present, which events it has blocked and what its room limits are. A resource
 * named after the webhook field would now be describing one field of seven.
 *
 * The old path is gone and answers 404, verified 2026-08-31.
 */
export class AppResource {
  constructor(private readonly t: Transport) {}

  async get(): Promise<AppConfiguration> {
    const raw = await this.t.request<any>('GET', this.t.appPath(''))
    return {
      appUuid: raw.app_uuid,
      webhookUrl: raw.webhook_url ?? null,
      blockedWebhookEvents: raw.blocked_webhook_events ?? [],
      inboundPhoneNumbers: raw.inbound_phone_numbers ?? [],
      outboundCallerIds: raw.outbound_caller_ids ?? [],
      smsIdentities: raw.sms_identities ?? [],
      faxNumbers: raw.fax_numbers ?? [],
      inboundFaxNumbers: raw.inbound_fax_numbers ?? [],
      limits: {
        maxRooms: raw.limits?.max_rooms ?? null,
        maxParticipantsPerRoom: raw.limits?.max_participants_per_room ?? null,
        monthlyCallMinutes: raw.limits?.monthly_call_minutes,
        monthlyDialAttempts: raw.limits?.monthly_dial_attempts,
        monthlyMessages: raw.limits?.monthly_messages,
        maxConcurrentDialSetups: raw.limits?.max_concurrent_dial_setups ?? null,
      },
    }
  }

  /**
   * Change part of the configuration.
   *
   * A JSON Merge Patch since 2026-11-11: an omitted field is left alone and an
   * empty patch changes nothing. `webhookUrl: null` clears the endpoint, which
   * stops webhook delivery entirely, so it is spelled as an explicit null
   * rather than reachable by omission. An empty string is refused with `400`
   * since the same date, and here before it is sent.
   *
   * The route answers 204 with no body, so there is nothing to return. Call
   * {@link get} if you want to read back what stuck.
   */
  async update(patch: { webhookUrl?: string | null }, options?: CommandOptions): Promise<void> {
    const body: Record<string, unknown> = {}
    if (patch.webhookUrl === '') {
      throw new TypeError(
        'update(): webhookUrl must be a URL, or null to stop webhooks; an empty string is refused',
      )
    }
    if ('webhookUrl' in patch) body.webhook_url = patch.webhookUrl
    await this.t.request<any>('PATCH', this.t.appPath(''), { ...cmd(options), body })
  }

  /** The webhook endpoint alone, for the common case. */
  async getWebhookUrl(): Promise<string | null> {
    return (await this.get()).webhookUrl
  }

  /** Point webhooks somewhere, or pass `null` to stop them. */
  async setWebhookUrl(webhookUrl: string | null, options?: CommandOptions): Promise<void> {
    await this.update({ webhookUrl }, options)
  }
}

/**
 * The old name for {@link AppResource}.
 *
 * An alias rather than a deleted class, because the routes it used to call are
 * the part that is genuinely gone: an application still holding this name gets
 * the working endpoints instead of two 404s. Note that `get()` now resolves to
 * the whole {@link AppConfiguration} rather than a bare URL string, and that
 * `set()` no longer exists - use `setWebhookUrl()`.
 *
 * @deprecated Use {@link AppResource}.
 */
export const WebhookConfigResource = AppResource
export type WebhookConfigResource = AppResource

export type { OperationId }
