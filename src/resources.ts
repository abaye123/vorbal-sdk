import type { Transport, RequestOptions } from './http.js'
import { VoiceValidationError } from './errors.js'
import type {
  CollectOptions,
  CommandAck,
  DialAck,
  DialOptions,
  DtmfSequenceItem,
  ListSessionsQuery,
  MemberVolume,
  OperationId,
  PlaybackSource,
  RecordingOptions,
  RelayOptions,
  RoomId,
  RoomMember,
  RoomPlaybackVolume,
  RoomStatus,
  RoomSummary,
  SessionDetails,
  SessionSummary,
  SessionUuid,
  VolumeDirection,
} from './types.js'

/** Options accepted by every command that maps onto one HTTP call. */
export interface CommandOptions extends Pick<
  RequestOptions,
  'operationId' | 'idempotencyKey' | 'timeoutMs'
> {}

const cmd = (options?: CommandOptions): RequestOptions => ({ ...options })

// ------------------------------------------------------------------ sessions

export class SessionsResource {
  constructor(private readonly t: Transport) {}

  /**
   * Historical query. A result set above the system ceiling is rejected before
   * `limit` is applied, so narrow with filters rather than a smaller limit.
   */
  async list(query: ListSessionsQuery = {}): Promise<{ sessions: SessionSummary[]; hasMore: boolean }> {
    const raw = await this.t.request<{ sessions: any[]; has_more: boolean }>('GET', '/v1/sessions', {
      query: {
        limit: query.limit,
        state: query.state,
        caller_id: query.callerId,
        did: query.did,
        created_after: query.createdAfter,
        created_before: query.createdBefore,
      },
    })
    return {
      sessions: (raw.sessions ?? []).map(toSessionSummary),
      hasMore: Boolean(raw.has_more),
    }
  }

  async get(uuid: SessionUuid): Promise<SessionDetails> {
    const raw = await this.t.request<any>('GET', `/v1/sessions/${encodeURIComponent(uuid)}`)
    return {
      sessionUuid: raw.session_uuid,
      status: raw.status,
      type: raw.type,
      callerId: raw.caller_id ?? null,
      did: raw.did ?? null,
      createdAt: raw.created_at,
    }
  }

  /**
   * Answer an incoming call.
   *
   * Success is signalled by the `session.answered` webhook; a call that is
   * never answered surfaces as `session.ended` with `answered: false`.
   */
  answer(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>('POST', `/v1/sessions/${encodeURIComponent(uuid)}/answer`, cmd(options))
      .then(toAck)
  }

  /** Hang up. Termination is reported by the deferred `session.ended` webhook. */
  hangup(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.t.request<any>('DELETE', `/v1/sessions/${encodeURIComponent(uuid)}`, cmd(options)).then(toAck)
  }

  /**
   * Place an outbound call. Returns as soon as the dial is admitted; progress
   * arrives through `session.ringing_started`, `session.answered` and
   * `session.ended`.
   */
  async dial(options: DialOptions, request?: CommandOptions): Promise<DialAck> {
    const raw = await this.t.request<any>('POST', '/v1/sessions:dial', {
      ...cmd(request),
      body: {
        to: options.to,
        from: options.from,
        ring_timeout_sec: options.ringTimeoutSec,
        max_duration_sec: options.maxDurationSec,
      },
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
   * The session starts `connecting` and becomes `answered` once your server
   * accepts the connection. Its life is bound to that socket: when the socket
   * closes, the session ends.
   */
  async connectWebsocket(
    options: StandaloneWebsocketOptions,
    request?: CommandOptions,
  ): Promise<SessionSummary> {
    assertCanonicalWss(options.url)
    const raw = await this.t.request<any>('POST', '/v1/sessions:connectWebsocket', {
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

/** Same audio and URL rules as a sidecar relay, minus the session to attach to. */
export interface StandaloneWebsocketOptions extends Omit<RelayOptions, 'url'> {
  /** Canonical `wss://host:443/path`, explicit port, no query string. */
  url: string
}

function toSessionSummary(raw: any): SessionSummary {
  return {
    sessionUuid: raw.session_uuid,
    state: raw.state,
    type: raw.type,
    callerId: raw.caller_id ?? null,
    did: raw.did ?? null,
    createdAt: raw.created_at,
  }
}

function toAck(raw: any): CommandAck {
  const ack: CommandAck = { operationUuid: raw.operation_uuid, status: raw.status }
  if (raw.already_ended) ack.alreadyEnded = true
  return ack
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
          ? { type: 'stream', url: source.url }
          : { type: 'silence' }

    if (source.type === 'files') {
      if (source.urls.length === 0) throw new TypeError('play(): urls must not be empty')
      if (source.offsetMs !== undefined && source.urls.length > 1) {
        throw new TypeError('play(): offsetMs is only valid with exactly one file')
      }
    }
    return this.t
      .request<any>('POST', `/v1/sessions/${encodeURIComponent(uuid)}/playback/play`, {
        ...cmd(options),
        body,
      })
      .then(toAck)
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
      .request<any>('POST', `/v1/sessions/${encodeURIComponent(uuid)}/playback/seek`, {
        ...cmd(options),
        body: { seek_ms: seekMs },
      })
      .then(toAck)
  }

  #control(uuid: SessionUuid, action: string, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>('POST', `/v1/sessions/${encodeURIComponent(uuid)}/playback/${action}`, cmd(options))
      .then(toAck)
  }
}

function assertNonZero(ms: number): number {
  if (!Number.isFinite(ms) || ms === 0) {
    throw new TypeError('seek: milliseconds must be a non-zero number')
  }
  return ms
}

// ---------------------------------------------------------------------- DTMF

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
    if (options.minDigits !== undefined) body.min_digits = options.minDigits
    if (options.maxDigits !== undefined) body.max_digits = options.maxDigits
    if (options.firstDigitTimeoutMs !== undefined) body.first_digit_timeout_ms = options.firstDigitTimeoutMs
    if (options.betweenDigitsTimeoutMs !== undefined)
      body.between_digits_timeout_ms = options.betweenDigitsTimeoutMs
    if (options.terminators?.length) body.terminators = options.terminators
    if (options.regex) body.validation = { regex: options.regex }

    return this.t
      .request<any>('POST', `/v1/sessions/${encodeURIComponent(uuid)}/dtmf/collect`, {
        ...cmd(request),
        body,
      })
      .then(toAck)
  }

  cancelCollect(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>('DELETE', `/v1/sessions/${encodeURIComponent(uuid)}/dtmf/collect`, cmd(options))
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
              ...(item.durationMs !== undefined ? { duration_ms: item.durationMs } : {}),
            }
          : { type: 'wait', duration_ms: item.durationMs },
      ),
    }
    return this.t
      .request<any>('POST', `/v1/sessions/${encodeURIComponent(uuid)}/dtmf/send`, { ...cmd(options), body })
      .then(toAck)
  }

  cancelSend(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>('DELETE', `/v1/sessions/${encodeURIComponent(uuid)}/dtmf/send`, cmd(options))
      .then(toAck)
  }
}

// ----------------------------------------------------------------- recording

export class RecordingResource {
  constructor(private readonly t: Transport) {}

  /**
   * Begin recording. `recording.became_available` then carries a `pullUrl` for
   * the whole recording so far and a `liveUrl` for a live tail. Both are signed
   * and expire, by default 24 hours after the event.
   */
  async start(
    uuid: SessionUuid,
    options: RecordingOptions = {},
    request?: CommandOptions,
  ): Promise<CommandAck> {
    if (options.voiceActivity && !options.enableVoiceActivityEvents) {
      throw new TypeError('start(): voiceActivity requires enableVoiceActivityEvents to be true')
    }
    const body: Record<string, unknown> = {}
    if (options.enableVoiceActivityEvents) {
      body.enable_voice_activity_events = true
      const vad = options.voiceActivity ?? { sensitivity: 50, speechDurationMs: 200, silenceDurationMs: 1000 }
      body.voice_activity_config = {
        sensitivity: vad.sensitivity,
        speech_duration_ms: vad.speechDurationMs,
        silence_duration_ms: vad.silenceDurationMs,
      }
    }
    return this.t
      .request<any>('POST', `/v1/sessions/${encodeURIComponent(uuid)}/recording/start`, {
        ...cmd(request),
        body,
      })
      .then(toAck)
  }

  stop(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.#control(uuid, 'stop', options)
  }

  /**
   * Stop writing audio into the recording without ending it, for example while
   * a card number is read aloud. Requires an active recording, otherwise 409.
   */
  mask(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.#control(uuid, 'mask', options)
  }

  unmask(uuid: SessionUuid, options?: CommandOptions): Promise<CommandAck> {
    return this.#control(uuid, 'unmask', options)
  }

  #control(uuid: SessionUuid, action: string, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>('POST', `/v1/sessions/${encodeURIComponent(uuid)}/recording/${action}`, cmd(options))
      .then(toAck)
  }
}

// --------------------------------------------------------------------- rooms

export class RoomsResource {
  constructor(private readonly t: Transport) {}

  async list(): Promise<{ rooms: RoomSummary[]; hasMore: boolean }> {
    const raw = await this.t.request<any>('GET', '/api/v1/rooms')
    return {
      rooms: (raw.rooms ?? []).map((r: any) => ({
        roomId: r.room_id,
        memberCount: r.member_count,
        createdAt: r.created_at,
      })),
      hasMore: Boolean(raw.has_more),
    }
  }

  /** Rejected with 403 when the per-app room cap is reached. That is a count cap, not a rate limit. */
  async create(options?: CommandOptions): Promise<{ roomId: RoomId }> {
    const raw = await this.t.request<any>('POST', '/api/v1/rooms', { ...cmd(options), body: {} })
    return { roomId: raw.room_id }
  }

  async get(roomId: RoomId): Promise<RoomStatus> {
    const raw = await this.t.request<any>('GET', `/api/v1/rooms/${encodeURIComponent(roomId)}`)
    return {
      roomId: raw.room_id,
      memberCount: raw.member_count,
      createdAt: raw.created_at,
      playbackStatus: raw.playback_status,
      playbackUrls: raw.playback_urls ?? [],
      playbackOperationUuid: raw.playback_operation_uuid,
      playbackVolume: raw.playback_volume,
    }
  }

  delete(roomId: RoomId, options?: CommandOptions): Promise<{ roomId: RoomId; status: string }> {
    return this.t
      .request<any>('DELETE', `/api/v1/rooms/${encodeURIComponent(roomId)}`, cmd(options))
      .then((raw) => ({ roomId: raw.room_id, status: raw.status }))
  }

  async listMembers(roomId: RoomId): Promise<{ members: RoomMember[]; hasMore: boolean }> {
    const raw = await this.t.request<any>('GET', `/api/v1/rooms/${encodeURIComponent(roomId)}/members`)
    return {
      members: (raw.members ?? []).map((m: any) => ({ uuid: m.uuid, muted: Boolean(m.muted) })),
      hasMore: Boolean(raw.has_more),
    }
  }

  /** Fetch one member. Useful to read a mute state without listing the room. */
  async getMember(roomId: RoomId, sessionUuid: SessionUuid): Promise<RoomMember> {
    const raw = await this.t.request<any>(
      'GET',
      `/api/v1/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(sessionUuid)}`,
    )
    return { uuid: raw.uuid ?? sessionUuid, muted: Boolean(raw.muted) }
  }

  /**
   * Add a session to the room. A session already in another room is moved,
   * not rejected. Rejected with 409 `room_full` when the member cap is reached.
   */
  addMember(
    roomId: RoomId,
    sessionUuid: SessionUuid,
    memberOptions: { muted?: boolean } = {},
    request?: CommandOptions,
  ): Promise<{ roomId: RoomId; status: string }> {
    return this.t
      .request<any>('POST', `/api/v1/rooms/${encodeURIComponent(roomId)}/members`, {
        ...cmd(request),
        body: { session_uuid: sessionUuid, muted: Boolean(memberOptions.muted) },
      })
      .then((raw) => ({ roomId: raw.room_id, status: raw.status }))
  }

  removeMember(
    roomId: RoomId,
    sessionUuid: SessionUuid,
    options?: CommandOptions,
  ): Promise<{ roomId: RoomId; status: string }> {
    return this.t
      .request<any>(
        'DELETE',
        `/api/v1/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(sessionUuid)}`,
        cmd(options),
      )
      .then((raw) => ({ roomId: raw.room_id, status: raw.status }))
  }

  mute(sessionUuid: SessionUuid, options?: CommandOptions) {
    return this.t.request<any>(
      'POST',
      `/v1/sessions/${encodeURIComponent(sessionUuid)}/room/mute`,
      cmd(options),
    )
  }

  unmute(sessionUuid: SessionUuid, options?: CommandOptions) {
    return this.t.request<any>(
      'POST',
      `/v1/sessions/${encodeURIComponent(sessionUuid)}/room/unmute`,
      cmd(options),
    )
  }

  /** Member volume is 1 to 9, where 5 is unchanged. Distinct from room playback volume. */
  setMemberVolume(
    sessionUuid: SessionUuid,
    volume: MemberVolume,
    direction: VolumeDirection = 'both',
    options?: CommandOptions,
  ) {
    return this.t.request<any>('POST', `/v1/sessions/${encodeURIComponent(sessionUuid)}/room/volume`, {
      ...cmd(options),
      body: { volume, direction },
    })
  }

  // ------------------------------------------------------------ room playback

  /** Room playback additionally supports `loop`, which session playback does not. */
  async playbackPlay(
    roomId: RoomId,
    source: (PlaybackSource & { type: 'files' | 'stream' }) | PlayFilesLooping,
    options?: CommandOptions,
  ): Promise<CommandAck> {
    const body =
      source.type === 'files'
        ? {
            type: 'files',
            urls: source.urls,
            loop: 'loop' in source ? Boolean(source.loop) : false,
            ...(source.offsetMs !== undefined ? { offset_ms: source.offsetMs } : {}),
          }
        : { type: 'stream', url: source.url }
    return this.t
      .request<any>('POST', `/api/v1/rooms/${encodeURIComponent(roomId)}/playback/play`, {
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
        path: `/api/v1/rooms/${roomId}/playback/volume`,
        status: 0,
        body: null,
      })
    }
    return this.t
      .request<any>('POST', `/api/v1/rooms/${encodeURIComponent(roomId)}/playback/volume`, {
        ...cmd(options),
        body: { volume },
      })
      .then(toAck)
  }

  /** Records the room mix. Start and stop share one rate-limit bucket. */
  startRecording(roomId: RoomId, options?: CommandOptions) {
    return this.t.request<any>(
      'POST',
      `/api/v1/rooms/${encodeURIComponent(roomId)}/playback/record`,
      cmd(options),
    )
  }

  stopRecording(roomId: RoomId, options?: CommandOptions) {
    return this.t.request<any>(
      'POST',
      `/api/v1/rooms/${encodeURIComponent(roomId)}/playback/record/stop`,
      cmd(options),
    )
  }

  #roomSeek(roomId: RoomId, seekMs: number, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>('POST', `/api/v1/rooms/${encodeURIComponent(roomId)}/playback/seek`, {
        ...cmd(options),
        body: { seek_ms: seekMs },
      })
      .then(toAck)
  }

  #roomControl(roomId: RoomId, action: string, options?: CommandOptions): Promise<CommandAck> {
    return this.t
      .request<any>('POST', `/api/v1/rooms/${encodeURIComponent(roomId)}/playback/${action}`, cmd(options))
      .then(toAck)
  }
}

/**
 * Room playback of files, which unlike session playback may loop.
 *
 * Exported because it appears in `RoomsResource.playbackPlay`'s signature: a
 * type a caller can be handed but cannot name is a type they cannot store in a
 * variable or wrap in a helper.
 */
export interface PlayFilesLooping {
  type: 'files'
  urls: string[]
  offsetMs?: number
  loop?: boolean
}

// ------------------------------------------------------------ websocket relay

export class RelayResource {
  constructor(private readonly t: Transport) {}

  /**
   * Attach a sidecar relay to an existing call.
   *
   * One relay per session: creating a second returns 409. While a relay is
   * attached you cannot play a file into the same session; put the call and a
   * standalone WebSocket session in a room and use room playback instead.
   */
  async create(uuid: SessionUuid, options: RelayOptions, request?: CommandOptions): Promise<CommandAck> {
    assertCanonicalWss(options.url)
    return this.t
      .request<any>('POST', `/v1/sessions/${encodeURIComponent(uuid)}/websocket-relay`, {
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
      .request<any>('DELETE', `/v1/sessions/${encodeURIComponent(uuid)}/websocket-relay`, cmd(options))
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
        `/v1/sessions/${encodeURIComponent(uuid)}/websocket-relay/${action}`,
        cmd(options),
      )
      .then(toAck)
  }
}

/**
 * Rejects a relay URL the gateway is going to reject anyway.
 *
 * The canonical forms are `wss://host:443/path` and `ws://host:80/path`: the
 * default port stated explicitly, a non-empty path, and no query string.
 * Checking locally turns a confusing server-side rejection into an immediate
 * error naming the rule that was broken.
 *
 * `ws://` was added on 2026-08-21, alongside `http://` for webhook delivery.
 * Plaintext no longer needs an operator flag. It is accepted here because the
 * platform accepts it, but `wss://` remains the right choice across any network
 * you do not control: the relay carries live call audio.
 *
 * The check is deliberately permissive where the documentation is vague. A
 * client library that rejects something the gateway would have accepted blocks
 * a working integration for no reason, which is worse than passing a doubtful
 * URL through and letting the platform answer.
 */
function assertCanonicalWss(url: string): void {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new TypeError(`Relay URL is not a valid URL: ${url}`)
  }

  const port = parsed.protocol === 'wss:' ? '443' : parsed.protocol === 'ws:' ? '80' : null
  if (!port) {
    throw new TypeError(`Relay URL must use the wss:// or ws:// scheme, received ${parsed.protocol}//`)
  }
  if (parsed.search) {
    throw new TypeError('Relay URL must not carry a query string; use connectionHeaders instead')
  }
  if (!parsed.pathname || parsed.pathname === '/') {
    // The platform documents a non-empty path. Whether a bare `/` counts is not
    // stated, and it cannot be probed without a live session, so it is treated
    // as missing: a named path is what every documented example shows.
    throw new TypeError('Relay URL must include a path, as wss://host:443/path')
  }

  /**
   * The port has to be checked against the original string, not the parsed URL.
   *
   * 443 and 80 are the default ports for `wss:` and `ws:`, and the WHATWG URL
   * parser strips a default port during normalisation, so `parsed.port` is
   * empty even when the input said it explicitly. Trusting it would reject
   * every canonical URL.
   */
  const explicit = new RegExp(`^${parsed.protocol}//[^/?#]+:${port}(?:[/?#]|$)`, 'i')
  if (!explicit.test(url)) {
    throw new TypeError(`Relay URL must state the port explicitly, as ${parsed.protocol}//host:${port}/path`)
  }
}

// -------------------------------------------------------------- webhook config

export class WebhookConfigResource {
  constructor(private readonly t: Transport) {}

  async get(): Promise<string | null> {
    const raw = await this.t.request<any>('GET', '/api/v1/app/webhook')
    return raw.webhook_url ?? null
  }

  async set(webhookUrl: string | null, options?: CommandOptions): Promise<string | null> {
    const raw = await this.t.request<any>('PUT', '/api/v1/app/webhook', {
      ...cmd(options),
      body: { webhook_url: webhookUrl },
    })
    return raw.webhook_url ?? null
  }
}

export type { OperationId }
