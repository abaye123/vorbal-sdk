import { describe, expect, it, vi } from 'vitest'
import {
  HANGUP_CAUSES,
  Transport,
  VoiceClient,
  VoiceConnectionError,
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
    expect(asked).toEqual(['answered', 'ringing', 'early_media', 'connecting'])
    expect(active.map((s) => s.sessionUuid)).toEqual([
      'sess-answered',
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
    await router.dispatch(event({ event: 'room.member.joined', sessionUuid: 'sess-1', roomId: 'room-1' }))

    await expect(joined).resolves.toMatchObject({ event: 'room.member.joined', sessionUuid: 'sess-1' })
    expect(requests).toContain('POST /api/v1/rooms/room-1/members')
  })

  it('ignores another session joining the same room', async () => {
    const { client, router } = harness()

    const joined = client.room('room-1').add('sess-1', { timeoutMs: 40 })
    await router.dispatch(event({ event: 'room.member.joined', sessionUuid: 'sess-2', roomId: 'room-1' }))

    // Membership events carry a session, which is the only thing that keeps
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
    expect(requests).toContain('DELETE /api/v1/rooms/room-1')
  })

  it('ignores the deletion of a different room', async () => {
    const { client, router } = harness()

    const deleted = client.room('room-1').delete({ timeoutMs: 40 })
    await router.dispatch(event({ event: 'room.deleted', roomId: 'room-2', reason: 'requested' }))

    await expect(deleted).rejects.toMatchObject({ name: 'VoiceTimeoutError' })
  })

  it('refuses to await a looping playback', async () => {
    const { client, requests } = harness()

    // Looping audio has no end, so the promise could only ever time out. The
    // caller is pointed at startPlaying() instead of being left to find out.
    await expect(client.room('room-1').play(['https://x/hold.wav'], { loop: true })).rejects.toThrow(
      TypeError,
    )
    await expect(client.room('room-1').play(['https://x/hold.wav'], { loop: true })).rejects.toThrow(
      /startPlaying/,
    )
    // Nothing was sent, so no playback is left running in the room.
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
        event: 'room.member.voice_activity_changed',
        roomId: 'room-1',
        sessionUuid: 's1',
        talking: true,
      }),
    )
    // A busy service runs many conferences at once, so the room filter is the
    // whole correctness argument for this listener.
    await router.dispatch(
      event({
        event: 'room.member.voice_activity_changed',
        roomId: 'room-2',
        sessionUuid: 's9',
        talking: true,
      }),
    )
    stop()
    await router.dispatch(
      event({
        event: 'room.member.voice_activity_changed',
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
      .onMembershipChange((sessionUuid, joined) => seen.push([sessionUuid, joined]))

    await router.dispatch(event({ event: 'room.member.joined', roomId: 'room-1', sessionUuid: 's1' }))
    await router.dispatch(
      event({ event: 'room.member.left', roomId: 'room-1', sessionUuid: 's1', reason: 'hangup' }),
    )
    await router.dispatch(event({ event: 'room.member.joined', roomId: 'room-2', sessionUuid: 's9' }))
    stop()
    await router.dispatch(event({ event: 'room.member.joined', roomId: 'room-1', sessionUuid: 's2' }))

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
      event({ event: 'room.member.left', roomId: 'room-1', sessionUuid: 'sess-1', reason: 'removed' }),
    )

    await expect(left).resolves.toMatchObject({ sessionUuid: 'sess-1' })
    expect(requests).toContain('DELETE /api/v1/rooms/room-1/members/sess-1')
  })

  it('starts a looping playback without waiting for an end that never comes', async () => {
    const { client, requests } = harness()

    await expect(client.room('room-1').startPlaying(['https://x/hold.wav'], { loop: true })).resolves.toBe(
      'op',
    )
    expect(requests).toContain('POST /api/v1/rooms/room-1/playback/play')
  })

  it('routes member controls through the session, not the room', async () => {
    const { client, requests } = harness()
    const room = client.room('room-1')

    await room.mute('sess-1')
    await room.unmute('sess-1')
    await room.setMemberVolume('sess-1', 7, 'out')
    await room.setPlaybackVolume(40)

    // Mute and volume are session endpoints even though they are conceptually
    // room operations, which is easy to get wrong when reading the API alone.
    expect(requests).toEqual([
      'POST /v1/sessions/sess-1/room/mute',
      'POST /v1/sessions/sess-1/room/unmute',
      'POST /v1/sessions/sess-1/room/volume',
      'POST /api/v1/rooms/room-1/playback/volume',
    ])
  })

  it('reads status and membership straight from the platform', async () => {
    const { client, requests } = harness()
    const room = client.room('room-1')

    await room.status()
    await room.members()

    expect(requests).toEqual(['GET /api/v1/rooms/room-1', 'GET /api/v1/rooms/room-1/members'])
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
    await expect(recording).resolves.toMatchObject({ recordingUuid: 'rec-1', pullUrl: 'https://x/rec-1.wav' })
    expect(requests).toContain('POST /api/v1/rooms/room-1/playback/record')
  })

  it('names the missing wiring when there is no router', () => {
    const client = new VoiceClient({ appUuid: 'a', apiKey: 'b', baseUrl: 'https://gw.test' })

    expect(() => client.room('room-1').onTalking(() => {})).toThrow(/EventRouter/)
  })
})

describe('playback source errors', () => {
  const failure = (detail: Record<string, unknown>) =>
    new Response(
      JSON.stringify({ success: false, error: 'Source failed', code: 'playback_source_error', detail }),
      {
        status: 502,
      },
    )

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
      new Response(JSON.stringify({ success: false, code: 'playback_source_error' }), { status: 502 }),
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
