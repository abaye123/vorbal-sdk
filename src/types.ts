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

/** Lowercase RFC 4122 v4. Sent as the `Operation-Id` header. */
export type OperationId = string

export type SessionUuid = string
export type RoomId = string
export type RecordingUuid = string

// ----------------------------------------------------------------- sessions

export type SessionState = 'new' | 'connecting' | 'ringing' | 'early_media' | 'answered' | 'ended'

export type SessionType = 'phone_in' | 'phone_out' | 'sip' | 'webrtc' | 'websocket' | 'unknown'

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
  createdAt: Timestamp
}

export interface SessionDetails extends Omit<SessionSummary, 'state'> {
  /** The detail endpoint names this field `status` rather than `state`. */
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

export interface DialOptions {
  to: E164
  /** Must be on the app's caller-ID allow-list, otherwise the dial is rejected with 403. */
  from: E164
  /**
   * Measured from the moment the request is accepted, not from first ring.
   * Call setup consumes part of it, so the callee hears fewer rings than this.
   */
  ringTimeoutSec: number
  /** Post-answer cap on total call length. */
  maxDurationSec: number
}

// ----------------------------------------------------------------- playback

/**
 * Only WAV is supported for finite files. MP3 is listed as planned.
 * The gateway fetches and validates each URL before admitting the command, so
 * an unreachable file fails synchronously and emits no webhook.
 */
export interface PlayFiles {
  type: 'files'
  /** Played back to back as one continuous playlist. */
  urls: string[]
  /** Only valid with exactly one file. */
  offsetMs?: number
}

/** A single live HTTP/HTTPS stream, played until replaced or stopped. */
export interface PlayStream {
  type: 'stream'
  url: string
}

/** Indefinite silence. Useful to hold the line open. */
export interface PlaySilence {
  type: 'silence'
}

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
  /** RE2 syntax, no whitespace, at most 256 characters. A mismatch yields `invalid`. */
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
 * Output is 8 kHz mono WAV with both legs mixed. The format is not configurable.
 */
export interface RecordingOptions {
  enableVoiceActivityEvents?: boolean
  /** Required whenever voice activity events are enabled. */
  voiceActivity?: VoiceActivityConfig
}

export interface VoiceActivityConfig {
  /** Roughly 25 for noisy environments, 50 for ordinary calls, 75 for quiet ones. */
  sensitivity: number
  /** Minimum continuous speech before `recording.speech.started`. */
  speechDurationMs: number
  /** Continuous silence before `recording.speech.ended`. From 20 ms up to an hour. */
  silenceDurationMs: number
}

// -------------------------------------------------------------------- rooms

/** Member volume runs 1 to 9, where 5 is unchanged. */
export type MemberVolume = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9

/**
 * Room playback volume runs 0 to 200, where 100 is unchanged and 0 mutes.
 * Deliberately a plain number: enumerating 201 values would help nobody.
 */
export type RoomPlaybackVolume = number

/** `out` is how loudly the member hears the room, `in` is how loudly they are heard. */
export type VolumeDirection = 'in' | 'out' | 'both'

export interface RoomSummary {
  roomId: RoomId
  memberCount: number
  createdAt: Timestamp
}

export interface RoomStatus extends RoomSummary {
  playbackStatus: PlaybackStatus
  playbackUrls: string[]
  playbackOperationUuid: OperationId
  playbackVolume: RoomPlaybackVolume
}

export interface RoomMember {
  uuid: SessionUuid
  muted: boolean
}

// ----------------------------------------------------------- websocket relay

/**
 * Supported profiles, per direction:
 *   pcm_s16le at 8000, 16000 or 24000 Hz
 *   mulaw     at 8000 Hz only, announced but not yet deployed
 *
 * Modelled as a union so an unsupported pairing fails to compile rather than
 * being rejected mid-call.
 *
 * `mulaw` is documented in the changelog and in the Formats page, but as of
 * 2026-08-20 the gateway rejects it during body validation with
 * `400 Invalid request body`, and the published OpenAPI enum lists `pcm_s16le`
 * alone. It is kept in the union because the intent is clearly published and it
 * would otherwise be a breaking change to add later; prefer `pcm_s16le` until
 * a changelog entry confirms the rollout.
 */
// prettier-ignore
// One variant per line: the pairing of encoding and sample rate is the whole
// point of the union, and a single folded line hides it.
export type RelayAudioFormat =
  | { encoding: 'pcm_s16le'; sampleRate: 8000 | 16000 | 24000 }
  | { encoding: 'mulaw'; sampleRate: 8000 }

export interface RelayMediaFormat {
  /** Audio the platform sends from the session to your server. */
  fromSession: RelayAudioFormat
  /** Audio your server sends into the session. */
  toSession: RelayAudioFormat
}

export interface RelayOptions {
  /**
   * Must be canonical: `wss://host:443/path`, with an explicit port and no
   * query string. The host must resolve to a public address.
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
  status: 'in_progress' | 'completed' | (string & {})
  /** Present when the session was already terminal as the request arrived. */
  alreadyEnded?: true
}

export interface DialAck {
  sessionUuid: SessionUuid
  status: 'dialing' | (string & {})
}
