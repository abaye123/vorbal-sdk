import { describe, expect, it } from 'vitest'
import { VoiceClient } from '../src/index.js'
import { EventRouter } from '../src/router.js'
import type { VoiceEvent } from '../src/webhooks/events.js'

/**
 * Layer 2 for calls.
 *
 * The interesting behaviour is not that a command is sent - `coverage.test.ts`
 * already proves every endpoint is reachable - but that the right event settles
 * the right promise, that `session.ended` cuts a wait short instead of leaving
 * it to time out, and that `gather()`'s retry loop composes its prompts the way
 * the platform's replace-on-new-playback rule requires.
 */

function event(partial: Partial<VoiceEvent> & { event: string }): VoiceEvent {
  return {
    aud: 'app_test',
    timestamp: '2026-08-20T10:00:00.000Z',
    webhookId: null,
    ...partial,
  } as VoiceEvent
}

interface Sent {
  method: string
  path: string
  operationId: string | null
  body: Record<string, unknown> | null
}

/**
 * A client whose HTTP calls all succeed, recording the `Operation-UUID` of each.
 *
 * Capturing that header is what makes these tests honest: a wait correlates on
 * the id the library actually sent, so replying with an id we invented in the
 * test would prove nothing.
 */
function harness() {
  const router = new EventRouter()
  const sent: Sent[] = []

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    sent.push({
      method: init?.method ?? 'GET',
      path: url.pathname,
      operationId: headers.get('Operation-UUID'),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    })
    return new Response(
      JSON.stringify({ operation_uuid: headers.get('Operation-UUID'), status: 'in_progress' }),
      {
        status: 202,
      },
    )
  }

  const client = new VoiceClient({
    appUuid: 'a',
    apiKey: 'b',
    baseUrl: 'https://gw.test',
    fetch: fakeFetch,
    events: router,
  })

  /** Waits for the command at `index` to have been sent, then returns its id. */
  const idOf = async (index: number): Promise<string> => {
    for (let attempt = 0; attempt < 50 && sent.length <= index; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    const id = sent[index]?.operationId
    if (!id) throw new Error(`no command sent at index ${index}`)
    return id
  }

  return { client, router, sent, idOf }
}

describe('call.answer', () => {
  it('resolves on session.established for that session', async () => {
    const { client, router } = harness()

    const answered = client.call('sess-1').answer({ timeoutMs: 200 })
    await router.dispatch(event({ event: 'session.established', sessionUuid: 'sess-1', type: 'phone_in' }))

    // The platform stopped sending session.answered on 2026-11-05. Waiting for
    // it alone is what made every answer time out on 0.4.0.
    await expect(answered).resolves.toMatchObject({ event: 'session.established', type: 'phone_in' })
  })

  it('still resolves on a late session.answered retry, through the alias', async () => {
    const { client, router } = harness()

    const answered = client.call('sess-1').answer({ timeoutMs: 200 })
    await router.dispatch(event({ event: 'session.answered', sessionUuid: 'sess-1' }))

    await expect(answered).resolves.toMatchObject({ event: 'session.answered' })
  })

  it('wakes a listener still registered on session.answered', async () => {
    const { router } = harness()
    const heard: string[] = []
    router.on('session.answered', (e) => {
      heard.push(e.event)
    })

    await router.dispatch(event({ event: 'session.established', sessionUuid: 'sess-1', type: 'phone_in' }))

    expect(heard).toEqual(['session.established'])
  })

  it('rejects when the caller gives up before the answer completes', async () => {
    const { client, router } = harness()

    const answered = client.call('sess-1').answer({ timeoutMs: 200 })
    await router.dispatch(
      event({ event: 'session.ended', sessionUuid: 'sess-1', answered: false, hangupCause: 'cancelled' }),
    )

    // Without session.ended in rejectOn this would sit until the timeout while
    // the rest of the flow kept commanding a call that no longer exists.
    await expect(answered).rejects.toMatchObject({ name: 'VoiceCommandFailedError' })
  })

  it('sends no body at all', async () => {
    const { client, router, sent } = harness()

    const answered = client.call('sess-1').answer({ timeoutMs: 200 })
    await router.dispatch(event({ event: 'session.established', sessionUuid: 'sess-1', type: 'phone_in' }))
    await answered

    // Since 2026-08-19 the correlation id is a header and answer takes no body.
    // Sending `{ operation_uuid }` here fails with a flat 400.
    expect(sent[0]?.body).toBeNull()
    expect(sent[0]?.operationId).toMatch(/^[0-9a-f-]{36}$/)
  })
})

describe('call.play', () => {
  it('resolves on the playback.stopped carrying its own operation id', async () => {
    const { client, router, idOf } = harness()

    const played = client.call('sess-1').play(['https://cdn.test/a.wav'])
    const mine = await idOf(0)

    // Another playback finishing must not settle this one.
    await router.dispatch(event({ event: 'playback.stopped', operationUuid: 'someone-else', urls: [] }))
    await router.dispatch(event({ event: 'playback.stopped', operationUuid: mine, urls: [] }))

    await expect(played).resolves.toMatchObject({ operationUuid: mine })
  })

  it('rejects on playback.failed', async () => {
    const { client, router, idOf } = harness()

    const played = client.call('sess-1').play(['https://cdn.test/a.wav'])
    const mine = await idOf(0)
    await router.dispatch(
      event({ event: 'playback.failed', operationUuid: mine, reason: 'fetch_failed', urls: [] }),
    )

    await expect(played).rejects.toMatchObject({ name: 'VoiceCommandFailedError' })
  })

  it('sends a plain URL list as a files playlist', async () => {
    const { client, router, idOf, sent } = harness()

    const played = client.call('sess-1').play(['https://cdn.test/a.wav', 'https://cdn.test/b.wav'])
    const mine = await idOf(0)
    await router.dispatch(event({ event: 'playback.stopped', operationUuid: mine, urls: [] }))
    await played

    expect(sent[0]?.body).toMatchObject({
      type: 'files',
      urls: ['https://cdn.test/a.wav', 'https://cdn.test/b.wav'],
    })
  })
})

describe('call.gather', () => {
  it('returns the first successful collection without retrying', async () => {
    const { client, router, idOf, sent } = harness()

    const gathered = client.call('sess-1').gather({ promptFiles: ['https://cdn.test/menu.wav'], retries: 2 })
    const first = await idOf(0)
    await router.dispatch(
      event({
        event: 'digits.collected',
        operationUuid: first,
        status: 'success',
        digits: '1',
        terminator: '',
      }),
    )

    await expect(gathered).resolves.toMatchObject({ status: 'success', digits: '1', attempts: 1 })
    expect(sent).toHaveLength(1)
  })

  it('prepends the retry prompt rather than playing it separately', async () => {
    const { client, router, idOf, sent } = harness()

    const gathered = client.call('sess-1').gather({
      promptFiles: ['https://cdn.test/menu.wav'],
      retries: 1,
      onInvalid: ['https://cdn.test/not-an-option.wav'],
    })

    const first = await idOf(0)
    await router.dispatch(
      event({
        event: 'digits.collected',
        operationUuid: first,
        status: 'invalid',
        digits: '9',
        terminator: '',
      }),
    )

    const second = await idOf(1)
    await router.dispatch(
      event({
        event: 'digits.collected',
        operationUuid: second,
        status: 'success',
        digits: '2',
        terminator: '',
      }),
    )

    await expect(gathered).resolves.toMatchObject({ status: 'success', digits: '2', attempts: 2 })

    // A separate playback would be replaced the instant the next collect
    // started, so the caller would never hear the apology. One playlist is the
    // only arrangement that works.
    expect(sent[1]?.body).toMatchObject({
      prompt_files: ['https://cdn.test/not-an-option.wav', 'https://cdn.test/menu.wav'],
    })
    expect(sent).toHaveLength(2)
  })

  it('uses the no-input prompt when nothing was pressed', async () => {
    const { client, router, idOf, sent } = harness()

    const gathered = client.call('sess-1').gather({
      promptFiles: ['https://cdn.test/menu.wav'],
      retries: 1,
      onInvalid: ['https://cdn.test/not-an-option.wav'],
      onNoInput: ['https://cdn.test/still-there.wav'],
    })

    const first = await idOf(0)
    await router.dispatch(
      event({
        event: 'digits.collected',
        operationUuid: first,
        status: 'no_input',
        digits: '',
        terminator: '',
      }),
    )

    const second = await idOf(1)
    await router.dispatch(
      event({
        event: 'digits.collected',
        operationUuid: second,
        status: 'success',
        digits: '3',
        terminator: '',
      }),
    )
    await gathered

    // Silence and a wrong key are different mistakes and deserve different
    // things said back.
    expect(sent[1]?.body).toMatchObject({
      prompt_files: ['https://cdn.test/still-there.wav', 'https://cdn.test/menu.wav'],
    })
  })

  it('gives up after the retries are exhausted and reports the last status', async () => {
    const { client, router, idOf, sent } = harness()

    const gathered = client.call('sess-1').gather({ retries: 1 })

    for (const attempt of [0, 1]) {
      const id = await idOf(attempt)
      await router.dispatch(
        event({
          event: 'digits.collected',
          operationUuid: id,
          status: 'no_input',
          digits: '',
          terminator: '',
        }),
      )
    }

    await expect(gathered).resolves.toMatchObject({ status: 'no_input', attempts: 2 })
    expect(sent).toHaveLength(2)
  })

  it('does not retry a status outside retryOn', async () => {
    const { client, router, idOf, sent } = harness()

    const gathered = client.call('sess-1').gather({ retries: 3, retryOn: ['no_input'] })
    const first = await idOf(0)
    await router.dispatch(
      event({
        event: 'digits.collected',
        operationUuid: first,
        status: 'invalid',
        digits: '9',
        terminator: '',
      }),
    )

    await expect(gathered).resolves.toMatchObject({ status: 'invalid', attempts: 1 })
    expect(sent).toHaveLength(1)
  })
})

describe('call.sendDigits', () => {
  it('expands a string into one key action per character', async () => {
    const { client, sent } = harness()

    await client.call('sess-1').sendDigits('1#')

    expect(sent[0]?.body).toMatchObject({
      sequence: [
        { type: 'key', digit: '1' },
        { type: 'key', digit: '#' },
      ],
    })
  })
})

describe('call.hangup and waitForEnd', () => {
  it('resolves hangup on session.ended', async () => {
    const { client, router } = harness()

    const done = client.call('sess-1').hangup({ timeoutMs: 200 })
    await router.dispatch(
      event({ event: 'session.ended', sessionUuid: 'sess-1', hangupCause: 'completed', answered: true }),
    )

    await expect(done).resolves.toMatchObject({ hangupCause: 'completed' })
  })

  it('waitForEnd resolves without sending anything', async () => {
    const { client, router, sent } = harness()

    const ended = client.call('sess-1').waitForEnd({ timeoutMs: 200 })
    await router.dispatch(
      event({ event: 'session.ended', sessionUuid: 'sess-1', hangupCause: 'busy', answered: false }),
    )

    await expect(ended).resolves.toMatchObject({ hangupCause: 'busy' })
    expect(sent).toEqual([])
  })
})

describe('call.onDigit', () => {
  it('reports only digits from its own session, and stops when unsubscribed', async () => {
    const { client, router } = harness()

    const heard: string[] = []
    const stop = client.call('sess-1').onDigit((digit) => heard.push(digit))

    await router.dispatch(event({ event: 'dtmf.received', sessionUuid: 'sess-1', digit: '1' }))
    await router.dispatch(event({ event: 'dtmf.received', sessionUuid: 'sess-2', digit: '9' }))
    stop()
    await router.dispatch(event({ event: 'dtmf.received', sessionUuid: 'sess-1', digit: '2' }))

    expect(heard).toEqual(['1'])
  })
})

describe('without a router', () => {
  it('names the missing wiring instead of hanging forever', async () => {
    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gw.test',
      fetch: async () => new Response('{}', { status: 202 }),
    })

    // Silence here would mean a promise that never settles, which is far worse
    // to diagnose than an error naming the option that is missing.
    await expect(client.call('sess-1').answer()).rejects.toMatchObject({ name: 'MissingRouterError' })
    await expect(client.call('sess-1').answer()).rejects.toThrow(/EventRouter/)
  })
})
