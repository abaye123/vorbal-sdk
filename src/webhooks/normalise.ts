import type { VoiceEvent } from './events.js'
import { KNOWN_EVENT_NAMES } from './events.js'

/**
 * Converts a verified wire payload into a typed event.
 *
 * The wire format is snake_case; the library exposes camelCase. Doing the
 * conversion once, here, means application code never has to remember which
 * convention it is looking at.
 *
 * An unrecognised event is not an error. It becomes an `UnknownEvent` carrying
 * the untouched payload, so a newly introduced event name cannot break a
 * running integration.
 */
export function normaliseEvent(raw: Record<string, unknown>, webhookId: string | null): VoiceEvent {
  const name = normaliseEventName(String(raw.event ?? 'unknown'))
  const base = {
    aud: String(raw.aud ?? ''),
    timestamp: String(raw.timestamp ?? ''),
    webhookId,
  }

  if (!(KNOWN_EVENT_NAMES as readonly string[]).includes(name)) {
    return { ...base, event: name, raw }
  }

  const out: Record<string, unknown> = { ...base, event: name }
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'event' || key === 'aud' || key === 'timestamp') continue
    out[FIELD_MAP[key] ?? toCamelCase(key)] = value
  }
  // The shape is built dynamically from a verified payload, so TypeScript
  // cannot see that it satisfies the union. The name check above is what
  // guarantees it does.
  return out as unknown as VoiceEvent
}

/**
 * Relay events were renamed from `websocket.*` to `websocket_relay.*`, but the
 * webhook reference pages still document the old spelling while the changelog
 * and endpoint pages use the new one. Accepting both and reporting the newer
 * name keeps consumers working regardless of which the gateway sends.
 *
 * `websocket.message_received` is deliberately not remapped: text framing over
 * the relay was removed outright, so it stays an unknown event if it appears.
 */
export function normaliseEventName(name: string): string {
  if (name.startsWith('websocket.') && name !== 'websocket.message_received') {
    return name.replace(/^websocket\./, 'websocket_relay.')
  }
  return name
}

/**
 * Fields whose camelCase form is not a mechanical transformation, or where the
 * wire name would read poorly.
 */
const FIELD_MAP: Record<string, string> = {
  session_uuid: 'sessionUuid',
  room_id: 'roomId',
  app_uuid: 'appUuid',
  operation_uuid: 'operationUuid',
  recording_uuid: 'recordingUuid',
  caller_id: 'callerId',
  hangup_cause: 'hangupCause',
  hangup_by: 'hangupBy',
  hangup_description: 'hangupDescription',
  duration_seconds: 'durationSeconds',
  duration_ms: 'durationMs',
  offset_ms: 'offsetMs',
  played_ms: 'playedMs',
  http_status: 'httpStatus',
  pull_url: 'pullUrl',
  live_url: 'liveUrl',
  expires_at: 'expiresAt',
  preceding_silence_duration_ms: 'precedingSilenceDurationMs',
}

function toCamelCase(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_, char: string) => char.toUpperCase())
}

/**
 * The correlation id an event reports, when it has one.
 *
 * Not every event carries it: `session.answered` and `session.ended` omit it
 * even when a command caused them, which is why waiting on those is keyed by
 * session rather than by operation.
 */
export function operationIdOf(event: VoiceEvent): string | null {
  const value = (event as { operationUuid?: unknown }).operationUuid
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * The room an event belongs to, when it belongs to one.
 *
 * Room lifecycle events carry no session at all, so this is the only way to
 * correlate a wait on `room.deleted` or on room playback.
 */
export function roomIdOf(event: VoiceEvent): string | null {
  const value = (event as { roomId?: unknown }).roomId
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** The session an event belongs to, when it belongs to one. */
export function sessionUuidOf(event: VoiceEvent): string | null {
  const value = (event as { sessionUuid?: unknown }).sessionUuid
  return typeof value === 'string' && value.length > 0 ? value : null
}
