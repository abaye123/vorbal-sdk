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
export type { TransportOptions, RequestOptions, RequestRecord } from './http.js'

export {
  SessionsResource,
  PlaybackResource,
  DtmfResource,
  RecordingResource,
  RoomsResource,
  RelayResource,
  MessagesResource,
  PaymentsResource,
  AppResource,
  // The pre-2026-08-27 name for AppResource, kept so an application holding it
  // reaches the routes that still exist.
  WebhookConfigResource,
  uploadPushedAudio,
} from './resources.js'
export { COLLECT_DEFAULTS, DEFAULT_KEY_DURATION_MS, RECORDING_DEFAULTS } from './resources.js'
export type {
  CommandOptions,
  IdempotentCommandOptions,
  ListSessionsResult,
  PlayFilesLooping,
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
  VoiceRequestInProgressError,
  VoiceValidationError,
  VoiceRateLimitError,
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
  WebsocketFailureReason,
  /** @deprecated Use `WebsocketFailureReason`. */
  RelayFailureReason,
} from './webhooks/events.js'
