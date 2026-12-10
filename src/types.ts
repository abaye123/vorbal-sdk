/**
 * Domain types for the Voice Platform API.
 *
 * Two conventions run through this file:
 *
 * 1. Closed enums that the docs say may grow are widened with `(string & {})`.
 *    That keeps autocomplete for the known values while letting a newly added
 *    value flow through instead of breaking the build or being silently lost.
 *
 * 2. Constraints the platform enforces at runtime are expressed as types where
 *    it is practical, so a mistake is caught while writing rather than on a
 *    live call.
 */

// --------------------------------------------------------------- primitives

/** Canonical international format with a leading `+`, e.g. `+972501234567`. */
export type E164 = string

/** RFC 3339 / ISO 8601 UTC, always `Z` with three-digit milliseconds. */
export type Timestamp = string

/** Lowercase RFC 4122 v4. Sent as the `Operation-UUID` header. */
export type OperationId = string

export type SessionUuid = string
export type RoomId = string
/** `rec_` followed by a lowercase v4 UUID. */
export type RecordingUuid = string
/** `msg_` followed by a lowercase v4 UUID. */
export type MessageUuid = string

// ----------------------------------------------------------------- sessions

/**
 * Where a Session is in its life.
 *
 * Since 2026-11-05 every type reports one `established` state: a phone or
 * WebRTC call once it is answered, a standalone WebSocket Session once your
 * server first accepts the connection. It replaced `answered` and `connected`,
 * which are no longer reported or accepted as a list filter. It does not
 * promise that audio is flowing. WebSocket Sessions report `reconnecting` during
 * the up to 30 seconds of automatic recovery after an unexpected loss of the
 * connection, and return to `established` if it succeeds.
 */
export type SessionState =
  'new' | 'connecting' | 'established' | 'reconnecting' | 'ringing' | 'early_media' | 'ended'

/**
 * What a Session is.
 *
 * `sip` was dropped on 2026-11-11: SIP devices cannot be registered, and a call
 * by or to a connected client identity is `webrtc`. `unknown` means the origin
 * could not be determined, for example for a Session ended after its records
 * were removed.
 */
export type SessionType = 'phone_in' | 'phone_out' | 'webrtc' | 'websocket' | 'unknown'

/**
 * Every hangup cause the platform documents, as a value, so an application can
 * validate an incoming cause instead of trusting the type alone.
 *
 * Two buckets deserve attention when deciding whether to retry a failed dial:
 * `carrier_congested` is transient and retry-safe, while `carrier_unreachable`
 * is a permanent carrier or configuration fault. Treat anything unrecognised
 * as `failed`.
 */
export const HANGUP_CAUSES = [
  'completed',
  'busy',
  'rejected',
  'timeout',
  'not_answered',
  'invalid_number',
  'cancelled',
  'carrier_congested',
  'carrier_unreachable',
  'failed',
] as const

/**
 * Derived from {@link HANGUP_CAUSES} so the list exists once, at runtime, for
 * applications that need to validate or exhaustively branch on a cause. The
 * widening is kept: an unrecognised cause must still flow through.
 */
export type HangupCause = (typeof HANGUP_CAUSES)[number] | (string & {})

export type HangupBy = 'caller' | 'callee' | 'system' | 'network' | 'unknown' | (string & {})

export interface SessionSummary {
  sessionUuid: SessionUuid
  state: SessionState
  type: SessionType
  callerId: E164 | null
  did: E164 | null
  /** The browser client identity of a `webrtc` session, since 2026-11-05. */
  identity?: string
  createdAt: Timestamp
}

/**
 * What an ended session measured and whether it is billed. Since 2026-11-14.
 *
 * The authoritative duration of a call, for when its `session.ended` was
 * missed: read it rather than estimating.
 */
export interface SessionUsage {
  sessionUuid: SessionUuid
  direction: 'inbound' | 'outbound' | 'websocket' | (string & {})
  /** What the session connected to, since 2026-11-18. */
  leg: 'phone' | 'webrtc' | 'sip' | 'websocket' | (string & {})
  outcome: 'answered' | 'no_answer' | 'busy' | 'canceled' | 'failed' | (string & {})
  createdAt: Timestamp
  answeredAt: Timestamp | null
  endedAt: Timestamp
  setupMs: number
  /** Null when unanswered. */
  connectedMs: number | null
  /**
   * What counted toward the monthly call minutes. Null when unanswered, and `0`
   * for an answered outbound phone call since 2026-11-30, because outbound
   * minutes alone bill those.
   */
  usageMs: number | null
  billable: boolean
  /** Why `billable` is false, when it is. */
  notBillableReason?: 'platform_failure' | 'incomplete_evidence' | (string & {})
}

export interface SessionDetails extends SessionSummary {
  /**
   * The same value as {@link SessionSummary.state}.
   *
   * @deprecated The platform corrected its own documentation on 2026-09-22:
   * the detail endpoint names this field `state`, like the list does. Read
   * `state`. This is kept, filled from whichever name arrived, so code written
   * against the old description keeps working.
   */
  status: SessionState
}

export interface ListSessionsQuery {
  /** Omit to return every match. A list too large is rejected before `limit` applies. */
  limit?: number
  state?: SessionState
  callerId?: E164
  did?: E164
  /** Inclusive lower bound on `created_at`. */
  createdAfter?: Timestamp
  /** Exclusive upper bound on `created_at`. */
  createdBefore?: Timestamp
}

interface DialTiming {
  /**
   * Measured from the moment the request is accepted, not from first ring.
   * Call setup consumes part of it, so the callee hears fewer rings than this.
   */
  ringTimeoutSec: number
  /** Post-answer cap on total call length. */
  maxDurationSec: number
}

/** Call a phone number from one of your caller IDs. */
export interface DialNumberOptions extends DialTiming {
  to: E164
  /** Must be on the app's caller-ID allow-list, otherwise the dial is rejected with 403. */
  from: E164
  /**
   * The pre-2026-11-22 way to forward a call showing the original caller.
   * Translated: sent as `forwarded_session_uuid`, and `from` is then left off,
   * because the platform refuses the two together.
   *
   * @deprecated Use {@link DialForwardOptions}.
   */
  callerIdSessionUuid?: SessionUuid
  forwardedSessionUuid?: never
}

/**
 * Forward a live inbound call to a number, showing the original caller.
 *
 * The caller ID comes from that inbound Session, so there is no `from`.
 * Replaced `caller_id_session_uuid` plus `from` on 2026-11-22, and must be
 * enabled for the application by support; until then the dial answers `403`.
 */
export interface DialForwardOptions extends DialTiming {
  to: E164
  /** A live inbound phone Session of the same application. */
  forwardedSessionUuid: SessionUuid
  from?: never
}

/**
 * Ring a browser or SIP-over-WebSocket client by the identity it connected
 * with. `409` when no device is connected as that identity or it already has
 * a Session. Added 2026-11-05.
 */
export interface DialIdentityOptions extends DialTiming {
  to: { identity: string }
  from?: never
  forwardedSessionUuid?: never
}

/**
 * Where an outbound call goes and what it shows.
 *
 * `trunkId` is gone: documented on 2026-10-21, never accepted live, and
 * refused with `422` since 2026-11-15. A dial `503` now always means routing is
 * briefly unavailable and is worth retrying; a dial no route could ever carry
 * answers `500 internal_error` with a `support_id` since 2026-11-30.
 */
export type DialOptions = DialNumberOptions | DialForwardOptions | DialIdentityOptions

/**
 * Why an inbound call is being refused, chosen by you rather than inferred.
 *
 * The value is mapped onto a SIP response code, so it is what the caller's
 * carrier reports back to them: `busy` gives a busy tone, `number_not_found`
 * tells the network the number does not exist. It reappears as `hangupCause`
 * on the `session.ended` that follows.
 *
 * Added 2026-08-30 together with {@link SessionsResource.cancel}. Before that
 * the only way to refuse a call was to answer it and hang up, which billed the
 * caller for a connected call.
 */
export type RejectReason = 'busy' | 'invalid_number' | 'number_not_found' | 'rejected' | 'timeout'

// ----------------------------------------------------------------- playback

/**
 * Finite files, played back to back.
 *
 * WAV has always worked; **MP3 was added on 2026-08-30** and is accepted on the
 * same field. The gateway fetches and validates each URL before admitting the
 * command, so an unreachable file fails synchronously and emits no webhook.
 *
 * The field is `urls`. It was `files` at one point and the old name is now
 * rejected with `400`, verified against the live API on 2026-08-31.
 */
export interface PlayFiles {
  type: 'files'
  /** Played back to back as one continuous playlist. */
  urls: string[]
  /** Only valid with exactly one file. Up to 24 hours. */
  offsetMs?: number
}

/**
 * A hosted live stream, played until replaced or stopped.
 *
 * Since 2026-11-12 the request answers `202` at once, as file playback does,
 * instead of waiting for the current audio to stop; a stream the call cannot
 * start ends with `playback.failed` within about 15 seconds. A retry carrying
 * the same `Idempotency-Key` returns the original `202` and does not start a
 * new attempt, even after that attempt failed: try again with a new key.
 *
 * Narrowed on 2026-08-30. Until then `stream` also covered audio you generated
 * yourself and uploaded; that half became {@link PlayPush}. If you are handing
 * the platform a URL somebody else is broadcasting, this is still the one you
 * want.
 */
export interface PlayStream {
  type: 'stream'
  url: string
  /**
   * Omit to let the platform detect it. Accepted since 2026-09-30; before
   * that the gateway rejected the field with `400` despite documenting it.
   */
  format?: StreamFormat
}

/**
 * The hosted live formats: a raw AAC stream, a direct MP3 stream such as an
 * Icecast station (since 2026-11-23), or an HLS playlist, which may carry MP3
 * audio too. Omit the format to let the platform detect it.
 */
export type StreamFormat = 'aac' | 'mp3' | 'hls'

/**
 * Indefinite silence. Useful to hold the line open.
 *
 * Bare: no other field is allowed. Sending `duration_ms` is rejected with
 * `400`, verified against the live API on 2026-08-31 - silence runs until
 * something else replaces or stops it. Admission became fully asynchronous
 * (`202`) on 2026-08-30, so the command is confirmed by a webhook like every
 * other playback rather than by the response.
 */
export interface PlaySilence {
  type: 'silence'
}

/**
 * Every sample rate push playback accepts.
 *
 * Deliberately **not** {@link RELAY_SAMPLE_RATES}: the WebSocket routes take any
 * multiple of 8 kHz up to 192 kHz, while push takes exactly these four. `96000`
 * is a valid relay rate and is rejected here, verified against the live API on
 * 2026-08-31.
 */
export const PUSH_SAMPLE_RATES = [8000, 16000, 24000, 48000] as const

/** A sample rate push playback accepts. Derived from {@link PUSH_SAMPLE_RATES}. */
export type PushSampleRate = (typeof PUSH_SAMPLE_RATES)[number]

/**
 * The wire format of audio you are going to push into a session.
 *
 * **The published OpenAPI is wrong about `sample_rate` here.** It types it as a
 * string enum (`"8000" | "16000" | "24000" | "48000"`), and the live gateway
 * rejects the string with `400 The request body is invalid` and requires the
 * integer. Verified 2026-08-31. This is the same spec bug as the one on
 * {@link RelayAudioFormat}, in a second place.
 */
// prettier-ignore
// One variant per line: the pairing of encoding and sample rate is the point.
export type PushMediaFormat =
  | { encoding: 'pcm_s16le'; sampleRate: PushSampleRate }
  | { encoding: 'mulaw'; sampleRate: 8000 }

/**
 * Audio you generate yourself and stream into the session.
 *
 * New on 2026-08-30, and the replacement for the old `type: 'stream'` plus your
 * own upload URL. The play command answers with an {@link IngestTarget}; you
 * then send the raw bytes to it. {@link PlaybackResource.pushAudio} does both
 * halves.
 *
 * Note that the platform's own playback page still documents the superseded
 * flow (`type: "stream"` carrying a `media_format`, uploaded with `PUT`). That
 * shape is dead: it is rejected with `400 The request body is invalid`,
 * verified 2026-08-31. Follow this type, not that page.
 */
export interface PlayPush {
  type: 'push'
  mediaFormat: PushMediaFormat
}

/**
 * Where to send pushed audio, as the platform reports it.
 *
 * `url` is absolute and must be used as given. The request must also carry the
 * ordinary `Authorization` header on top of `headers`: the target is scoped to
 * the operation, not signed in place of your credentials. Under
 * `/v1/apps/{app_uuid}` that is `Bearer <api_key>`; on a legacy target it is
 * `Bearer <app_uuid>:<api_key>`.
 *
 * `expiresAt` bounds when the request may be **opened**, not how long it may
 * run: a stream accepted before the deadline can keep sending afterwards.
 */
export interface IngestTarget {
  url: string
  method: 'POST'
  /** Send these as given. Today that is `Content-Type: application/octet-stream`. */
  headers: Record<string, string>
  expiresAt: Timestamp
}

/** The three sources `play()` takes. Pushed audio goes through `push()` instead. */
export type PlaybackSource = PlayFiles | PlayStream | PlaySilence

export type PlaybackStatus = 'stopped' | 'playing' | 'paused' | (string & {})

// --------------------------------------------------------------------- DTMF

export type DtmfTerminator = '#' | '*'

// prettier-ignore
// Laid out as two rows, digits then symbols, so the keypad is readable at a
// glance. Prettier would fold it into one line.
export type DtmfKey =
  | '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9'
  | '*' | '#' | 'A' | 'B' | 'C' | 'D'

export interface CollectOptions {
  /** WAV URLs played before collecting. Omit to collect without a prompt. */
  promptFiles?: string[]
  minDigits?: number
  /** Must be greater than or equal to `minDigits`. */
  maxDigits?: number
  firstDigitTimeoutMs?: number
  betweenDigitsTimeoutMs?: number
  terminators?: DtmfTerminator[]
  /**
   * RE2 syntax, no whitespace, at most 256 characters. A mismatch yields
   * `invalid`, and since 2026-11-24 `digits.collected` then carries the input
   * that failed rather than an empty string.
   *
   * Since 2026-12-06 the platform also refuses a control character, a `$`
   * followed by `{` (also with only `\` or `'` between them) and a `\Q`/`\E`
   * quote, and counts the 256 in characters rather than bytes. Ordinary digit
   * patterns are unaffected; to match a literal `${`, write `[$]\{`.
   */
  regex?: string
}

/**
 * The outcome of one collection cycle. The gateway never retries on its own:
 * inspect this and issue a new command with whatever prompt fits.
 */
export type CollectStatus =
  'success' | 'invalid' | 'no_input' | 'partial_then_timeout' | 'failure' | 'cancelled' | (string & {})

export type DtmfSequenceItem =
  | { type: 'key'; digit: DtmfKey; durationMs?: number }
  /** A minimum delay before the next action; dispatch may occur later. */
  | { type: 'wait'; durationMs: number }

// ---------------------------------------------------------------- recording

/**
 * One mixed channel, or two.
 *
 * `dual` records `direction: 'both'` with the left channel holding what the
 * Session received and the right what was sent to it, and is refused with
 * either single direction. It is the 2026-11-05 name of what was announced as
 * `stereo` the day before; `stereo` is now refused with `400` and is kept here
 * only so code naming it fails at the platform rather than at compile time
 * without explanation. Mono and dual recordings can run side by side.
 */
export type RecordingChannels =
  | 'mono'
  | 'dual'
  /** @deprecated Refused since 2026-11-05. Use `dual`. */
  | 'stereo'

/**
 * Which audio to record.
 *
 * `both` is the mix of what the far end says and what is played to them.
 * `session_in` records only the audio received from the Session, `session_out`
 * only the audio sent to it; both need `channels: 'mono'`. A `session_in`
 * recording on each participant records a room's speakers separately. Added
 * 2026-11-04, and they run alongside any other recording with their own stop
 * and masking.
 */
export type RecordingDirection = 'both' | 'session_in' | 'session_out'

/**
 * How to record.
 *
 * `channels` and `direction` became **required on the wire** on 2026-08-30:
 * omitting `channels` answers `400 The "channels" field is required`, verified
 * live. They are optional here and always sent, defaulted from
 * {@link RECORDING_DEFAULTS} to `mono` and `both` - which is exactly what the
 * endpoint produced when it had no such fields, so upgrading this library does
 * not quietly change what your existing recordings contain.
 */
export interface RecordingOptions {
  /** Defaults to `mono`. */
  channels?: RecordingChannels
  /** Defaults to `both`. */
  direction?: RecordingDirection
  enableVoiceActivityEvents?: boolean
  /** Required whenever voice activity events are enabled. */
  voiceActivity?: VoiceActivityConfig
  /**
   * Keep masked stretches and stretches with no recordable audio in the
   * artifact, so its timeline still lines up with the call. With `false` they
   * are cut out and the file is shorter than the call. Added 2026-08-30; it
   * also decides whether `recording.ended` counts those periods in `duration`.
   */
  includeGaps?: boolean
  /**
   * Hold the recording until the call is actually answered, instead of
   * capturing ringback. Added 2026-08-26. Only meaningful before answer.
   */
  startOnlyAfterAnswer?: boolean
}

export interface VoiceActivityConfig {
  /** 0 to 100. Roughly 25 for noisy environments, 50 for ordinary calls, 75 for quiet ones. */
  sensitivity: number
  /** Minimum continuous speech before `recording.speech.started`. 20 ms to 5 s. */
  speechDurationMs: number
  /** Continuous silence before `recording.speech.ended`. 20 ms up to an hour. */
  silenceDurationMs: number
}

/**
 * A recording as the platform lists it.
 *
 * Recordings became addressable resources on 2026-08-30, which is what makes
 * this readable at all: before that a recording had no URL of its own and the
 * only way to learn about one was to catch its webhook.
 */
export interface SessionRecording {
  recordingUuid: RecordingUuid
  status: string
  channels: RecordingChannels | (string & {})
  direction: RecordingDirection | (string & {})
  includeGaps: boolean
  createdAt: Timestamp
}

// -------------------------------------------------------------------- rooms

/**
 * Member volume runs 1 to 9, where 5 is unchanged and 1 is quietest.
 *
 * 1 is **not** silence: mute the member for that. The published OpenAPI says
 * this route takes 0 to 200; it does not, and 150 comes back as
 * `400 The "volume" field must be at most 9`, verified live on 2026-08-31. The
 * 0-to-200 scale belongs to {@link RoomPlaybackVolume}, which is a different
 * route, and the spec appears to have copied it onto both.
 */
export type ParticipantVolume = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9

/** @deprecated The platform renamed members to participants on 2026-09-07. Use {@link ParticipantVolume}. */
export type MemberVolume = ParticipantVolume

/**
 * Room playback volume runs 0 to 200, where 100 is unchanged and 0 mutes.
 * Deliberately a plain number: enumerating 201 values would help nobody.
 */
export type RoomPlaybackVolume = number

/**
 * Which leg of a participant's audio to adjust, named relative to them.
 *
 * `to_participant` is how loudly they hear the room; `from_participant` is how
 * loudly the room hears them.
 *
 * This field has now been renamed twice in eight days: `in`/`out` became
 * `from_member`/`to_member` on 2026-08-30, and those became
 * `from_participant`/`to_participant` on 2026-09-07. There is no compatibility
 * alias at either step - a retired value is rejected with the list of legal
 * ones, which is at least a loud failure rather than a silent misread.
 */
export type VolumeDirection = 'from_participant' | 'to_participant' | 'both'

/**
 * How quickly a room reports participants starting and stopping talking.
 *
 * Unlike a recording's {@link VoiceActivityConfig} there is no sensitivity: a
 * room tunes timing only.
 */
export interface RoomVoiceActivityConfig {
  /** Continuous speech before `talking: true`. 20 to 5000 ms, default 200. */
  speechDurationMs: number
  /** Continuous silence before `talking: false`. 20 ms to an hour, default 300. */
  silenceDurationMs: number
}

export interface RoomSummary {
  roomId: RoomId
  participantCount: number
  createdAt: Timestamp
  /** Whether the room reports voice activity. Listed since 2026-11-05. */
  voiceActivityEvents: boolean
  /** The effective timing while voice activity is on, otherwise null. */
  voiceActivityConfig: RoomVoiceActivityConfig | null
}

/** Options accepted when a room is created. */
export interface CreateRoomOptions {
  /**
   * Emit `room.participant.voice_activity_changed` as participants start and
   * stop talking. Off by default, and it cannot be turned on afterwards: a room
   * created without it never reports voice activity. Added 2026-08-30.
   */
  voiceActivityEvents?: boolean
  /**
   * How quickly voice activity reacts. Only valid with `voiceActivityEvents`,
   * otherwise the platform answers `400`; omitted, the defaults apply. Fixed
   * at creation, like the flag. Added 2026-11-05.
   */
  voiceActivity?: RoomVoiceActivityConfig
}

export interface RoomStatus extends RoomSummary {
  playbackStatus: PlaybackStatus
  playbackUrls: string[]
  playbackOperationUuid: OperationId
  /**
   * A freshly created room reports `0` here, not the `100` that the scale calls
   * unchanged, verified on 2026-08-31. Read it, do not assume it, and set the
   * volume explicitly if it matters before the first playback.
   */
  playbackVolume: RoomPlaybackVolume
}

/**
 * One participant allowed to hear another, and how loudly.
 *
 * `volume` is how loudly this recipient hears the whisper, 1 to 9 with 5 (the
 * default) as normal. It touches only the whisper: not how the recipient hears
 * the rest of the room, nor the recipient's own volume setting.
 */
export interface AudienceRecipient {
  uuid: SessionUuid
  volume?: ParticipantVolume
}

/**
 * Who in the room hears a participant.
 *
 * Replaced the `muted` flag on 2026-11-04: `everyone` is the old unmuted and
 * the default, `nobody` the old muted. `participants`, added on 2026-11-05, is
 * a whisper: only the listed participants hear this one, while they keep
 * hearing the rest of the room normally and the room recording does not
 * capture it. A listed Session that has left the room is dropped rather than
 * refused, and an audience whose list empties stays silent: it is never widened
 * to `everyone`.
 */
// prettier-ignore
export type RoomAudience =
  | { type: 'everyone' }
  | { type: 'nobody' }
  | { type: 'participants'; participants: AudienceRecipient[] }

/**
 * Whether a participant has entered the room yet.
 *
 * A participant is listed, and counts toward `participantCount` and the cap,
 * from the moment its add is accepted. It is `joining` until
 * `room.participant.joined` fires and `joined` after; a join that fails
 * removes it. Added 2026-11-24.
 */
export type RoomParticipantStatus = 'joining' | 'joined' | (string & {})

export interface RoomParticipant {
  uuid: SessionUuid
  /** Since 2026-11-04. */
  audience: RoomAudience
  /** Since 2026-11-24. Null from a deployment that does not report it. */
  status: RoomParticipantStatus | null
  /**
   * True unless the whole room hears the participant, so a whisper counts as
   * muted here. Derived from `audience`, which the platform reports in its place.
   *
   * @deprecated The platform replaced `muted` with `audience` on 2026-11-04.
   * Read {@link RoomParticipant.audience}.
   */
  muted: boolean
}

/** @deprecated The platform renamed members to participants on 2026-09-07. Use {@link RoomParticipant}. */
export type RoomMember = RoomParticipant

// ----------------------------------------------------------- websocket relay

/**
 * Every sample rate the gateway accepts for `pcm_s16le`: multiples of 8 kHz
 * from 8 kHz to 192 kHz.
 *
 * The range narrowed to 8000/16000/24000 for a few days in August 2026 and then
 * widened again. Verified against the live API on 2026-08-25 at the bottom,
 * middle and top of the range.
 */
export const RELAY_SAMPLE_RATES = [
  8000, 16000, 24000, 32000, 40000, 48000, 56000, 64000, 72000, 80000, 88000, 96000, 104000, 112000, 120000,
  128000, 136000, 144000, 152000, 160000, 168000, 176000, 184000, 192000,
] as const

/** A sample rate `pcm_s16le` accepts. Derived from {@link RELAY_SAMPLE_RATES}. */
export type RelaySampleRate = (typeof RELAY_SAMPLE_RATES)[number]

/**
 * Supported profiles, per direction:
 *   pcm_s16le at any multiple of 8 kHz from 8 kHz to 192 kHz
 *   mulaw     at 8000 Hz only
 *
 * Modelled as a union so an unsupported pairing fails to compile rather than
 * being rejected mid-call.
 *
 * `mulaw` was announced three times and rejected at body validation each time,
 * on 2026-08-19, 08-21 and 08-23. It is **live as of 2026-08-25**, verified by
 * a `201` on a real session create. Note that `sample_rate` must be the integer
 * `8000`: the published OpenAPI types it as the string `"8000"`, and the
 * gateway rejects the string with `400 Invalid request body`.
 */
// prettier-ignore
// One variant per line: the pairing of encoding and sample rate is the whole
// point of the union, and a single folded line hides it.
export type RelayAudioFormat =
  | { encoding: 'pcm_s16le'; sampleRate: RelaySampleRate }
  | { encoding: 'mulaw'; sampleRate: 8000 }

export interface RelayMediaFormat {
  /** Audio the platform sends from the session to your server. */
  fromSession: RelayAudioFormat
  /** Audio your server sends into the session. */
  toSession: RelayAudioFormat
}

export interface RelayOptions {
  /**
   * `ws://` or `wss://`, any TCP port from 1 to 65535, a non-empty path and no
   * query string. The host must resolve to a public address.
   *
   * The port rule moved twice in three days: until 2026-08-21 only `wss://` was
   * accepted, and until 2026-08-23 the port had to be the scheme's default and
   * written out explicitly. Per-connection data goes in `connectionHeaders`.
   */
  url: string
  mediaFormat: RelayMediaFormat
  /** Headers sent when opening the connection. Platform-owned names are rejected. */
  connectionHeaders?: Record<string, string>
  /** Hold the caller's audio back until `relay.unmute()`. */
  startMuted?: boolean
}

// ------------------------------------------------------------- acknowledgements

/**
 * Every asynchronous command answers with this. It confirms admission only:
 * the real outcome arrives later as a webhook carrying the same
 * `operationUuid`.
 */
export interface CommandAck {
  operationUuid: OperationId
  /**
   * Admission, not outcome: since 2026-11-04 every `202` says `in_progress`
   * where commands used to answer `dialing`, `deleting`, `joining`, `leaving`,
   * `muted` or `cancelling`. Wait for the terminal webhook to learn the result.
   */
  status: 'in_progress' | 'completed' | (string & {})
  /** Present when the session was already terminal as the request arrived. */
  alreadyEnded?: true
}

export interface DialAck {
  sessionUuid: SessionUuid
  /** `in_progress` since 2026-11-04; it was `dialing` before. */
  status: 'in_progress' | (string & {})
}

/**
 * A started recording.
 *
 * The `recordingUuid` is the point of the 2026-08-30 change: stop, mask and
 * unmask are now addressed to one recording rather than to the session, so this
 * value is what the rest of the recording's life hangs off. Keep it.
 */
export interface RecordingStartAck extends CommandAck {
  recordingUuid: RecordingUuid
}

/** A push playback that was admitted, with the target to send the bytes to. */
export interface PushPlaybackAck extends CommandAck {
  ingest: IngestTarget
}

// ---------------------------------------------------------- browser calling

/** `ct_` followed by 32 hex digits. */
export type ClientTokenId = string

/** An ICE server for the browser's peer connection. Empty today: no TURN is provided. */
export interface IceServer {
  urls: string[]
  username?: string
  credential?: string
}

/**
 * A client token as listed or read back. Never carries the password.
 */
export interface ClientToken {
  clientTokenId: ClientTokenId
  identity: string
  /** Whether a client is online with this token and can be dialled, since 2026-12-06. */
  registered: boolean
  lastUsedAt: Timestamp | null
  createdAt: Timestamp
  expiresAt: Timestamp
}

/**
 * A new client token, with everything the browser needs to connect over SIP
 * over WebSocket. Hand it to the signed-in user's browser only: `password`
 * appears in this response and never again.
 */
export interface CreatedClientToken {
  clientTokenId: ClientTokenId
  identity: string
  protocol: 'sip_wss' | (string & {})
  wsUrl: string
  sipUri: string
  username: string
  password: string
  iceServers: IceServer[]
  createdAt: Timestamp
  expiresAt: Timestamp
}

export interface CreateClientTokenOptions {
  /** 1 to 64 lowercase letters, digits, dots, underscores or hyphens. */
  identity: string
  /** 60 to 31536000; the platform defaults to 3600. */
  ttlSeconds?: number
}

// ------------------------------------------------------------- SMS and fax

/** `fax` since 2026-11-18, off until support enables it for the application. */
export type MessageChannel = 'sms' | 'fax' | (string & {})

/** `inbound` is a received fax, since 2026-11-20. */
export type MessageDirection = 'outbound' | 'inbound' | (string & {})

/** `sending` is fax only and `sent` SMS only. */
export type MessageSendingStatus = 'queued' | 'sending' | 'sent' | (string & {})

/** `unknown` is terminal but is not a failure: monitoring ended undecided. */
export type MessageDeliveryStatus = 'pending' | 'delivered' | 'failed' | 'unknown' | (string & {})

/** An SMS. The original and default kind of message. */
export interface SendSmsOptions {
  channel?: 'sms'
  /**
   * One of the app's `smsIdentities`. Either an E.164 number or an
   * alphanumeric sender id of up to 11 characters. Anything else is refused,
   * and an app with no identities provisioned cannot send at all.
   */
  from: string
  /** E.164 with a leading `+`. */
  to: E164
  /**
   * 1 to 1600 characters. Segmentation on the network is the platform's
   * problem, but the monthly quota is yours: since 2026-10-18 a message
   * consumes one unit per 70 characters, so 71 characters cost two. See
   * `smsQuotaUnits`.
   */
  text: string
}

/**
 * A fax of a PDF uploaded with `client.files.upload()`, since 2026-11-18.
 *
 * Fax is off until support enables it, and the key needs the `fax`
 * permission. Each fax uses one unit of the monthly message allowance,
 * whatever its page count.
 */
export interface SendFaxOptions {
  channel: 'fax'
  /** One of the app's `faxNumbers`. */
  from: E164
  /** An Israeli number. */
  to: E164
  /** From an upload that has not passed its `expiresAt`. */
  fileUuid: FileUuid
}

export type SendMessageOptions = SendSmsOptions | SendFaxOptions

/** `file_` followed by a UUID. Store it whole; do not build or parse it. */
export type FileUuid = string

/** A stored upload, kept only until `expiresAt`. */
export interface UploadedFile {
  fileUuid: FileUuid
  mediaType: 'application/pdf' | (string & {})
  sizeBytes: number
  /** Read it from each upload: the platform promises no fixed retention. */
  expiresAt: Timestamp
}

/**
 * The PDF a fax message carries.
 *
 * `mediaUrl` downloads it without an API key until `expiresAt`, at most an
 * hour after the read that produced it. Each read of the message mints a fresh
 * URL, and once the document itself is gone only `fileUuid` remains.
 */
export interface MessageDocument {
  fileUuid: FileUuid
  mediaUrl?: string
  expiresAt?: Timestamp
}

/**
 * One SMS or fax, sent or received.
 *
 * The name predates fax; {@link Message} is the same type.
 */
export interface SmsMessage {
  messageUuid: MessageUuid
  channel: MessageChannel
  direction: MessageDirection
  /** On a received fax, absent when the sender is unknown. */
  from?: string
  to?: E164
  /** The text of an SMS. */
  text?: string
  /** The document of a fax. */
  document?: MessageDocument
  /** Pages in a fax. */
  pages?: number
  /**
   * Pages the recipient received, counted from the first. A fax that did not
   * complete may have delivered some, so check this before sending it again.
   */
  pagesDelivered?: number
  /** Absent on a received fax, which has neither status. */
  sendingStatus: MessageSendingStatus
  /** Absent on a received fax, which has neither status. */
  deliveryStatus: MessageDeliveryStatus
  createdAt: Timestamp
  updatedAt?: Timestamp
}

/** An SMS or a fax. */
export type Message = SmsMessage

// ----------------------------------------------------------------- payments

/** `card_` followed by a lowercase v4 UUID. Never the digits. */
export type CardUuid = string
/** `cvv_` followed by a lowercase v4 UUID. Never the digits. */
export type CvvUuid = string

/**
 * How to collect card or CVV digits from the caller.
 *
 * Every field except the prompt is required by the endpoint, so all of them are
 * sent. The digits never reach this library, your server or your logs; the
 * collection happens inside the platform's trusted path and reports back an
 * opaque reference.
 */
export interface PaymentCollectOptions {
  /** 1000 to 300000 ms. Long enough for someone to find their card. */
  firstDigitTimeoutMs: number
  /** 100 to 10000 ms. */
  betweenDigitsTimeoutMs: number
  /** May be empty to disable terminators, but the field itself is required. */
  terminators: DtmfTerminator[]
  /**
   * WAV or MP3 URLs played before collecting. **At most four**, down from 128
   * on 2026-09-02. Over the cap the platform answers only
   * `The "prompt_files" field is invalid`, so the library checks the length
   * itself and names the number.
   */
  promptFiles?: string[]
}

export type PaymentCurrency = 'ils' | (string & {})
export type PaymentProvider = 'nedarim' | (string & {})

export interface ChargeOptions {
  /** From `payment.card.collected`. Single-use. */
  cardUuid: CardUuid
  /** From `payment.cvv.collected`. Single-use. */
  cvvUuid: CvvUuid
  /** 1 to 12. */
  expMonth: number
  /** Four digits, 2000 to 9999. */
  expYear: number
  /**
   * **Major currency units, so shekels for `ils`.** `18` is eighteen shekels.
   *
   * At most two decimal places: `18`, `18.5` and `18.55` are all accepted,
   * `18.555` is rejected rather than rounded. Must be greater than zero.
   *
   * A provider may be stricter than the platform. Nedarim currently settles
   * **whole shekels only**, so `18.5` passes validation here and at the gateway
   * and then fails at the provider - which costs you the charge's card and CVV
   * references, since the first provider attempt consumes them. Round before
   * you call if you are on Nedarim. That rule is documented rather than
   * enforced here on purpose: this field carried a wrong local rule until
   * 2026-09-07 precisely because a provider constraint had been encoded as a
   * platform one.
   */
  amount: number
  currency: PaymentCurrency
  provider: PaymentProvider
  /** Seven digits, assigned to your application. Not a secret. */
  terminalNumber: string
  /**
   * What the charge is for, in the merchant's own vocabulary. Required for
   * `nedarim` since 2026-09-07.
   */
  category: string
  /** The payer's name. Required for `nedarim` since 2026-09-07. */
  customerName: string
  /** The payer's address. Required for `nedarim` since 2026-09-07. */
  customerAddress: string
  /** Optional since 2026-09-07. */
  customerEmail?: string
  /** Optional since 2026-09-07. */
  customerPhone?: string
  /** Free text kept with the transaction. Optional since 2026-09-07. */
  note?: string
}

// ------------------------------------------------------------ app configuration

/**
 * The application's limits. For every monthly quota, `0` means unlimited, not
 * none: that changed on 2026-10-18, when `0` stopped meaning "the default of
 * 10,000". Usage is counted either way.
 */
export interface AppLimits {
  /** Null when the app has no cap on rooms, since 2026-11-29. */
  maxRooms: number | null
  /** Null when the platform imposes no per-room cap on this app. */
  maxParticipantsPerRoom: number | null
  /** Connected minutes per calendar month, inbound and outbound together. */
  monthlyCallMinutes: number
  /** Outbound dial attempts per calendar month. */
  monthlyDialAttempts: number
  /**
   * SMS quota units per calendar month, counted in `Asia/Jerusalem`. A unit is
   * 70 characters, not one message: see `smsQuotaUnits`. Default 3,000.
   */
  monthlyMessages: number
  /**
   * Always null now.
   *
   * @deprecated The platform removed the concurrent dial setup limit, and this
   * field with it, on 2026-11-08. Dials are no longer refused for it.
   */
  maxConcurrentDialSetups: number | null
}

/**
 * Everything the platform will tell an application about itself.
 *
 * Worth reading at start-up rather than hard-coding: `outboundCallerIds` is the
 * list a dial's `from` is checked against, `smsIdentities` is the same for a
 * message's `from`, and both are provisioning state that changes without a
 * deployment of yours.
 */
export interface AppConfiguration {
  appUuid: string
  /** Null when no endpoint is configured, in which case no webhooks are sent. */
  webhookUrl: string | null
  /** Event names this app has asked not to receive. */
  blockedWebhookEvents: string[]
  inboundPhoneNumbers: E164[]
  outboundCallerIds: E164[]
  smsIdentities: string[]
  /** Numbers the app may send faxes from, since 2026-11-18. */
  faxNumbers: E164[]
  /** Numbers whose received faxes reach the app, since 2026-11-20. */
  inboundFaxNumbers: E164[]
  limits: AppLimits
}
