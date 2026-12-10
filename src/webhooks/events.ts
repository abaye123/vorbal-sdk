import type {
  CardUuid,
  CollectStatus,
  CvvUuid,
  E164,
  HangupBy,
  HangupCause,
  MessageDeliveryStatus,
  MessageUuid,
  OperationId,
  PaymentCurrency,
  PaymentProvider,
  RecordingUuid,
  RoomAudience,
  RoomId,
  SessionType,
  SessionUuid,
  Timestamp,
  VolumeDirection,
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
  /**
   * Who the call is from. For an inbound call that is the caller; since
   * 2026-09-02 an outbound call created by `sessions.dial()` reports the
   * originating number here, so the field means "the originating end" in both
   * directions rather than "the far end".
   */
  callerId: E164
  /**
   * The number dialled. Inbound, that is your own DID; outbound, since
   * 2026-09-02, it is the destination. Reading it as "our number" is the
   * mistake this pair invites.
   */
  did: E164
  /**
   * Since 2026-09-02 an outbound session is classified `phone_out` on creation
   * rather than being indistinguishable from an inbound one. Worth branching on
   * before reading `callerId` and `did`.
   */
  type: SessionType
  /** The browser client identity, on a `webrtc` session. Since 2026-11-05. */
  identity?: string
}

export interface SessionRingingStartedEvent extends EventBase {
  event: 'session.ringing_started'
  sessionUuid: SessionUuid
  /** On every Session event since 2026-11-12. */
  type: SessionType
}

/** SIP 183 early audio. Explicitly not an answer. */
export interface SessionEarlyMediaStartedEvent extends EventBase {
  event: 'session.early_media_started'
  sessionUuid: SessionUuid
  /** On every Session event since 2026-11-12. */
  type: SessionType
}

/**
 * The Session became `established` for the first time.
 *
 * For a phone or WebRTC call that is a true answer, a SIP 200 OK; for a
 * standalone WebSocket Session it is your server accepting the first
 * connection. `type` tells the two apart: `websocket` means the connection,
 * anything else means the call was answered. Fires at most once, and never for
 * a call that is not answered, which ends with `session.ended` and
 * `answered: false` instead. A recovered WebSocket connection reports
 * `session.reconnected`, not a second one of these.
 *
 * Replaced `session.answered` and `websocket.connected` on 2026-11-05. It does
 * not mean audio is flowing or has been heard.
 */
export interface SessionEstablishedEvent extends EventBase {
  event: 'session.established'
  sessionUuid: SessionUuid
  type: SessionType
  /**
   * Present only when the platform can tie the transition to one pending
   * command. Use it to correlate, not as proof that the command alone caused it.
   */
  operationUuid?: OperationId
}

/**
 * An established WebSocket Session lost its connection and is trying to
 * recover, for up to 30 seconds. Not an ending: `session.reconnected` or
 * `session.ended` follows. Added 2026-11-05; `type` is always `websocket`.
 */
export interface SessionReconnectingEvent extends EventBase {
  event: 'session.reconnecting'
  sessionUuid: SessionUuid
  type: SessionType
}

/**
 * A WebSocket Session recovered and is `established` again. Can fire once per
 * recovery. Audio lost meanwhile is not replayed, so restore your own state.
 * Added 2026-11-05; `type` is always `websocket`.
 */
export interface SessionReconnectedEvent extends EventBase {
  event: 'session.reconnected'
  sessionUuid: SessionUuid
  type: SessionType
}

/**
 * The pre-2026-11-05 name of {@link SessionEstablishedEvent} for a phone call.
 *
 * The platform no longer sends it. The library treats it as an alias of
 * `session.established`, so a listener or wait registered on this name is still
 * woken, by the new event. Note that the new event also fires for WebSocket
 * Sessions, which this one never did: check `type` if that matters.
 *
 * @deprecated Use {@link SessionEstablishedEvent}.
 */
export interface SessionAnsweredEvent extends EventBase {
  event: 'session.answered'
  sessionUuid: SessionUuid
  type?: SessionType
  operationUuid?: OperationId
}

/** The single terminal event for a session, emitted whether or not it answered. */
export interface SessionEndedEvent extends EventBase {
  event: 'session.ended'
  sessionUuid: SessionUuid
  /** On every Session event since 2026-11-12. */
  type: SessionType
  answered: boolean
  hangupCause: HangupCause
  /**
   * Which end of the call, not which program: on an outbound call your own side
   * is the `caller`, so `call.hangup()` there reports `caller` (seen live on
   * 2026-12-10).
   */
  hangupBy: HangupBy
  /** Human-readable and subject to change. Branch on `hangupCause` instead. */
  hangupDescription: string
  /** Zero for pre-answer terminations. */
  durationSeconds: number
}

/**
 * The session was put on hold.
 *
 * Observed state, not a command: there is no hold endpoint, and the platform
 * emits this when the far end or the network places the call on hold. Added
 * 2026-08-30.
 */
export interface SessionHeldEvent extends EventBase {
  event: 'session.held'
  sessionUuid: SessionUuid
  /** On every Session event since 2026-11-12. */
  type: SessionType
}

/**
 * The counterpart to {@link SessionHeldEvent}. Also observed, not commanded.
 * Not a recovered connection: that is {@link SessionReconnectedEvent}.
 */
export interface SessionResumedEvent extends EventBase {
  event: 'session.resumed'
  sessionUuid: SessionUuid
  /** On every Session event since 2026-11-12. */
  type: SessionType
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
  /** With `status: 'invalid'` this is the input that failed validation, since 2026-11-24; it was always empty before. */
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
  /**
   * What is playing. **Empty for `push` playback**, since 2026-09-03, because
   * there is no URL to name: the audio arrives through the ingest target. An
   * empty array here is normal, not a failure to resolve a source.
   */
  urls: string[]
}

export interface PlaybackStoppedEvent extends EventBase {
  event: 'playback.stopped'
  sessionUuid: SessionUuid
  /** Retains the originating play command's id, even when a later stop caused it. */
  operationUuid: OperationId
  urls: string[]
  /**
   * Where the single file stopped. Absent for a playlist of several URLs since
   * 2026-11-11, because it only ever described one file of the list without
   * saying which: treat absence as unknown, not zero, and follow a list
   * through its `playback.file.ended` events.
   */
  offsetMs?: number
  /** Whether `offsetMs` is an estimate, as every MP3 seek is since 2026-11-08. Single file only. */
  offsetEstimated?: boolean
  /** Audio read for the single file. Absent for a playlist since 2026-11-11. */
  durationMs?: number
}

/**
 * One file of a finite playlist finished or was stopped part way through.
 *
 * Added 2026-10-18. Fires once per file that actually started, single-file
 * requests included, and always before the operation's terminal
 * `playback.stopped` or `playback.failed`. A file that failed or never started
 * has none, and silence, live streams and pushed audio never emit it. Use it to
 * follow progress through a playlist; the terminal event is still what says
 * how the operation ended.
 */
export interface PlaybackFileEndedEvent extends EventBase {
  event: 'playback.file.ended'
  sessionUuid: SessionUuid
  /** The original play command's id, including when a later stop ended the file. */
  operationUuid: OperationId
  /** Zero-based index into the `urls` of the play request. */
  fileIndex: number
  /** The URL as you supplied it. */
  url: string
  reason: PlaybackFileEndReason
}

/** `stopped` means playback was stopped while this file was playing. */
export type PlaybackFileEndReason = 'completed' | 'stopped' | (string & {})

/**
 * What went wrong with a playback, in broad terms.
 *
 * Until 2026-11-23 this travelled in `reason`. `media_unavailable` also covers
 * a first file whose server was unreachable or refused access since
 * 2026-11-24, which used to be `preparation_failed`; `404` and `410` stay
 * `file_not_found`.
 */
export type PlaybackError =
  | 'media_unavailable'
  | 'file_not_found'
  | 'preparation_failed'
  | 'no_active_playback'
  | 'timeout'
  | (string & {})

/** The specific cause of a failed `type: stream` playback, since 2026-11-23. */
export type StreamFailureReason =
  | 'unsupported_format'
  | 'source_unavailable'
  | 'startup_timeout'
  | 'idle_timeout'
  | 'decode_failed'
  | (string & {})

/**
 * A playback failed.
 *
 * **Breaking on 2026-11-23**: the value `reason` used to carry moved to
 * `error`, matching `websocket.failed`, and `reason` became an optional, more
 * specific cause for live streams. Read `error` where you read `reason`.
 */
export interface PlaybackFailedEvent extends EventBase {
  event: 'playback.failed'
  sessionUuid: SessionUuid
  operationUuid: OperationId
  /** The broad category: the value `reason` carried before 2026-11-23. */
  error: PlaybackError
  /** The specific cause of a live stream failure, when there is one. */
  reason?: StreamFailureReason
  urls: string[]
}

// ----------------------------------------------------------------- recording

/**
 * The URL field carrying recorded audio.
 *
 * It was `pull_url` until 2026-08-29, when it was renamed to `media_url` across
 * both API responses and webhook payloads, with no compatibility alias. The old
 * name is kept here, optional and deprecated, for one reason only: a delivery
 * that was emitted before the rename and is being retried now still arrives
 * spelled the old way, and a redelivery is exactly the moment you least want an
 * undefined URL. Read `mediaUrl`, and expect `pullUrl` to disappear.
 */
interface RecordingMedia {
  mediaUrl: string
  /** @deprecated Renamed to `mediaUrl` on 2026-08-29. Present only on old redeliveries. */
  pullUrl?: string
}

/**
 * Audio is confirmed to be reaching durable storage.
 * `mediaUrl` is the whole recording so far and can be fetched while recording
 * continues; `liveUrl` is a non-seekable live tail that joins at the live edge
 * rather than replaying. Both are signed and expire, by default 24 hours after
 * the event, and fetching one does not extend its window.
 */
export interface RecordingBecameAvailableEvent extends EventBase, RecordingMedia {
  event: 'recording.became_available'
  sessionUuid?: SessionUuid
  roomId?: RoomId
  recordingUuid: RecordingUuid
  operationUuid: OperationId
  liveUrl?: string
  expiresAt: Timestamp
}

export interface RecordingEndedEvent extends EventBase, RecordingMedia {
  event: 'recording.ended'
  sessionUuid?: SessionUuid
  roomId?: RoomId
  recordingUuid: RecordingUuid
  /** Carries the originating start command's id, even when a stop caused it. */
  operationUuid: OperationId
  /** A freshly minted URL with its own download window, not the earlier one. */
  expiresAt: Timestamp
  /**
   * Whole seconds of wall clock. Counts masked stretches only when the
   * recording was created with `includeGaps`, so this can be shorter than the
   * call without anything having gone wrong.
   */
  duration?: number
}

/**
 * A recording failed, and this is its last event: no `recording.ended` follows.
 *
 * Since 2026-11-11 it is not Session-only. A recording the platform cannot
 * confirm within about ten seconds is cancelled with this event, and a room
 * recording reports it too, with `roomId` in place of `sessionUuid` and an
 * empty `mediaUrl`. Create a new recording to keep recording.
 */
export interface RecordingFailedEvent extends EventBase {
  event: 'recording.failed'
  /** Present for a Session recording. */
  sessionUuid?: SessionUuid
  /** Present for a room recording. */
  roomId?: RoomId
  recordingUuid: RecordingUuid
  operationUuid: OperationId
  error: string
  /** Optional here, unlike the other two: a recording can fail before any audio exists. */
  mediaUrl?: string
  /** @deprecated Renamed to `mediaUrl` on 2026-08-29. */
  pullUrl?: string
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

export interface RoomParticipantJoinedEvent extends EventBase {
  event: 'room.participant.joined'
  roomId: RoomId
  sessionUuid: SessionUuid
}

export interface RoomParticipantLeftEvent extends EventBase {
  event: 'room.participant.left'
  roomId: RoomId
  sessionUuid: SessionUuid
  reason: string
}

/**
 * A participant's audience changed and is in effect.
 *
 * Fires for a `room/audience` change, for a `participants` audience requested
 * at join once it takes effect, when a recipient's `volume` changes, and when
 * a listed participant leaves and drops out of the list. A request for the
 * audience already in effect emits nothing. Added 2026-11-04, replacing
 * `room.participant.muted` and `room.participant.unmuted`.
 */
export interface RoomParticipantAudienceChangedEvent extends EventBase {
  event: 'room.participant.audience_changed'
  roomId: RoomId
  sessionUuid: SessionUuid
  /** The complete new audience, without any listed Session that was dropped. */
  audience: RoomAudience
}

/**
 * A `participants` audience could not be put fully in effect
 * (`execution_failed`), or a listed participant stopped hearing it later
 * (`audience_lost`). A failure never makes the participant audible to the whole
 * room. Added 2026-11-05.
 */
export interface RoomParticipantAudienceChangeFailedEvent extends EventBase {
  event: 'room.participant.audience_change_failed'
  roomId: RoomId
  sessionUuid: SessionUuid
  reason: 'execution_failed' | 'audience_lost' | (string & {})
  /** The audience actually in effect. */
  audience: RoomAudience
  /** The listed participants that do not hear the participant. */
  failedParticipants: SessionUuid[]
}

/**
 * @deprecated Retired on 2026-11-04 for {@link RoomParticipantAudienceChangedEvent}
 * with `audience.type === 'nobody'`. Kept so a late retry still parses; it is
 * not aliased, because the new event also reports unmuting and whispers.
 */
export interface RoomParticipantMutedEvent extends EventBase {
  event: 'room.participant.muted'
  roomId: RoomId
  sessionUuid: SessionUuid
}

/**
 * @deprecated Retired on 2026-11-04 for {@link RoomParticipantAudienceChangedEvent}
 * with `audience.type === 'everyone'`.
 */
export interface RoomParticipantUnmutedEvent extends EventBase {
  event: 'room.participant.unmuted'
  roomId: RoomId
  sessionUuid: SessionUuid
}

/**
 * A member's volume was changed.
 *
 * Since 2026-08-30 a `/room/volume` command reports its result through exactly
 * one terminal webhook: this or {@link RoomParticipantVolumeChangeFailedEvent},
 * never both. Room-wide webhooks are also delivered in order per room as of the
 * same date, so a pair of volume changes cannot arrive reversed.
 *
 * The direction names here follow the 2026-08-30 rename: `from_member` and
 * `to_member` rather than `in` and `out`.
 */
export interface RoomParticipantVolumeChangedEvent extends EventBase {
  event: 'room.participant.volume_changed'
  roomId: RoomId
  sessionUuid: SessionUuid
  volume?: number
  direction?: VolumeDirection
  /** Which directions actually took effect, when the platform reports them. */
  appliedDirections?: VolumeDirection[]
}

/** A full or partial failure to apply a volume change. */
export interface RoomParticipantVolumeChangeFailedEvent extends EventBase {
  event: 'room.participant.volume_change_failed'
  roomId: RoomId
  sessionUuid: SessionUuid
  volume?: number
  direction?: VolumeDirection
  /** Present on a partial failure: these directions did not take effect. */
  failedDirections?: VolumeDirection[]
  reason?: string
}

export interface RoomParticipantVoiceActivityEvent extends EventBase {
  event: 'room.participant.voice_activity_changed'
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

/**
 * The room counterpart of {@link PlaybackFileEndedEvent}, added the same day.
 *
 * With `loop: true` every completed repeat fires it again for the same
 * `fileIndex`, so it is not a count of distinct files.
 */
export interface RoomPlaybackFileEndedEvent extends EventBase {
  event: 'room.playback.file.ended'
  roomId: RoomId
  operationUuid: OperationId
  fileIndex: number
  url: string
  reason: PlaybackFileEndReason
}

export interface RoomPlaybackFailedEvent extends EventBase {
  event: 'room.playback.failed'
  roomId: RoomId
  operationUuid: OperationId
  urls: string[]
  error: PlaybackError
  /** The specific cause of a live stream failure, since 2026-11-23. */
  reason?: StreamFailureReason
}

// ---------------------------------------------------------------- websocket

/**
 * The lifecycle of a standalone WebSocket session.
 *
 * These are the `websocket.*` events. This library reported them as
 * `websocket_relay.*` for a while, on the reading that the relay was the newer
 * spelling; the migration announced on 2026-08-24 settled it the other way, and
 * `websocket.*` is the name the platform uses. The `websocket_relay.*`
 * interfaces below are kept as deprecated aliases.
 *
 * Delivery of all four was broken until 2026-08-31 and is now fixed, so an
 * integration written against them before that date may never have seen one
 * arrive. If you concluded they did not fire, try again.
 *
 * `websocket.connected` itself was retired on 2026-11-05: a standalone
 * WebSocket Session now reports its connection with `session.established`,
 * `type: 'websocket'`. Kept so a delivery already in flight still parses.
 *
 * @deprecated Use {@link SessionEstablishedEvent}.
 */
export interface WebsocketConnectedEvent extends EventBase {
  event: 'websocket.connected'
  sessionUuid: SessionUuid
  operationUuid?: OperationId
}

/** An established connection closed. A `session.ended` follows. */
export interface WebsocketDisconnectedEvent extends EventBase {
  event: 'websocket.disconnected'
  sessionUuid: SessionUuid
  operationUuid?: OperationId
  /** The close code, or `0` when none was available. */
  code?: number
  /** The close reason, or an empty string when none was available. */
  reason?: string
}

/**
 * Why the connection could not be established.
 *
 * Added 2026-08-20 as a closed, stable enum. Before it, the only signals were
 * `error` (two broad categories) and `http_status`, which is `0` for anything
 * that fails before a handshake response - so a DNS failure, a TLS failure and
 * a codec mismatch were indistinguishable. Branch on `reason`, not on `error`.
 *
 * It is optional on the event because the platform may still emit events
 * without it. Treat a missing `reason` as "not classified" rather than assuming
 * one, and keep any handling of `error` you already have.
 */
export type WebsocketFailureReason =
  /**
   * The session's own codec cannot be carried in the profile you asked for.
   *
   * @deprecated Not sent since 2026-08-21, and removed from the documented
   * values on 2026-11-09. A platform-side reason, an unusable media format
   * included, is now `connection_precondition_failed`.
   */
  | 'session_codec_unsupported'
  /** The host did not resolve, or nothing accepted a connection. */
  | 'destination_unreachable'
  /** A connection was made but TLS did not complete. */
  | 'tls_failed'
  /** Your server answered the upgrade and refused it. */
  | 'handshake_rejected'
  /**
   * A platform-side prerequisite for opening the connection was not met.
   *
   * Called `relay_precondition_failed` until 2026-08-30. The platform states
   * there is no compatibility alias, so validate against the new name; the
   * union stays widened, which means an old value still type-checks if one
   * turns up on a retried delivery.
   */
  | 'connection_precondition_failed'
  | (string & {})

export interface WebsocketFailedEvent extends EventBase {
  event: 'websocket.failed'
  sessionUuid: SessionUuid
  operationUuid?: OperationId
  /** Zero when no HTTP response was received at all, i.e. a connection-level failure. */
  httpStatus?: number
  /** A sanitised category: `handshake_failed` or `connection_failed`. */
  error: string
  /** Since 2026-08-20. Absent on older deployments; do not require it. */
  reason?: WebsocketFailureReason
}

/**
 * Every byte your server sent has been played and the buffer is idle.
 *
 * A lifecycle signal about the platform's buffer, not proof that anybody heard
 * non-silent audio.
 */
export interface WebsocketAudioCompletedEvent extends EventBase {
  event: 'websocket.audio_playback_completed'
  sessionUuid: SessionUuid
  operationUuid?: OperationId
  /**
   * @deprecated Removed on 2026-11-09, and absent from new deliveries. It was a
   * running total since the Session started, not the audio played before this
   * event, so it never meant what its name suggested.
   */
  playedMs?: number
}

/*
 * The retired `room.member.*` spelling, kept so a delivery already in flight
 * when the platform renamed members to participants on 2026-09-07 still
 * arrives typed rather than as an UnknownEvent. Do not reach for these.
 */

/** @deprecated Use {@link RoomParticipantJoinedEvent}. */
export interface RoomMemberJoinedEvent extends Omit<RoomParticipantJoinedEvent, 'event'> {
  event: 'room.member.joined'
}

/** @deprecated Use {@link RoomParticipantLeftEvent}. */
export interface RoomMemberLeftEvent extends Omit<RoomParticipantLeftEvent, 'event'> {
  event: 'room.member.left'
}

/** @deprecated Use {@link RoomParticipantMutedEvent}. */
export interface RoomMemberMutedEvent extends Omit<RoomParticipantMutedEvent, 'event'> {
  event: 'room.member.muted'
}

/** @deprecated Use {@link RoomParticipantUnmutedEvent}. */
export interface RoomMemberUnmutedEvent extends Omit<RoomParticipantUnmutedEvent, 'event'> {
  event: 'room.member.unmuted'
}

/** @deprecated Use {@link RoomParticipantVolumeChangedEvent}. */
export interface RoomMemberVolumeChangedEvent extends Omit<RoomParticipantVolumeChangedEvent, 'event'> {
  event: 'room.member.volume_changed'
}

/** @deprecated Use {@link RoomParticipantVolumeChangeFailedEvent}. */
export interface RoomMemberVolumeChangeFailedEvent extends Omit<
  RoomParticipantVolumeChangeFailedEvent,
  'event'
> {
  event: 'room.member.volume_change_failed'
}

/** @deprecated Use {@link RoomParticipantVoiceActivityEvent}. */
export interface RoomMemberVoiceActivityEvent extends Omit<RoomParticipantVoiceActivityEvent, 'event'> {
  event: 'room.member.voice_activity_changed'
}

/**
 * The pre-2026-08-24 spelling of the four events above.
 *
 * This is the one place where a removed name is treated as a genuine rename
 * rather than as a possible deployment regression - the distinction the sidecar
 * relay routes turn on, see {@link RelayResource}. There, nothing was announced
 * and the documentation still described the routes, so the methods stayed. Here
 * the migration was announced in the changelog on 2026-08-24 and the new names
 * are the ones the live app configuration enumerates, so `websocket_relay.*` is
 * genuinely the old name.
 *
 * They stay parseable rather than being deleted because deliveries are retried:
 * an event emitted before the rename and redelivered afterwards must still turn
 * into a typed event instead of falling through to {@link UnknownEvent}. The
 * router treats each pair as one name, so a listener on either spelling sees
 * both. Write new code against `websocket.*`.
 *
 * @deprecated Use {@link WebsocketConnectedEvent}.
 */
export interface RelayConnectedEvent extends Omit<WebsocketConnectedEvent, 'event'> {
  event: 'websocket_relay.connected'
}

/** @deprecated Use {@link WebsocketDisconnectedEvent}. */
export interface RelayDisconnectedEvent extends Omit<WebsocketDisconnectedEvent, 'event'> {
  event: 'websocket_relay.disconnected'
}

/** @deprecated Use {@link WebsocketFailedEvent}. */
export interface RelayFailedEvent extends Omit<WebsocketFailedEvent, 'event'> {
  event: 'websocket_relay.failed'
}

/** @deprecated Use {@link WebsocketAudioCompletedEvent}. */
export interface RelayAudioCompletedEvent extends Omit<WebsocketAudioCompletedEvent, 'event'> {
  event: 'websocket_relay.audio_playback_completed'
}

/** @deprecated Use {@link WebsocketFailureReason}. */
export type RelayFailureReason = WebsocketFailureReason

// ----------------------------------------------------------------- payments

/**
 * A secure collection has begun and the caller's keypad is being read.
 *
 * The platform's own guidance is to wait for this before sending card or
 * security-code digits, so it is the signal that the collection is live rather
 * than merely admitted. It appears in the spec's event catalogue but has never
 * been mentioned in the changelog.
 */
export interface PaymentCardCollectionStartedEvent extends EventBase {
  event: 'payment.card.collection_started'
  sessionUuid: SessionUuid
  operationUuid: OperationId
}

/** The CVV equivalent of {@link PaymentCardCollectionStartedEvent}. */
export interface PaymentCvvCollectionStartedEvent extends EventBase {
  event: 'payment.cvv.collection_started'
  sessionUuid: SessionUuid
  operationUuid: OperationId
}

/**
 * A card number was collected, as an opaque reference.
 *
 * There are no digits in this payload and there is no way to ask for them:
 * `cardUuid` is a call-scoped handle, and `last4` and `brand` are the only
 * display values that exist. It is single-use, it expires within the hour, and
 * a charge consumes it on its first provider attempt.
 *
 * A rejected card reports a sanitised `reason`, for example
 * `luhn_check_failed`, without disclosing what was keyed.
 */
export interface PaymentCardCollectedEvent extends EventBase {
  event: 'payment.card.collected'
  sessionUuid: SessionUuid
  operationUuid: OperationId
  cardUuid?: CardUuid
  /** Safe display values only: the last four digits and the brand. */
  paymentMethodDetails?: { card?: { last4?: string; brand?: string } }
  /** Present when nothing usable was collected, e.g. `luhn_check_failed`. */
  reason?: string
}

/** A CVV was collected, as an opaque reference. Same rules as the card. */
export interface PaymentCvvCollectedEvent extends EventBase {
  event: 'payment.cvv.collected'
  sessionUuid: SessionUuid
  operationUuid: OperationId
  cvvUuid?: CvvUuid
  reason?: string
}

/**
 * The trusted, terminal outcome of a charge.
 *
 * Deduplicate on `operationUuid`: this is emitted even if the session ends
 * first, and it can outlive a restart.
 *
 * `indeterminate` with `retryable: false` means the platform does not know
 * whether the money moved and will not find out. Do not resend the charge -
 * the references are consumed either way. Reconcile with the provider.
 *
 * The payload deliberately excludes the PAN, the CVV, the expiry, identity
 * numbers, customer PII, provider transaction ids, authorisation codes, receipt
 * URLs and raw provider responses.
 */
export interface PaymentChargeCompletedEvent extends EventBase {
  event: 'payment.charge.completed'
  sessionUuid: SessionUuid
  operationUuid: OperationId
  status: 'success' | 'failed' | 'indeterminate' | (string & {})
  retryable: boolean
  /**
   * A closed, Stripe-compatible classification of a decline, when the platform
   * has a safe mapping for it.
   *
   * Every field is optional because this is announced rather than modelled: the
   * changelog describes it, the published schema does not contain it, and the
   * same platform has announced fields it never sent. Read it if it is there.
   *
   * Note that this is not the acquirer's own wording - provider-authored
   * decline text was removed from this event on 2026-09-03. There is no human
   * sentence to show; supply your own from `type` and `code`.
   *
   * `decline_code` keeps its wire spelling: the normaliser camel-cases the top
   * level of a payload only, so keys nested inside an object arrive exactly as
   * the platform sent them.
   */
  error?: { type?: string; code?: string; decline_code?: string }
  /** Announced, not in the schema: the normalised transaction type. */
  transactionType?: string
  /** Announced, not in the schema: the card's classification. */
  cardClassification?: string
  /** Announced, not in the schema. */
  issuer?: string
  /** Announced, not in the schema. */
  acquirer?: string
  /*
   * There is no provider text on a decline. `error.message` carried the
   * acquirer's own wording until 2026-09-03, when it was removed, so a failed
   * charge reports `status` and `retryable` and nothing a human wrote. Show
   * your own message; there is no field here to fall back to.
   */
  /** The trusted amount, as charged, not as requested. */
  amount: number
  currency: PaymentCurrency
  provider: PaymentProvider
  terminalNumber: string
  /** Present on success. */
  receiptCreated?: Timestamp
  installmentCount?: number
}

// --------------------------------------------------------------------- SMS

interface MessageEventBase extends EventBase {
  messageUuid: MessageUuid
  channel: 'sms' | 'fax' | (string & {})
  direction: 'outbound' | 'inbound' | (string & {})
}

/**
 * The provider positively acknowledged queueing the message.
 *
 * @deprecated No longer emitted. Acceptance has emitted no webhook since the
 * `202` itself started reporting `sending_status: "queued"`, and on 2026-09-22
 * the name left the platform's event catalogue along with fax, the last thing
 * that sent it. Still parsed, so a late retry arrives typed.
 */
export interface MessageQueuedEvent extends MessageEventBase {
  event: 'message.queued'
  from: string
  to: E164
}

/**
 * The provider reported positive evidence that it sent the message onward.
 *
 * May be skipped entirely: a `message.delivery_status` can arrive with no
 * `message.sent` before it, so do not treat this as a required step.
 */
export interface MessageSentEvent extends MessageEventBase {
  event: 'message.sent'
  from: string
  to: E164
}

/**
 * The final delivery outcome. Carries neither `from` nor `to`.
 *
 * `unknown` is terminal but is not a failure: monitoring ended without
 * conclusive evidence either way.
 */
export interface MessageDeliveryStatusEvent extends MessageEventBase {
  event: 'message.delivery_status'
  deliveryStatus: MessageDeliveryStatus
  /** Pages in the document. Fax only. */
  pages?: number
  /**
   * Pages the recipient received, from the first. Fax only. A fax that did not
   * complete may have delivered some, so check before sending it again.
   */
  pagesDelivered?: number
}

/** An outbound fax left the queue and its first page started. Since 2026-11-18. */
export interface MessageSendingEvent extends MessageEventBase {
  event: 'message.sending'
  channel: 'fax'
  pages: number
  pagesDelivered: number
}

/**
 * More pages of an outbound fax reached the recipient, before the final
 * `message.delivery_status`. A long fax goes out in parts of up to ten pages.
 */
export interface MessageProgressEvent extends MessageEventBase {
  event: 'message.progress'
  channel: 'fax'
  pages: number
  pagesDelivered: number
}

/**
 * A fax arrived on one of the app's `inboundFaxNumbers`. Since 2026-11-20.
 *
 * The `mediaUrl` expires like any other, within an hour: if this arrives
 * late, after delivery retries, read the message again for a fresh URL.
 */
export interface MessageReceivedEvent extends MessageEventBase {
  event: 'message.received'
  channel: 'fax'
  direction: 'inbound'
  /** Absent when the sender is unknown. */
  from?: E164
  /** The app's fax number that received it. */
  to: E164
  content: { type: 'document'; fileUuid: string; mediaUrl?: string; expiresAt?: Timestamp }
}

// ----------------------------------------------------------- browser clients

/**
 * A browser client came online with a token and can now be dialled as its
 * identity. Staying online does not send it again, and a client that only
 * places calls is never online. Since 2026-12-06.
 */
export interface ClientOnlineEvent extends EventBase {
  event: 'client.online'
  identity: string
}

/**
 * Why a client can no longer be dialled: it disconnected or signed out, it
 * stopped refreshing its registration, a newer token of its identity took
 * over, or its token was revoked.
 */
export type ClientOfflineReason = 'client' | 'expired' | 'replaced' | 'revoked' | (string & {})

/**
 * A browser client can no longer receive calls. Events of one identity arrive
 * in order, so a replacement sends this before the next `client.online`; an
 * expired client is reported within about a minute.
 */
export interface ClientOfflineEvent extends EventBase {
  event: 'client.offline'
  identity: string
  reason: ClientOfflineReason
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
  | SessionEstablishedEvent
  | SessionReconnectingEvent
  | SessionReconnectedEvent
  | SessionAnsweredEvent
  | SessionHeldEvent
  | SessionResumedEvent
  | SessionEndedEvent
  | DtmfReceivedEvent
  | DigitsCollectedEvent
  | PaymentCardCollectionStartedEvent
  | PaymentCvvCollectionStartedEvent
  | PaymentCardCollectedEvent
  | PaymentCvvCollectedEvent
  | PaymentChargeCompletedEvent
  | PlaybackStartedEvent
  | PlaybackFileEndedEvent
  | PlaybackStoppedEvent
  | PlaybackFailedEvent
  | RecordingBecameAvailableEvent
  | RecordingEndedEvent
  | RecordingFailedEvent
  | RecordingSpeechStartedEvent
  | RecordingSpeechEndedEvent
  | RoomCreatedEvent
  | RoomDeletedEvent
  | RoomParticipantJoinedEvent
  | RoomParticipantLeftEvent
  | RoomParticipantAudienceChangedEvent
  | RoomParticipantAudienceChangeFailedEvent
  | RoomParticipantMutedEvent
  | RoomParticipantUnmutedEvent
  | RoomParticipantVolumeChangedEvent
  | RoomParticipantVolumeChangeFailedEvent
  | RoomParticipantVoiceActivityEvent
  | RoomPlaybackFileEndedEvent
  | RoomPlaybackEndedEvent
  | RoomPlaybackFailedEvent
  | MessageQueuedEvent
  | MessageSentEvent
  | MessageDeliveryStatusEvent
  | MessageSendingEvent
  | MessageProgressEvent
  | MessageReceivedEvent
  | ClientOnlineEvent
  | ClientOfflineEvent
  | WebsocketConnectedEvent
  | WebsocketDisconnectedEvent
  | WebsocketFailedEvent
  | WebsocketAudioCompletedEvent
  | RelayConnectedEvent
  | RelayDisconnectedEvent
  | RelayFailedEvent
  | RelayAudioCompletedEvent
  | RoomMemberJoinedEvent
  | RoomMemberLeftEvent
  | RoomMemberMutedEvent
  | RoomMemberUnmutedEvent
  | RoomMemberVolumeChangedEvent
  | RoomMemberVolumeChangeFailedEvent
  | RoomMemberVoiceActivityEvent
  | UnknownEvent

/** Every event name the library models, for filtering and validation. */
export type VoiceEventName = Exclude<VoiceEvent, UnknownEvent>['event']

/** Narrows the union to one member by name. */
export type EventOf<N extends VoiceEventName> = Extract<VoiceEvent, { event: N }>

/**
 * The platform's event catalogue, in its order.
 *
 * Not assembled by hand: this is the `blocked_webhook_events` enum from
 * `GET /api/v1/app`, which is the only authoritative list the platform
 * publishes - it is the set of names it will let an application block, so it
 * cannot drift from the set it emits. Read from the live API on 2026-08-31,
 * and from the published schema on 2026-10-26, when the two `file.ended`
 * events joined it and `message.queued` was gone from it.
 *
 * Two absences are worth knowing about. There is no `websocket_relay.*` in it
 * at all, which is what settles the 2026-08-24 rename. And there is no
 * `recording.started`: a recording announces itself with
 * `recording.became_available`, once the audio is actually reaching storage,
 * and there is no earlier event to wait for.
 */
export const PLATFORM_EVENT_NAMES = [
  'session.created',
  'session.established',
  'session.reconnecting',
  'session.reconnected',
  'session.ended',
  'session.ringing_started',
  'session.early_media_started',
  'session.held',
  'session.resumed',
  'dtmf.received',
  'digits.collected',
  'payment.card.collection_started',
  'payment.card.collected',
  'payment.cvv.collection_started',
  'payment.cvv.collected',
  'payment.charge.completed',
  'playback.file.ended',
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
  'room.participant.joined',
  'room.participant.left',
  'room.participant.audience_changed',
  'room.participant.audience_change_failed',
  'room.participant.volume_changed',
  'room.participant.volume_change_failed',
  'room.participant.voice_activity_changed',
  'room.playback.file.ended',
  'room.playback.ended',
  'room.playback.failed',
  'message.sent',
  'message.delivery_status',
  'message.sending',
  'message.progress',
  'message.received',
  'client.online',
  'client.offline',
  'websocket.disconnected',
  'websocket.failed',
  'websocket.audio_playback_completed',
] as const satisfies readonly VoiceEventName[]

/**
 * Old event names that still parse, mapped to what they are called now.
 *
 * Only announced renames are here. `session.answered` became
 * `session.established` on 2026-11-05; `websocket.connected` was folded into
 * the same event at the same time but is deliberately not aliased, because a
 * listener for it would then be woken by every answered phone call.
 * See the note on {@link RelayConnectedEvent} for why an *unannounced*
 * disappearance is treated as the opposite - kept, not migrated.
 */
export const DEPRECATED_EVENT_ALIASES = {
  'session.answered': 'session.established',
  'websocket_relay.connected': 'websocket.connected',
  'websocket_relay.disconnected': 'websocket.disconnected',
  'websocket_relay.failed': 'websocket.failed',
  'websocket_relay.audio_playback_completed': 'websocket.audio_playback_completed',
  // The platform replaced "member" with "participant" wholesale on 2026-09-07:
  // routes, payload fields and these event names. The old spellings are kept so
  // a delivery already in flight across the rename still arrives typed.
  'room.member.joined': 'room.participant.joined',
  'room.member.left': 'room.participant.left',
  'room.member.muted': 'room.participant.muted',
  'room.member.unmuted': 'room.participant.unmuted',
  'room.member.volume_changed': 'room.participant.volume_changed',
  'room.member.volume_change_failed': 'room.participant.volume_change_failed',
  'room.member.voice_activity_changed': 'room.participant.voice_activity_changed',
} as const satisfies Record<string, VoiceEventName>

/**
 * Every name the library models: the catalogue plus the deprecated aliases.
 *
 * The aliases belong here because this list is what decides whether a delivery
 * becomes a typed event or an {@link UnknownEvent}, and a retry of an event
 * emitted before 2026-08-24 must not lose its fields on the way in.
 */
export const KNOWN_EVENT_NAMES = [
  ...PLATFORM_EVENT_NAMES,
  // Retired from the catalogue rather than renamed, so it has no alias to
  // point at, but a retry already in flight should still arrive typed.
  'message.queued',
  'websocket.connected',
  'room.participant.muted',
  'room.participant.unmuted',
  ...(Object.keys(DEPRECATED_EVENT_ALIASES) as (keyof typeof DEPRECATED_EVENT_ALIASES)[]),
] as const satisfies readonly VoiceEventName[]

/**
 * Every spelling of one event name: the name itself, plus its alias in
 * whichever direction it exists.
 *
 * The router uses this so that a listener registered on either spelling of a
 * renamed event is woken by both, without the payload being rewritten under
 * anyone.
 */
export function eventNameAliases(name: string): string[] {
  const canonical = (DEPRECATED_EVENT_ALIASES as Record<string, string>)[name]
  if (canonical) return [name, canonical]

  const deprecated = Object.entries(DEPRECATED_EVENT_ALIASES).find(([, to]) => to === name)?.[0]
  return deprecated ? [name, deprecated] : [name]
}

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
