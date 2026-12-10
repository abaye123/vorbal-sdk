import { describe, expect, it, vi } from 'vitest'
import {
  HANGUP_CAUSES,
  Transport,
  VoiceAuthError,
  VoiceClient,
  VoiceConnectionError,
  type VoiceError,
  VoiceNotFoundError,
  VoiceRateLimitError,
  VoiceUnavailableError,
  isRetryableHangup,
} from '../src/index.js'
import { EventRouter } from '../src/router.js'
import type { VoiceEvent } from '../src/webhooks/events.js'

/**
 * The pieces around the correlation layer: the transport's own failure modes,
 * the reconciliation query an application runs after an outage, and the room
 * handle, whose waits are keyed by room rather than by session.
 */

function event(partial: Partial<VoiceEvent> & { event: string }): VoiceEvent {
  return {
    aud: 'app_test',
    timestamp: '2026-08-20T10:00:00.000Z',
    webhookId: null,
    ...partial,
  } as VoiceEvent
}

describe('transport timeouts', () => {
  /** A gateway that accepts the request and then says nothing at all. */
  const silentGateway: typeof fetch = ((_url: unknown, init?: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        // What undici throws when the transport aborts the request.
        const aborted = new Error('This operation was aborted')
        aborted.name = 'AbortError'
        reject(aborted)
      })
    })) as typeof fetch

  it('gives up on a response that never arrives', async () => {
    const transport = new Transport({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gw.test',
      fetch: silentGateway,
      timeoutMs: 25,
      // Without this the three attempts would also sit through their backoffs.
      maxRetries: 0,
    })

    const request = transport.request('GET', '/v1/sessions')

    await expect(request).rejects.toBeInstanceOf(VoiceConnectionError)
    // A half-open socket is indistinguishable from a slow gateway, so the
    // message has to say which limit was hit for the number to be tunable.
    await expect(request).rejects.toThrow(/timed out after 25 ms/)
  })

  it('retries a timeout, because a lost request may simply not have arrived', async () => {
    let attempts = 0
    const countingGateway: typeof fetch = ((url: unknown, init?: { signal?: AbortSignal }) => {
      attempts += 1
      return silentGateway(url as string, init as RequestInit)
    }) as typeof fetch

    const transport = new Transport({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gw.test',
      fetch: countingGateway,
      timeoutMs: 10,
      maxRetries: 1,
    })

    await expect(transport.request('GET', '/v1/sessions')).rejects.toBeInstanceOf(VoiceConnectionError)
    expect(attempts).toBe(2)
  })
})

describe('reconcile', () => {
  it('asks for every state the platform still considers live', async () => {
    const asked: string[] = []
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(String(input))
      const state = url.searchParams.get('state')!
      asked.push(state)
      return new Response(
        JSON.stringify({
          sessions: [
            {
              session_uuid: `sess-${state}`,
              state,
              type: 'phone_in',
              caller_id: '+972501234567',
              did: '+972747713099',
              created_at: '2026-08-20T10:00:00.000Z',
            },
          ],
          has_more: false,
        }),
        { status: 200 },
      )
    }

    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gw.test',
      fetch: fakeFetch,
    })
    const active = await client.reconcile()

    // `ended` and `new` are deliberately absent: one is over, the other is not
    // yet a call anyone can command.
    // `answered` and `connected` were folded into `established` on 2026-11-05.
    expect(asked).toEqual(['established', 'reconnecting', 'ringing', 'early_media', 'connecting'])
    expect(active.map((s) => s.sessionUuid)).toEqual([
      'sess-established',
      'sess-reconnecting',
      'sess-ringing',
      'sess-early_media',
      'sess-connecting',
    ])
  })

  it('returns nothing when no calls are live', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ sessions: [], has_more: false }), { status: 200 })

    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gw.test',
      fetch: fakeFetch,
    })

    await expect(client.reconcile()).resolves.toEqual([])
  })
})

/** A client whose HTTP calls all succeed, paired with a router we drive by hand. */
function harness() {
  const router = new EventRouter()
  const requests: string[] = []

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    requests.push(`${init?.method ?? 'GET'} ${url.pathname}`)
    return new Response(JSON.stringify({ operation_uuid: 'op', status: 'in_progress', room_id: 'room-1' }), {
      status: 200,
    })
  }

  const client = new VoiceClient({
    appUuid: 'a',
    apiKey: 'b',
    baseUrl: 'https://gw.test',
    fetch: fakeFetch,
    events: router,
  })
  return { client, router, requests }
}

describe('room', () => {
  it('resolves add() on the join event for that session', async () => {
    const { client, router, requests } = harness()

    // The wait is registered before the request goes out, so dispatching
    // immediately is the honest worst case rather than a convenience.
    const joined = client.room('room-1').add('sess-1', { timeoutMs: 200 })
    await router.dispatch(
      event({ event: 'room.participant.joined', sessionUuid: 'sess-1', roomId: 'room-1' }),
    )

    await expect(joined).resolves.toMatchObject({ event: 'room.participant.joined', sessionUuid: 'sess-1' })
    expect(requests).toContain('POST /v1/apps/a/rooms/room-1/participants')
  })

  it('ignores another session joining the same room', async () => {
    const { client, router } = harness()

    const joined = client.room('room-1').add('sess-1', { timeoutMs: 40 })
    await router.dispatch(
      event({ event: 'room.participant.joined', sessionUuid: 'sess-2', roomId: 'room-1' }),
    )

    // Participation events carry a session, which is the only thing that keeps
    // two concurrent add() calls apart.
    await expect(joined).rejects.toMatchObject({ name: 'VoiceTimeoutError' })
  })

  it('rejects add() when the session ends before it joins', async () => {
    const { client, router } = harness()

    const joined = client.room('room-1').add('sess-1', { timeoutMs: 200 })
    await router.dispatch(event({ event: 'session.ended', sessionUuid: 'sess-1', hangupCause: 'busy' }))

    await expect(joined).rejects.toMatchObject({ name: 'VoiceCommandFailedError' })
  })

  it('resolves delete() on room.deleted, matched by room', async () => {
    const { client, router, requests } = harness()

    const deleted = client.room('room-1').delete({ timeoutMs: 200 })
    // Room lifecycle events carry no session and no correlation id, so the room
    // is the only thing left to match on.
    await router.dispatch(event({ event: 'room.deleted', roomId: 'room-1', reason: 'requested' }))

    await expect(deleted).resolves.toMatchObject({ event: 'room.deleted', roomId: 'room-1' })
    expect(requests).toContain('DELETE /v1/apps/a/rooms/room-1')
  })

  it('ignores the deletion of a different room', async () => {
    const { client, router } = harness()

    const deleted = client.room('room-1').delete({ timeoutMs: 40 })
    await router.dispatch(event({ event: 'room.deleted', roomId: 'room-2', reason: 'requested' }))

    await expect(deleted).rejects.toMatchObject({ name: 'VoiceTimeoutError' })
  })

  it('refuses loop from a caller the types did not reach', async () => {
    const { client, requests } = harness()
    const room = client.room('room-1')
    const urls = ['https://x/hold.wav']
    const loop = { loop: true } as object

    // The platform removed it on 2026-11-02. Dropping it quietly would turn
    // hold music into one pass and then silence.
    await expect(room.play(urls, loop)).rejects.toThrow(TypeError)
    await expect(room.startPlaying(urls, loop)).rejects.toThrow(/room\.playback\.ended/)
    await expect(client.rooms.playbackPlay('room-1', { type: 'files', urls, ...loop })).rejects.toThrow(
      TypeError,
    )
    expect(requests).toEqual([])
  })
})

describe('close', () => {
  it('closes the router and its transport', async () => {
    const close = vi.fn()
    const router = new EventRouter({
      transport: { publish: () => {}, subscribe: () => {}, close },
    })
    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      fetch: (async () => new Response('{}')) as typeof fetch,
      events: router,
    })

    const wait = router.waitFor({ operationId: 'op-1', resolveOn: ['playback.stopped'], timeoutMs: 60_000 })
    void wait.promise.catch(() => {})
    expect(router.pendingWaits).toBe(1)

    await client.close()

    expect(close).toHaveBeenCalledTimes(1)
    // Nothing will feed these events any more, so holding them open would only
    // keep the timers and their listeners alive.
    expect(router.pendingWaits).toBe(0)
  })

  it('is a no-op for a client with no router', async () => {
    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      fetch: (async () => new Response('{}')) as typeof fetch,
    })

    await expect(client.close()).resolves.toBeUndefined()
  })
})

describe('hangup causes', () => {
  it('exposes the documented causes as a value applications can validate against', () => {
    expect(HANGUP_CAUSES).toContain('carrier_congested')
    expect(HANGUP_CAUSES).toContain('carrier_unreachable')
    expect(new Set(HANGUP_CAUSES).size).toBe(HANGUP_CAUSES.length)
    // Only the transient one is worth dialling again.
    expect(HANGUP_CAUSES.filter(isRetryableHangup)).toEqual(['carrier_congested'])
  })
})

describe('room, the rest of the surface', () => {
  it('reports talking only for its own room, and stops when unsubscribed', async () => {
    const { client, router } = harness()

    const seen: Array<[string, boolean]> = []
    const stop = client.room('room-1').onTalking((sessionUuid, talking) => seen.push([sessionUuid, talking]))

    await router.dispatch(
      event({
        event: 'room.participant.voice_activity_changed',
        roomId: 'room-1',
        sessionUuid: 's1',
        talking: true,
      }),
    )
    // A busy service runs many conferences at once, so the room filter is the
    // whole correctness argument for this listener.
    await router.dispatch(
      event({
        event: 'room.participant.voice_activity_changed',
        roomId: 'room-2',
        sessionUuid: 's9',
        talking: true,
      }),
    )
    stop()
    await router.dispatch(
      event({
        event: 'room.participant.voice_activity_changed',
        roomId: 'room-1',
        sessionUuid: 's1',
        talking: false,
      }),
    )

    expect(seen).toEqual([['s1', true]])
  })

  it('reports joins and leaves through one listener, and unsubscribes both', async () => {
    const { client, router } = harness()

    const seen: Array<[string, boolean]> = []
    const stop = client
      .room('room-1')
      .onParticipationChange((sessionUuid, joined) => seen.push([sessionUuid, joined]))

    await router.dispatch(event({ event: 'room.participant.joined', roomId: 'room-1', sessionUuid: 's1' }))
    await router.dispatch(
      event({ event: 'room.participant.left', roomId: 'room-1', sessionUuid: 's1', reason: 'hangup' }),
    )
    await router.dispatch(event({ event: 'room.participant.joined', roomId: 'room-2', sessionUuid: 's9' }))
    stop()
    await router.dispatch(event({ event: 'room.participant.joined', roomId: 'room-1', sessionUuid: 's2' }))

    // One returned function has to detach both underlying listeners, or the
    // leave half keeps firing after the caller thinks it has stopped.
    expect(seen).toEqual([
      ['s1', true],
      ['s1', false],
    ])
  })

  it('resolves remove() on the leave event for that session', async () => {
    const { client, router, requests } = harness()

    const left = client.room('room-1').remove('sess-1', { timeoutMs: 200 })
    await router.dispatch(
      event({ event: 'room.participant.left', roomId: 'room-1', sessionUuid: 'sess-1', reason: 'removed' }),
    )

    await expect(left).resolves.toMatchObject({ sessionUuid: 'sess-1' })
    expect(requests).toContain('DELETE /v1/apps/a/rooms/room-1/participants/sess-1')
  })

  it('starts a playback without waiting for its end', async () => {
    const { client, requests } = harness()

    await expect(client.room('room-1').startPlaying(['https://x/hold.wav'])).resolves.toBe('op')
    expect(requests).toContain('POST /v1/apps/a/rooms/room-1/playback/play')
  })

  it('routes participant controls through the session, not the room', async () => {
    const { client, requests } = harness()
    const room = client.room('room-1')

    await room.mute('sess-1')
    await room.unmute('sess-1')
    await room.setParticipantVolume('sess-1', 7, 'to_participant')
    await room.setPlaybackVolume(40)

    // Audience and volume are session endpoints even though they are
    // conceptually room operations, which is easy to get wrong when reading the
    // API alone. Mute and unmute became audiences on 2026-11-04.
    expect(requests).toEqual([
      'PUT /v1/apps/a/sessions/sess-1/room/audience',
      'PUT /v1/apps/a/sessions/sess-1/room/audience',
      'PATCH /v1/apps/a/sessions/sess-1/room/volume',
      'POST /v1/apps/a/rooms/room-1/playback/volume',
    ])
  })

  it('reads status and participants straight from the platform', async () => {
    const { client, requests } = harness()
    const room = client.room('room-1')

    await room.status()
    await room.participants()

    expect(requests).toEqual(['GET /v1/apps/a/rooms/room-1', 'GET /v1/apps/a/rooms/room-1/participants'])
  })

  it('resolves record() once the audio is confirmed to be reaching storage', async () => {
    const { client, router, requests } = harness()

    const recording = client.room('room-1').record({ timeoutMs: 200 })
    await router.dispatch(
      event({
        event: 'recording.became_available',
        roomId: 'room-1',
        recordingUuid: 'rec-1',
        pullUrl: 'https://x/rec-1.wav',
        expiresAt: '2026-08-21T10:00:00.000Z',
      }),
    )

    // Resolving on the 202 would hand back a URL that is not yet backed by
    // anything, and the first fetch of it would 404.
    await expect(recording).resolves.toMatchObject({
      recordingUuid: 'rec-1',
      mediaUrl: 'https://x/rec-1.wav',
    })
    expect(requests).toContain('POST /v1/apps/a/rooms/room-1/playback/record')
  })

  it('names the missing wiring when there is no router', () => {
    const client = new VoiceClient({ appUuid: 'a', apiKey: 'b', baseUrl: 'https://gw.test' })

    expect(() => client.room('room-1').onTalking(() => {})).toThrow(/EventRouter/)
  })
})

describe('playback source errors', () => {
  const failure = (detail: Record<string, unknown>) =>
    new Response(JSON.stringify({ message: 'Source failed', code: 'playback_source_error', detail }), {
      status: 502,
    })

  function clientAnswering(response: Response) {
    return new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gw.test',
      // A 502 is retryable by default, and retrying here would multiply the
      // wait without changing the outcome.
      maxRetries: 0,
      fetch: async () => response.clone(),
    })
  }

  it('names which entry of the playlist failed', async () => {
    const client = clientAnswering(
      failure({ reason: 'not_found', source_index: 1, retryable: false, upstream_status: 404 }),
    )

    const played = client.playback.play('sess-1', {
      type: 'files',
      urls: ['https://cdn.test/ok.wav', 'https://cdn.test/missing.wav'],
    })

    await expect(played).rejects.toMatchObject({
      name: 'VoicePlaybackSourceError',
      code: 'playback_source_error',
      sourceIndex: 1,
      reason: 'not_found',
    })
  })

  it('follows the platform verdict on retrying rather than the status code', async () => {
    // Both are 502, which `VoiceError.retryable` treats as retryable. A source
    // that 404s will 404 forever, and looping on it is the bug this exists to
    // prevent.
    const permanent = clientAnswering(failure({ reason: 'not_found', source_index: 0, retryable: false }))
    const transient = clientAnswering(failure({ reason: 'timeout', source_index: 0, retryable: true }))

    await expect(permanent.playback.play('s', { type: 'files', urls: ['x'] })).rejects.toMatchObject({
      retryable: false,
    })

    await expect(transient.playback.play('s', { type: 'files', urls: ['x'] })).rejects.toMatchObject({
      retryable: true,
    })
  })

  it('is still an unavailable error, so existing handling keeps working', async () => {
    const client = clientAnswering(failure({ reason: 'unreachable', source_index: 0 }))

    // The code was split out of `unavailable` on 2026-08-21. Subclassing means
    // a caller that already caught VoiceUnavailableError does not silently stop
    // catching this.
    await expect(client.playback.play('s', { type: 'files', urls: ['x'] })).rejects.toBeInstanceOf(
      VoiceUnavailableError,
    )
  })

  it('survives a 502 with no detail block at all', async () => {
    const client = clientAnswering(
      new Response(JSON.stringify({ code: 'playback_source_error' }), { status: 502 }),
    )

    // Older deployments, and any future one that omits it. Absent detail must
    // not become a crash inside the error constructor.
    await expect(client.playback.play('s', { type: 'files', urls: ['x'] })).rejects.toMatchObject({
      sourceIndex: null,
      reason: null,
      retryable: false,
    })
  })
})

/**
 * The response envelope as it stands after 2026-08-27, when `success` was
 * dropped and `error` became `message`, and after 2026-08-28, when retry timing
 * moved into the standard `Retry-After` header. Every body below is one the live
 * platform actually returned on 2026-08-31.
 */
describe('the error envelope', () => {
  /**
   * Fails one GET and hands back the error. Retries are off: each case is about
   * what the platform said, and a 429 would otherwise sit through its own wait.
   */
  async function failureFrom(status: number, body: unknown, headers?: Record<string, string>) {
    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gw.test',
      maxRetries: 0,
      fetch: async () => new Response(JSON.stringify(body), { status, headers }),
    })

    return client.sessions.get('sess-1').then(
      () => {
        throw new Error('the request was supposed to fail')
      },
      (cause: unknown) => cause as VoiceError,
    )
  }

  it('reads the prose out of the message field', async () => {
    const error = await failureFrom(404, { message: 'Session not found', code: 'not_found' })

    expect(error.name).toBe('VoiceNotFoundError')
    expect(error.code).toBe('not_found')
    // Degrading to "Request failed with HTTP 404" is the failure mode this
    // guards: the field was renamed, and reading only the old name is silent.
    expect(error.message).toBe('Session not found')
  })

  it('still reads the pre-2026-08-27 error field', async () => {
    const error = await failureFrom(404, { success: false, error: 'Session not found', code: 'not_found' })

    // The platform has changed this envelope twice already, so the old name is
    // kept as a fallback rather than deleted.
    expect(error.message).toBe('Session not found')
  })

  it('surfaces the single validation error the platform now returns', async () => {
    const error = await failureFrom(400, {
      message: 'The "channels" field is required',
      code: 'invalid_request',
    })

    expect(error.name).toBe('VoiceValidationError')
    // One error per response since 2026-08-27, named and specific, so it can be
    // shown to a developer as it stands.
    expect(error.message).toBe('The "channels" field is required')
  })

  it('tells a withdrawn route apart from an expired session, on the message', async () => {
    const route = await failureFrom(404, { message: 'No route matches this path', code: 'not_found' })
    const session = await failureFrom(404, { message: 'Session not found', code: 'not_found' })

    // Both are `code: not_found` and only the prose differs, so the rename broke
    // this discrimination entirely rather than degrading it.
    expect(route.name).toBe('VoiceRouteNotFoundError')
    expect(route).toBeInstanceOf(VoiceNotFoundError)
    expect(session.name).toBe('VoiceNotFoundError')
  })

  /** The wait a 429 came back with, having first confirmed it is a rate limit. */
  async function retryAfterFrom(body: unknown, headers?: Record<string, string>): Promise<number> {
    const error = await failureFrom(429, body, headers)
    expect(error).toBeInstanceOf(VoiceRateLimitError)
    return (error as VoiceRateLimitError).retryAfter
  }

  it('takes the wait from Retry-After as a count of seconds', async () => {
    const seconds = await retryAfterFrom(
      { message: 'Too many requests', code: 'rate_limited' },
      { 'Retry-After': '12' },
    )

    expect(seconds).toBe(12)
  })

  it('takes the wait from Retry-After as an HTTP-date', async () => {
    const seconds = await retryAfterFrom(
      { message: 'Too many requests', code: 'rate_limited' },
      { 'Retry-After': new Date(Date.now() + 30_000).toUTCString() },
    )

    // RFC 9110 allows either form. The date is resolved against the local clock,
    // so the assertion allows for the second that may pass during the test.
    expect(seconds).toBeGreaterThanOrEqual(28)
    expect(seconds).toBeLessThanOrEqual(31)
  })

  it('treats an HTTP-date already in the past as no wait at all', async () => {
    const seconds = await retryAfterFrom(
      { code: 'rate_limited' },
      { 'Retry-After': new Date(Date.now() - 60_000).toUTCString() },
    )

    // A skewed clock or a response that sat in a queue must not turn into a
    // negative delay handed to setTimeout.
    expect(seconds).toBe(0)
  })

  it('falls back to a second when Retry-After is not a value at all', async () => {
    const seconds = await retryAfterFrom({ code: 'rate_limited' }, { 'Retry-After': 'in a little while' })

    // Unparseable must mean "we were not told", not NaN.
    expect(seconds).toBe(1)
  })

  it('falls back to the pre-2026-08-28 retry_after body field', async () => {
    expect(await retryAfterFrom({ code: 'rate_limited', retry_after: 7 })).toBe(7)
  })

  it('prefers the header over the body field when a gateway sends both', async () => {
    // The header is where the platform now states this, so a stale body field
    // must not hold the caller back for a minute and a half.
    expect(await retryAfterFrom({ code: 'rate_limited', retry_after: 90 }, { 'Retry-After': '3' })).toBe(3)
  })

  it('reports a malformed Authorization header as an auth failure, not a bad request', async () => {
    const error = await failureFrom(400, {
      message: 'Missing Authorization header. Expected format: Bearer <app_uuid>:<api_key>',
      code: 'invalid_authorization_header',
    })

    // It arrives as a 400, so the status alone would make it a
    // VoiceValidationError and send the caller hunting through a request body
    // that is perfectly fine.
    expect(error).toBeInstanceOf(VoiceAuthError)
    expect(error.code).toBe('invalid_authorization_header')
    expect(error.status).toBe(400)
  })

  it('still reports a wrong key as an auth failure', async () => {
    const error = await failureFrom(401, { message: 'Invalid API key', code: 'unauthorized' })

    // The other half of the split: the header was well formed, the key was not
    // one the platform knows.
    expect(error).toBeInstanceOf(VoiceAuthError)
    expect(error.message).toBe('Invalid API key')
  })
})
