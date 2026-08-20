export { VoiceClient } from './client.js'
export type { VoiceClientOptions } from './client.js'

export { Call, MissingRouterError } from './call.js'
export type { GatherOptions, GatherResult, RecordingHandle, CallDeps } from './call.js'

export { EventRouter, MemoryDedupStore, VoiceCommandFailedError } from './router.js'
export type { EventTransport, DedupStore, WaitOptions } from './router.js'

export { Transport } from './http.js'
export type { TransportOptions, RequestOptions, RequestRecord } from './http.js'

export {
  SessionsResource,
  PlaybackResource,
  DtmfResource,
  RecordingResource,
  RoomsResource,
  RelayResource,
  WebhookConfigResource,
} from './resources.js'
export type { CommandOptions } from './resources.js'

export {
  VoiceError,
  VoiceAuthError,
  VoiceForbiddenError,
  VoiceNotFoundError,
  VoiceConflictError,
  VoiceRoomFullError,
  VoiceValidationError,
  VoiceRateLimitError,
  VoiceUnavailableError,
  VoiceConnectionError,
  VoiceTimeoutError,
  errorFromResponse,
} from './errors.js'
export type { VoiceErrorCode, VoiceErrorBody } from './errors.js'

export type * from './types.js'

// Event types are re-exported here so the common case needs one import only.
export { KNOWN_EVENT_NAMES, isKnownEvent, isRetryableHangup } from './webhooks/events.js'
export type { VoiceEvent, VoiceEventName, EventOf } from './webhooks/events.js'
