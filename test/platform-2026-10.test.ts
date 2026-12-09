import { describe, expect, it } from 'vitest'
import {
  VoiceClient,
  VoiceConflictError,
  VoiceQuotaExceededError,
  VoiceRateLimitError,
  VoiceRecordingLimitError,
  VoiceUnavailableError,
  errorFromResponse,
  smsQuotaUnits,
} from '../src/index.js'
import { normaliseEvent } from '../src/webhooks/normalise.js'

/**
 * The platform changes between 2026-09-16 and 2026-10-22, each pinned at the
 * level where it would otherwise fail: the wire body, the error class, or the
 * typed event.
 */

interface Captured {
  method: string
  url: string
  body: any
}

function capturing(respondWith: unknown = { operation_uuid: 'op-1', status: 'in_progress' }) {
  const calls: Captured[] = []
  const fakeFetch: typeof fetch = async (input, init) => {
    const raw = init?.body as string | undefined
    calls.push({ method: init?.method ?? 'GET', url: String(input), body: raw ? JSON.parse(raw) : undefined })
    return new Response(JSON.stringify(respondWith), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const client = new VoiceClient({
    appUuid: 'app_test',
    apiKey: 'sk_test',
    baseUrl: 'https://gateway.test',
    fetch: fakeFetch,
  })
  return { client, calls }
}

function failing(status: number, body: Record<string, unknown>) {
  let attempts = 0
  const fakeFetch: typeof fetch = async () => {
    attempts++
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }
  const client = new VoiceClient({
    appUuid: 'app_test',
    apiKey: 'sk_test',
    baseUrl: 'https://gateway.test',
    fetch: fakeFetch,
  })
  return { client, attempts: () => attempts }
}

const dial = { to: '+972500000000', from: '+972747713905', ringTimeoutSec: 30, maxDurationSec: 60 }

describe('outbound trunk selection (2026-10-21)', () => {
  it('leaves trunk_id and caller_id_session_uuid off the wire unless asked', async () => {
    // The live gateway rejected both with 422 "not allowed" on 2026-10-26, so
    // sending them by default would break every dial.
    const { client, calls } = capturing({ session_uuid: 's-1', status: 'in_progress' })
    await client.sessions.dial(dial)
    expect(Object.keys(calls[0]!.body).sort()).toEqual(['from', 'max_duration_sec', 'ring_timeout_sec', 'to'])
  })

  it('sends them under their wire names when set', async () => {
    const { client, calls } = capturing({ session_uuid: 's-1', status: 'in_progress' })
    await client.sessions.dial({ ...dial, trunkId: 'hot-1', callerIdSessionUuid: 'sess-in' })
    expect(calls[0]!.body).toMatchObject({ trunk_id: 'hot-1', caller_id_session_uuid: 'sess-in' })
  })

  it('treats 529 overload as unavailable and retryable', () => {
    const error = errorFromResponse({
      method: 'POST',
      path: '/v1/sessions:dial',
      status: 529,
      body: { code: 'unavailable', message: 'overloaded. See Retry-After header.' },
      headers: new Headers({ 'retry-after': '5' }),
    })
    expect(error).toBeInstanceOf(VoiceUnavailableError)
    expect(error.retryable).toBe(true)
  })
})

describe('quotas and counted limits (2026-10-18)', () => {
  it('does not mistake a spent monthly quota for a rate limit', async () => {
    const { client, attempts } = failing(429, {
      code: 'resource_limit_exceeded',
      message: 'Monthly message quota exceeded',
    })
    const error = await client.messages
      .send({ from: 'tickta', to: '+972500000000', text: 'hi' })
      .catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(VoiceQuotaExceededError)
    expect(error).not.toBeInstanceOf(VoiceRateLimitError)
    expect((error as VoiceQuotaExceededError).retryable).toBe(false)
    // Retrying cannot help until the month turns over, so the transport must not.
    expect(attempts()).toBe(1)
  })

  it('names the fifth concurrent recording', async () => {
    const { client, attempts } = failing(409, {
      code: 'concurrent_recording_limit_reached',
      message: 'Concurrent recording limit reached',
    })
    const error = await client.recording.start('sess-1').catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(VoiceRecordingLimitError)
    expect(error).toBeInstanceOf(VoiceConflictError)
    expect(attempts()).toBe(1)
  })

  it('counts SMS quota units per 70 code points', () => {
    expect(smsQuotaUnits('a'.repeat(70))).toBe(1)
    expect(smsQuotaUnits('a'.repeat(71))).toBe(2)
    expect(smsQuotaUnits('a'.repeat(1600))).toBe(23)
    // Hebrew is not charged double, and an emoji is one code point, not two.
    expect(smsQuotaUnits('ש'.repeat(70))).toBe(1)
    expect(smsQuotaUnits('😀'.repeat(70))).toBe(1)
  })

  it('reads the new limits, with the undeployed one as null', async () => {
    // The live response on 2026-10-26, which lacks the spec's required
    // `max_concurrent_dial_setups`.
    const { client } = capturing({
      app_uuid: 'app_test',
      limits: {
        max_rooms: 100,
        max_participants_per_room: 250,
        monthly_call_minutes: 10000,
        monthly_dial_attempts: 10000,
        monthly_messages: 3000,
      },
    })
    const app = await client.app.get()
    expect(app.limits).toEqual({
      maxRooms: 100,
      maxParticipantsPerRoom: 250,
      monthlyCallMinutes: 10000,
      monthlyDialAttempts: 10000,
      monthlyMessages: 3000,
      maxConcurrentDialSetups: null,
    })
  })
})

describe('internal errors', () => {
  it('exposes the support id of a 500', () => {
    const error = errorFromResponse({
      method: 'GET',
      path: '/v1/sessions',
      status: 500,
      body: { code: 'internal_error', message: 'An internal error occurred', support_id: 'err_0123' },
    })
    expect(error.code).toBe('internal_error')
    expect(error.supportId).toBe('err_0123')
  })
})

describe('playback', () => {
  it('sends a stream format only when given (2026-09-30)', async () => {
    const { client, calls } = capturing()
    await client.playback.play('sess-1', {
      type: 'stream',
      url: 'https://radio.test/live.m3u8',
      format: 'hls',
    })
    await client.playback.play('sess-1', { type: 'stream', url: 'https://radio.test/live.aac' })
    await client.rooms.playbackPlay('room-1', {
      type: 'stream',
      url: 'https://radio.test/a.aac',
      format: 'aac',
    })

    expect(calls[0]!.body).toEqual({ type: 'stream', url: 'https://radio.test/live.m3u8', format: 'hls' })
    expect(calls[1]!.body).toEqual({ type: 'stream', url: 'https://radio.test/live.aac' })
    expect(calls[2]!.body).toEqual({ type: 'stream', url: 'https://radio.test/a.aac', format: 'aac' })
  })

  it('types the per-file ended events (2026-10-18)', () => {
    const session = normaliseEvent(
      {
        aud: 'app_test',
        event: 'playback.file.ended',
        session_uuid: 'sess-1',
        operation_uuid: 'op-1',
        file_index: 1,
        url: 'https://cdn.test/b.wav',
        reason: 'completed',
        timestamp: '2026-10-18T08:53:24.678Z',
      },
      'msg_1',
    )
    expect(session).toMatchObject({
      event: 'playback.file.ended',
      sessionUuid: 'sess-1',
      fileIndex: 1,
      reason: 'completed',
    })
    expect('raw' in session).toBe(false)

    const room = normaliseEvent(
      {
        aud: 'app_test',
        event: 'room.playback.file.ended',
        room_id: 'r-1',
        operation_uuid: 'op-2',
        file_index: 0,
        url: 'https://cdn.test/a.wav',
        reason: 'stopped',
      },
      'msg_2',
    )
    expect(room).toMatchObject({
      event: 'room.playback.file.ended',
      roomId: 'r-1',
      fileIndex: 0,
      reason: 'stopped',
    })
  })
})

describe('session details', () => {
  it('reads state, the documented name, and still fills the deprecated status', async () => {
    const { client } = capturing({
      session_uuid: 's-1',
      state: 'established',
      type: 'phone_in',
      caller_id: '+972500000000',
      did: '+972747713905',
      created_at: '2026-10-26T10:00:00Z',
    })
    const details = await client.sessions.get('s-1')
    expect(details.state).toBe('established')
    expect(details.status).toBe('established')
  })

  it('falls back to status from an older deployment', async () => {
    const { client } = capturing({
      session_uuid: 's-1',
      status: 'ringing',
      type: 'phone_in',
      created_at: 't',
    })
    expect((await client.sessions.get('s-1')).state).toBe('ringing')
  })
})
