import { describe, expect, it, vi } from 'vitest'
import { EventRouter, VoiceCommandFailedError } from '../src/router.js'
import { VoiceClient } from '../src/index.js'
import type { VoiceEvent } from '../src/webhooks/events.js'

/**
 * The correlation layer exists to make one guarantee: a wait is registered
 * before the command is dispatched, so an event that arrives immediately is
 * still caught. These tests hold it to that.
 */

function event(partial: Partial<VoiceEvent> & { event: string }): VoiceEvent {
  return {
    aud: 'app_test',
    timestamp: '2026-08-20T10:00:00.000Z',
    webhookId: null,
    ...partial,
  } as VoiceEvent
}

describe('correlation', () => {
  it('matches an event to a wait by operation id', async () => {
    const router = new EventRouter()

    const promise = router.runCommand(
      async (operationId) => {
        // Simulates the platform emitting the outcome before the HTTP response
        // for the command has been read, which is the race this design exists
        // to survive.
        await router.dispatch(event({ event: 'playback.stopped', operationUuid: operationId }))
      },
      { resolveOn: ['playback.stopped'] },
    )

    await expect(promise).resolves.toMatchObject({ event: 'playback.stopped' })
  })

  it('survives an event that lands before send() even returns', async () => {
    const router = new EventRouter()
    let captured = ''

    const promise = router.runCommand(
      (operationId) => {
        captured = operationId
        // Dispatched synchronously, the worst case for a naive implementation.
        void router.dispatch(event({ event: 'digits.collected', operationUuid: operationId, digits: '1234' }))
        return Promise.resolve()
      },
      { resolveOn: ['digits.collected'] },
    )

    const result = (await promise) as { digits: string }
    expect(result.digits).toBe('1234')
    expect(captured).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('falls back to the session when an event carries no operation id', async () => {
    const router = new EventRouter()

    // session.answered deliberately omits the correlation id, so waits on it
    // have to be keyed by session.
    const promise = router.runCommand(
      async () => {
        await router.dispatch(event({ event: 'session.answered', sessionUuid: 'sess-42' }))
      },
      { sessionUuid: 'sess-42', resolveOn: ['session.answered'] },
    )

    await expect(promise).resolves.toMatchObject({ sessionUuid: 'sess-42' })
  })

  it('ignores events belonging to a different session', async () => {
    const router = new EventRouter()
    const wait = router.waitFor({ sessionUuid: 'mine', resolveOn: ['session.ended'], timeoutMs: 60 })

    await router.dispatch(event({ event: 'session.ended', sessionUuid: 'someone-else' }))
    await expect(wait.promise).rejects.toMatchObject({ name: 'VoiceTimeoutError' })
  })

  it('rejects on an event listed in rejectOn', async () => {
    const router = new EventRouter()

    const promise = router.runCommand(
      async (operationId) => {
        await router.dispatch(
          event({ event: 'playback.failed', operationUuid: operationId, reason: 'file_not_found' }),
        )
      },
      { resolveOn: ['playback.stopped'], rejectOn: ['playback.failed'] },
    )

    await expect(promise).rejects.toBeInstanceOf(VoiceCommandFailedError)
    await expect(promise).rejects.toThrow(/file_not_found/)
  })

  it('tears the wait down when the command itself fails to send', async () => {
    const router = new EventRouter()

    await expect(
      router.runCommand(
        async () => {
          throw new Error('network down')
        },
        { resolveOn: ['playback.stopped'] },
      ),
    ).rejects.toThrow('network down')

    // A leaked wait would sit here until it timed out.
    expect(router.pendingWaits).toBe(0)
  })

  it('times out without cancelling anything remotely', async () => {
    const router = new EventRouter()
    const wait = router.waitFor({ operationId: 'op-1', resolveOn: ['playback.stopped'], timeoutMs: 40 })

    await expect(wait.promise).rejects.toMatchObject({ name: 'VoiceTimeoutError', operationId: 'op-1' })
  })
})

describe('listeners', () => {
  it('delivers to name listeners and to onAny', async () => {
    const router = new EventRouter()
    const byName = vi.fn()
    const any = vi.fn()

    router.on('session.created', byName)
    router.onAny(any)
    await router.dispatch(event({ event: 'session.created', sessionUuid: 's' }))

    expect(byName).toHaveBeenCalledTimes(1)
    expect(any).toHaveBeenCalledTimes(1)
  })

  it('keeps going when one listener throws', async () => {
    const router = new EventRouter()
    const healthy = vi.fn()

    router.on('session.created', () => {
      throw new Error('bad listener')
    })
    router.on('session.created', healthy)
    await router.dispatch(event({ event: 'session.created', sessionUuid: 's' }))

    expect(healthy).toHaveBeenCalledTimes(1)
  })

  it('stops delivering after unsubscribe', async () => {
    const router = new EventRouter()
    const listener = vi.fn()

    const off = router.on('session.ended', listener)
    off()
    await router.dispatch(event({ event: 'session.ended', sessionUuid: 's' }))

    expect(listener).not.toHaveBeenCalled()
  })
})

describe('transport', () => {
  it('delivers once when a transport fans events out', async () => {
    // Mimics pub/sub: publish comes back around to the same subscriber.
    let handler: ((e: VoiceEvent) => void) | undefined
    const transport = {
      publish: (e: VoiceEvent) => handler?.(e),
      subscribe: (h: (e: VoiceEvent) => void) => {
        handler = h
      },
    }

    const router = new EventRouter({ transport })
    const listener = vi.fn()
    router.onAny(listener)

    await router.dispatch(event({ event: 'session.created', sessionUuid: 's' }))
    expect(listener).toHaveBeenCalledTimes(1)
  })
})

describe('gather', () => {
  /** A client whose HTTP calls all succeed, paired with a router we drive by hand. */
  function harness() {
    const router = new EventRouter()
    const sent: Array<Record<string, unknown>> = []

    const fakeFetch: typeof fetch = async (_url, init) => {
      const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {}
      const headers = (init?.headers ?? {}) as Record<string, string>
      const operationId = headers['Operation-UUID']!
      sent.push({ ...body, __operationId: operationId })
      return new Response(JSON.stringify({ operation_uuid: operationId, status: 'in_progress' }), {
        status: 200,
      })
    }

    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://x',
      fetch: fakeFetch,
      events: router,
    })
    return { client, router, sent }
  }

  /** Answers each collect with a scripted outcome, in order. */
  function scriptOutcomes(router: EventRouter, sent: Array<Record<string, unknown>>, statuses: string[]) {
    let index = 0
    router.onAny(() => {})
    const timer = setInterval(() => {
      const pending = sent[index]
      if (!pending) return
      const status = statuses[index] ?? 'success'
      index += 1
      void router.dispatch(
        event({
          event: 'digits.collected',
          operationUuid: pending.__operationId as string,
          digits: status === 'success' ? '1234' : '',
          terminator: '',
          status,
        }),
      )
    }, 5)
    return () => clearInterval(timer)
  }

  it('retries on a bad outcome and reports the attempt count', async () => {
    const { client, router, sent } = harness()
    const stop = scriptOutcomes(router, sent, ['no_input', 'invalid', 'success'])

    const result = await client.call('sess-1').gather({
      promptFiles: ['https://x/menu.wav'],
      maxDigits: 4,
      retries: 2,
      onNoInput: ['https://x/nothing-heard.wav'],
      onInvalid: ['https://x/try-again.wav'],
    })
    stop()

    expect(result.status).toBe('success')
    expect(result.digits).toBe('1234')
    expect(result.attempts).toBe(3)
  })

  it('prepends the retry message to the next prompt rather than playing it alone', async () => {
    const { client, router, sent } = harness()
    const stop = scriptOutcomes(router, sent, ['no_input', 'success'])

    await client.call('sess-1').gather({
      promptFiles: ['https://x/menu.wav'],
      retries: 1,
      onNoInput: ['https://x/nothing-heard.wav'],
    })
    stop()

    // A separate playback would be replaced the instant the next collect
    // starts, so the caller would never hear it.
    expect(sent[1]!.prompt_files).toEqual(['https://x/nothing-heard.wav', 'https://x/menu.wav'])
  })

  it('stops as soon as the outcome is good', async () => {
    const { client, router, sent } = harness()
    const stop = scriptOutcomes(router, sent, ['success'])

    const result = await client.call('sess-1').gather({ maxDigits: 4, retries: 3 })
    stop()

    expect(result.attempts).toBe(1)
    expect(sent).toHaveLength(1)
  })
})

describe('missing router', () => {
  it('explains the wiring instead of hanging forever', async () => {
    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      fetch: (async () => new Response('{}')) as typeof fetch,
    })

    await expect(client.call('sess-1').answer()).rejects.toThrow(/requires an EventRouter/)
  })
})

describe('cancellation', () => {
  it('aborts a wait from outside via an AbortSignal', async () => {
    const router = new EventRouter()
    const controller = new AbortController()

    const wait = router.waitFor({
      operationId: 'op-1',
      resolveOn: ['playback.stopped'],
      timeoutMs: 60_000,
      signal: controller.signal,
    })
    controller.abort()

    // Same error as a timeout: the wait ended with no outcome while the command
    // may still be running, so the caller recovers the same way either way.
    await expect(wait.promise).rejects.toMatchObject({ name: 'VoiceTimeoutError', operationId: 'op-1' })
    await expect(wait.promise).rejects.toThrow(/aborted/)
    expect(router.pendingWaits).toBe(0)
  })

  it('rejects immediately when the signal is already aborted', async () => {
    const router = new EventRouter()

    const wait = router.waitFor({
      sessionUuid: 'sess-1',
      resolveOn: ['session.answered'],
      signal: AbortSignal.abort(),
    })

    await expect(wait.promise).rejects.toMatchObject({ name: 'VoiceTimeoutError' })
    expect(router.pendingWaits).toBe(0)
  })

  it('ignores an abort that arrives after the event did', async () => {
    const router = new EventRouter()
    const controller = new AbortController()

    const wait = router.waitFor({
      sessionUuid: 'sess-1',
      resolveOn: ['session.answered'],
      signal: controller.signal,
    })
    await router.dispatch(event({ event: 'session.answered', sessionUuid: 'sess-1' }))
    // A shutdown racing a successful outcome must not turn it into a failure.
    controller.abort()

    await expect(wait.promise).resolves.toMatchObject({ event: 'session.answered' })
  })
})

describe('session ids with a stripped node prefix', () => {
  const failure = (sessionUuid: string) =>
    ({
      event: 'session.ended',
      sessionUuid,
      answered: false,
      hangupCause: 'failed',
      hangupBy: 'system',
      aud: 'app_test',
      timestamp: '2026-08-21T13:03:24.226Z',
      webhookId: null,
    }) as unknown as VoiceEvent

  it('matches a bare UUID against the prefixed id we are waiting on', async () => {
    const router = new EventRouter()
    const wait = router.waitFor({
      sessionUuid: 'tB0vs-5f5218ea-f018-4c29-9cca-49d0f3cdd2b5',
      resolveOn: ['session.ended'],
      timeoutMs: 200,
    })

    // The platform strips the node prefix on its own error path. Matching
    // strictly would drop precisely the events that report a failure, leaving
    // the caller with a command that was accepted and then silence.
    await router.dispatch(failure('5f5218ea-f018-4c29-9cca-49d0f3cdd2b5'))

    await expect(wait.promise).resolves.toMatchObject({ hangupCause: 'failed' })
  })

  it('matches in the other direction too', async () => {
    const router = new EventRouter()
    const wait = router.waitFor({
      sessionUuid: '5f5218ea-f018-4c29-9cca-49d0f3cdd2b5',
      resolveOn: ['session.ended'],
      timeoutMs: 200,
    })

    await router.dispatch(failure('tB0vs-5f5218ea-f018-4c29-9cca-49d0f3cdd2b5'))

    await expect(wait.promise).resolves.toMatchObject({ hangupCause: 'failed' })
  })

  it('never conflates two sessions that differ by more than the prefix', async () => {
    const router = new EventRouter()
    const wait = router.waitFor({
      sessionUuid: 'tB0vs-5f5218ea-f018-4c29-9cca-49d0f3cdd2b5',
      resolveOn: ['session.ended'],
      timeoutMs: 40,
    })

    // A different UUID, and the same UUID under a different node prefix. The
    // tolerance must not turn into "any suffix will do".
    await router.dispatch(failure('11111111-f018-4c29-9cca-49d0f3cdd2b5'))
    await router.dispatch(failure('other-5f5218ea-f018-4c29-9cca-49d0f3cdd2b5'))

    await expect(wait.promise).rejects.toMatchObject({ name: 'VoiceTimeoutError' })
  })
})
