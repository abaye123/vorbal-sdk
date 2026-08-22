import type {
  CollectStatus,
  E164,
  HangupBy,
  HangupCause,
  OperationId,
  RecordingUuid,
  RoomId,
  SessionType,
  SessionUuid,
  Timestamp,
} from '../types.js'

/**
 * Typed webhook events.
 *
 * Everything is camelCase here while the wire format is snake_case. The
 * normaliser in `normalise.ts` performs the single conversion, so application
 * code never has to think about which convention it is looking at.
 *
 * Every event carries `aud`, `event` and `timestamp`. `aud` is validated by
 * the handler before an event ever reaches a listener, so by the time you see
 * one it is known to be addressed to your application.
 */

export interface EventBase {
  /** The application this delivery is addressed to. Already verified. */
  aud: string
  /** Emission time. Event-time metadata, not a total-order key. */
  timestamp: Timestamp
  /** Stable id of the logical delivery, used for deduplication. */
  webhookId: string | null
}

// ------------------------------------------------------------------ sessions

export interface SessionCreatedEvent extends EventBase {
  event: 'session.created'
  sessionUuid: SessionUuid
  callerId: E164
  did: E164
  type: SessionType
}

export interface SessionRingingStartedEvent extends EventBase {
  event: 'session.ringing_started'
  sessionUuid: SessionUuid
}

/** SIP 183 early audio. Explicitly not an answer. */
export interface SessionEarlyMediaStartedEvent extends EventBase {
  event: 'session.early_media_started'
  sessionUuid: SessionUuid
}

/** Fires exactly once, and only on a true SIP 200 OK answer. */
export interface SessionAnsweredEvent extends EventBase {
  event: 'session.answered'
  sessionUuid: SessionUuid
}

/** The single terminal event for a session, emitted whether or not it answered. */
export interface SessionEndedEvent extends EventBase {
  event: 'session.ended'
  sessionUuid: SessionUuid
  answered: boolean
  hangupCause: HangupCause
  hangupBy: HangupBy
  /** Human-readable and subject to change. Branch on `hangupCause` instead. */
  hangupDescription: string
  /** Zero for pre-answer terminations. */
  durationSeconds: number
}

// ---------------------------------------------------------------------- DTMF

/** One key press. Fires for every key, whether or not a collection is active. */
export interface DtmfReceivedEvent extends EventBase {
  event: 'dtmf.received'
  sessionUuid: SessionUuid
  digit: string
  durationMs: number
}

/** The aggregated result of one collect cycle. */
export interface DigitsCollectedEvent extends EventBase {
  event: 'digits.collected'
  sessionUuid: SessionUuid
  operationUuid: OperationId
  digits: string
  terminator: string
  status: CollectStatus
}

// ------------------------------------------------------------------ playback

/** Fires at true sound-start, not on admission. Useful to measure start latency. */
export interface PlaybackStartedEvent extends EventBase {
  event: 'playback.started'
  sessionUuid: SessionUuid
  operationUuid: OperationId
  urls: string[]
}

export interface PlaybackStoppedEvent extends EventBase {
  event: 'playback.stopped'
  sessionUuid: SessionUuid
  /** Retains the originating play command's id, even when a later stop caused it. */
  operationUuid: OperationId
  urls: string[]
  offsetMs?: number
  durationMs?: number
}

export interface PlaybackFailedEvent extends EventBase {
  event: 'playback.failed'
  sessionUuid: SessionUuid
  operationUuid: OperationId
  reason: string
  urls: string[]
}

// ----------------------------------------------------------------- recording

/**
 * Audio is confirmed to be reaching durable storage.
 * `pullUrl` is the whole recording so far and can be fetched while recording
 * continues; `liveUrl` is a non-seekable live tail. Both are signed and expire.
 */
export interface RecordingBecameAvailableEvent extends EventBase {
  event: 'recording.became_available'
  sessionUuid?: SessionUuid
  roomId?: RoomId
  recordingUuid: RecordingUuid
  operationUuid: OperationId
  pullUrl: string
  liveUrl?: string
  expiresAt: Timestamp
}

export interface RecordingEndedEvent extends EventBase {
  event: 'recording.ended'
  sessionUuid?: SessionUuid
  roomId?: RoomId
  recordingUuid: RecordingUuid
  /** Carries the originating start command's id, even when a stop caused it. */
  operationUuid: OperationId
  pullUrl: string
  expiresAt: Timestamp
  duration?: number
}

export interface RecordingFailedEvent extends EventBase {
  event: 'recording.failed'
  sessionUuid: SessionUuid
  recordingUuid: RecordingUuid
  operationUuid: OperationId
  error: string
  pullUrl: string
}

export interface RecordingSpeechStartedEvent extends EventBase {
  event: 'recording.speech.started'
  sessionUuid: SessionUuid
  recordingUuid: RecordingUuid
  operationUuid: OperationId
  /** Omitted for the first speech interval of a recording. */
  precedingSilenceDurationMs?: number
}

export interface RecordingSpeechEndedEvent extends EventBase {
  event: 'recording.speech.ended'
  sessionUuid: SessionUuid
  recordingUuid: RecordingUuid
  operationUuid: OperationId
}

// --------------------------------------------------------------------- rooms

export interface RoomCreatedEvent extends EventBase {
  event: 'room.created'
  roomId: RoomId
  appUuid: string
}

export interface RoomDeletedEvent extends EventBase {
  event: 'room.deleted'
  roomId: RoomId
  appUuid: string
  reason: string
}

export interface RoomMemberJoinedEvent extends EventBase {
  event: 'room.member.joined'
  roomId: RoomId
  sessionUuid: SessionUuid
}

export interface RoomMemberLeftEvent extends EventBase {
  event: 'room.member.left'
  roomId: RoomId
  sessionUuid: SessionUuid
  reason: string
}

export interface RoomMemberMutedEvent extends EventBase {
  event: 'room.member.muted'
  roomId: RoomId
  sessionUuid: SessionUuid
}

export interface RoomMemberUnmutedEvent extends EventBase {
  event: 'room.member.unmuted'
  roomId: RoomId
  sessionUuid: SessionUuid
}

export interface RoomMemberVoiceActivityEvent extends EventBase {
  event: 'room.member.voice_activity_changed'
  roomId: RoomId
  sessionUuid: SessionUuid
  talking: boolean
}

export interface RoomPlaybackEndedEvent extends EventBase {
  event: 'room.playback.ended'
  roomId: RoomId
  operationUuid: OperationId
  urls: string[]
  reason: string
}

export interface RoomPlaybackFailedEvent extends EventBase {
  event: 'room.playback.failed'
  roomId: RoomId
  operationUuid: OperationId
  urls: string[]
  error: string
}

// ----------------------------------------------------------- websocket relay

/**
 * The relay events were renamed from `websocket.*` to `websocket_relay.*`.
 * The webhook reference pages and the changelog currently disagree on this, so
 * the normaliser accepts both spellings and reports the newer one.
 */
export interface RelayConnectedEvent extends EventBase {
  event: 'websocket_relay.connected'
  sessionUuid: SessionUuid
  operationUuid?: OperationId
}

export interface RelayDisconnectedEvent extends EventBase {
  event: 'websocket_relay.disconnected'
  sessionUuid: SessionUuid
  operationUuid?: OperationId
  code?: number
  reason?: string
}

/**
 * Why the relay could not be established.
 *
 * Added 2026-08-20 as a closed, stable enum. Before it, the only signals were
 * `error` (two broad categories) and `http_status`, which is `0` for anything
 * that fails before a handshake response - so a DNS failure, a TLS failure and
 * a codec mismatch were indistinguishable.
 *
 * It is optional here because the platform may still emit events without it,
 * and because the published event page had not caught up at the time of
 * writing. Treat a missing `reason` as "not classified" rather than assuming
 * one, and keep any handling of `error` you already have.
 */
export type RelayFailureReason =
  /** The session's own codec cannot be carried in the profile you asked for. */
  | 'session_codec_unsupported'
  /** The host did not resolve, or nothing accepted a connection. */
  | 'destination_unreachable'
  /** A connection was made but TLS did not complete. */
  | 'tls_failed'
  /** Your server answered the upgrade and refused it. */
  | 'handshake_rejected'
  /** The session was not in a state that permits a relay. */
  | 'relay_precondition_failed'
  | (string & {})

export interface RelayFailedEvent extends EventBase {
  event: 'websocket_relay.failed'
  sessionUuid: SessionUuid
  operationUuid?: OperationId
  /** Zero when no HTTP response was received at all, i.e. a connection-level failure. */
  httpStatus?: number
  error: string
  /** Since 2026-08-20. Absent on older deployments; do not require it. */
  reason?: RelayFailureReason
}

export interface RelayAudioCompletedEvent extends EventBase {
  event: 'websocket_relay.audio_playback_completed'
  sessionUuid: SessionUuid
  operationUuid?: OperationId
  playedMs: number
}

// ------------------------------------------------------------------- unknown

/**
 * Anything the library does not model yet.
 *
 * New event names must not break a running integration, so they arrive here
 * with the raw payload intact rather than being dropped.
 */
export interface UnknownEvent extends EventBase {
  event: string
  raw: Record<string, unknown>
}

// --------------------------------------------------------------------- union

export type VoiceEvent =
  | SessionCreatedEvent
  | SessionRingingStartedEvent
  | SessionEarlyMediaStartedEvent
  | SessionAnsweredEvent
  | SessionEndedEvent
  | DtmfReceivedEvent
  | DigitsCollectedEvent
  | PlaybackStartedEvent
  | PlaybackStoppedEvent
  | PlaybackFailedEvent
  | RecordingBecameAvailableEvent
  | RecordingEndedEvent
  | RecordingFailedEvent
  | RecordingSpeechStartedEvent
  | RecordingSpeechEndedEvent
  | RoomCreatedEvent
  | RoomDeletedEvent
  | RoomMemberJoinedEvent
  | RoomMemberLeftEvent
  | RoomMemberMutedEvent
  | RoomMemberUnmutedEvent
  | RoomMemberVoiceActivityEvent
  | RoomPlaybackEndedEvent
  | RoomPlaybackFailedEvent
  | RelayConnectedEvent
  | RelayDisconnectedEvent
  | RelayFailedEvent
  | RelayAudioCompletedEvent
  | UnknownEvent

/** Every event name the library models, for filtering and validation. */
export type VoiceEventName = Exclude<VoiceEvent, UnknownEvent>['event']

/** Narrows the union to one member by name. */
export type EventOf<N extends VoiceEventName> = Extract<VoiceEvent, { event: N }>

export const KNOWN_EVENT_NAMES = [
  'session.created',
  'session.ringing_started',
  'session.early_media_started',
  'session.answered',
  'session.ended',
  'dtmf.received',
  'digits.collected',
  'playback.started',
  'playback.stopped',
  'playback.failed',
  'recording.became_available',
  'recording.ended',
  'recording.failed',
  'recording.speech.started',
  'recording.speech.ended',
  'room.created',
  'room.deleted',
  'room.member.joined',
  'room.member.left',
  'room.member.muted',
  'room.member.unmuted',
  'room.member.voice_activity_changed',
  'room.playback.ended',
  'room.playback.failed',
  'websocket_relay.connected',
  'websocket_relay.disconnected',
  'websocket_relay.failed',
  'websocket_relay.audio_playback_completed',
] as const satisfies readonly VoiceEventName[]

/** True when the event is one the library models. */
export function isKnownEvent(event: VoiceEvent): event is Exclude<VoiceEvent, UnknownEvent> {
  return (KNOWN_EVENT_NAMES as readonly string[]).includes(event.event)
}

/**
 * Hangup causes the docs mark as worth retrying.
 * `carrier_congested` is transient; `carrier_unreachable` is not.
 */
export function isRetryableHangup(cause: HangupCause): boolean {
  return cause === 'carrier_congested'
}
