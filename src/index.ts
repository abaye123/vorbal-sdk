export { VoiceClient } from './client.js'
export type { VoiceClientOptions } from './client.js'

export { Call, MissingRouterError } from './call.js'
export { Room } from './room.js'
export { UrlAudioSource, isSpeechSpec, flatten } from './audio.js'
export type { AudioSource, AudioSpec, SpeechSpec } from './audio.js'
export type { RoomDeps, RoomPlayOptions, RoomRecordingHandle } from './room.js'
export type { GatherOptions, GatherResult, RecordingHandle, CallDeps } from './call.js'

export { EventRouter, MemoryDedupStore, VoiceCommandFailedError } from './router.js'
export type { EventTransport, DedupStore, WaitOptions, Listener } from './router.js'

export { Transport } from './http.js'
export type { TransportOptions, RequestOptions, RequestRecord, PathStyle } from './http.js'

export {
  SessionsResource,
  PlaybackResource,
  DtmfResource,
  RecordingResource,
  RoomsResource,
  RelayResource,
  MessagesResource,
  FilesResource,
  ClientTokensResource,
  PaymentsResource,
  AppResource,
  // The pre-2026-08-27 name for AppResource, kept so an application holding it
  // reaches the routes that still exist.
  WebhookConfigResource,
  uploadPushedAudio,
  smsQuotaUnits,
} from './resources.js'
export { COLLECT_DEFAULTS, DEFAULT_KEY_DURATION_MS, RECORDING_DEFAULTS } from './resources.js'
export type {
  AddParticipantOptions,
  CommandOptions,
  FileBody,
  IdempotentCommandOptions,
  ListSessionsResult,
  MessagePage,
  PushAudioBody,
  PushAudioOptions,
  PushCredentials,
  StandaloneWebsocketOptions,
} from './resources.js'

export {
  VoiceError,
  VoiceAuthError,
  VoiceForbiddenError,
  VoiceNotFoundError,
  VoiceRouteNotFoundError,
  VoiceConflictError,
  VoiceRoomFullError,
  VoiceRoomNotEmptyError,
  VoiceUsageNotAvailableError,
  VoiceRecordingLimitError,
  VoiceRequestInProgressError,
  VoiceValidationError,
  VoiceRateLimitError,
  VoiceQuotaExceededError,
  VoiceBillingBlockedError,
  VoiceUnavailableError,
  VoicePlaybackSourceError,
  VoiceConnectionError,
  VoiceTimeoutError,
  errorFromResponse,
  retryAfterSeconds,
} from './errors.js'
export type {
  VoiceErrorCode,
  VoiceErrorBody,
  VoiceErrorContext,
  PlaybackSourceDetail,
  PlaybackSourceReason,
} from './errors.js'

export type * from './types.js'
// The runtime values in types.ts, which `export type *` above does not carry.
export { HANGUP_CAUSES, PUSH_SAMPLE_RATES, RELAY_SAMPLE_RATES } from './types.js'

// Event types are re-exported here so the common case needs one import only.
export {
  KNOWN_EVENT_NAMES,
  PLATFORM_EVENT_NAMES,
  DEPRECATED_EVENT_ALIASES,
  eventNameAliases,
  isKnownEvent,
  isRetryableHangup,
} from './webhooks/events.js'
export type {
  VoiceEvent,
  VoiceEventName,
  EventOf,
  PlaybackFileEndReason,
  WebsocketFailureReason,
  /** @deprecated Use `WebsocketFailureReason`. */
  RelayFailureReason,
} from './webhooks/events.js'

/*
 * The individual event shapes. `EventOf<'payment.card.collected'>` reaches the
 * same type and is the better choice when the name is what you have, but a
 * function signature reads better with the interface, and until 2026-09-07
 * naming one meant importing from a bundled chunk path that is not a public
 * entry point.
 */
export type {
  DigitsCollectedEvent,
  DtmfReceivedEvent,
  ClientOfflineEvent,
  ClientOfflineReason,
  ClientOnlineEvent,
  MessageDeliveryStatusEvent,
  MessageProgressEvent,
  MessageReceivedEvent,
  MessageSendingEvent,
  MessageQueuedEvent,
  MessageSentEvent,
  PaymentCardCollectedEvent,
  PaymentCardCollectionStartedEvent,
  PaymentChargeCompletedEvent,
  PaymentCvvCollectedEvent,
  PaymentCvvCollectionStartedEvent,
  PlaybackError,
  PlaybackFailedEvent,
  PlaybackFileEndedEvent,
  PlaybackStartedEvent,
  PlaybackStoppedEvent,
  RecordingBecameAvailableEvent,
  RecordingEndedEvent,
  RecordingFailedEvent,
  RecordingSpeechEndedEvent,
  RecordingSpeechStartedEvent,
  RelayAudioCompletedEvent,
  RelayConnectedEvent,
  RelayDisconnectedEvent,
  RelayFailedEvent,
  RoomCreatedEvent,
  RoomDeletedEvent,
  RoomMemberJoinedEvent,
  RoomMemberLeftEvent,
  RoomMemberMutedEvent,
  RoomMemberUnmutedEvent,
  RoomMemberVoiceActivityEvent,
  RoomMemberVolumeChangeFailedEvent,
  RoomMemberVolumeChangedEvent,
  RoomParticipantAudienceChangedEvent,
  RoomParticipantAudienceChangeFailedEvent,
  RoomParticipantJoinedEvent,
  RoomParticipantLeftEvent,
  RoomParticipantMutedEvent,
  RoomParticipantUnmutedEvent,
  RoomParticipantVoiceActivityEvent,
  RoomParticipantVolumeChangeFailedEvent,
  RoomParticipantVolumeChangedEvent,
  RoomPlaybackEndedEvent,
  RoomPlaybackFailedEvent,
  RoomPlaybackFileEndedEvent,
  SessionAnsweredEvent,
  SessionCreatedEvent,
  SessionEarlyMediaStartedEvent,
  SessionEndedEvent,
  SessionEstablishedEvent,
  SessionReconnectedEvent,
  SessionReconnectingEvent,
  SessionHeldEvent,
  SessionResumedEvent,
  SessionRingingStartedEvent,
  StreamFailureReason,
  UnknownEvent,
  WebsocketAudioCompletedEvent,
  WebsocketConnectedEvent,
  WebsocketDisconnectedEvent,
  WebsocketFailedEvent,
} from './webhooks/events.js'
