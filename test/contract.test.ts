import { describe, expect, it } from 'vitest'
import { VoiceClient } from '../src/index.js'

/**
 * Wire-level contract tests.
 *
 * These assert what actually goes out on the socket, not what the code intends
 * to send. That distinction matters: on 2026-08-19 the platform moved the
 * correlation id from the request body to the `Operation-Id` header, and the
 * only visible symptom was that answering a call started returning
 * `400 Invalid request body`. A test at this level names the cause immediately.
 */

interface Captured {
  method: string
  url: string
  headers: Record<string, string>
  body: unknown
  rawBody: string | undefined
}

function clientThatCaptures(respondWith: unknown = { operation_uuid: 'op-1', status: 'in_progress' }) {
  const calls: Captured[] = []

  const fakeFetch: typeof fetch = async (input, init) => {
    const rawBody = init?.body as string | undefined
    calls.push({
      method: init?.method ?? 'GET',
      url: String(input),
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
      body: rawBody === undefined ? undefined : JSON.parse(rawBody),
      rawBody,
    })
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

describe('correlation id placement', () => {
  it('sends the correlation id as the Operation-Id header', async () => {
    const { client, calls } = clientThatCaptures()
    await client.sessions.answer('sess-1', { operationId: 'op-abc' })

    expect(calls[0]!.headers['Operation-Id']).toBe('op-abc')
  })

  it('never puts operation_uuid in a request body', async () => {
    const { client, calls } = clientThatCaptures()

    await client.sessions.answer('sess-1')
    await client.playback.play('sess-1', { type: 'files', urls: ['https://x/y.wav'] })
    await client.playback.seekForward('sess-1', 10_000)
    await client.dtmf.collect('sess-1', { maxDigits: 4 })
    await client.recording.start('sess-1')

    for (const call of calls) {
      expect(call.rawBody ?? '').not.toContain('operation_uuid')
    }
  })

  it('sends no body at all for commands that take none', async () => {
    const { client, calls } = clientThatCaptures()
    await client.sessions.answer('sess-1')
    await client.playback.pause('sess-1')

    for (const call of calls) {
      expect(call.rawBody).toBeUndefined()
      expect(call.headers['Content-Type']).toBeUndefined()
    }
  })
})

describe('idempotency', () => {
  it('attaches a key to mutations but not to reads', async () => {
    const { client, calls } = clientThatCaptures({ sessions: [], has_more: false })
    await client.sessions.list()
    expect(calls[0]!.headers['Idempotency-Key']).toBeUndefined()

    const mutating = clientThatCaptures()
    await mutating.client.sessions.answer('sess-1')
    expect(mutating.calls[0]!.headers['Idempotency-Key']).toBeTruthy()
  })

  it('reuses byte-identical content across retries of one request', async () => {
    const seen: string[] = []
    let attempts = 0

    const fakeFetch: typeof fetch = async (_input, init) => {
      seen.push(init?.body as string)
      attempts += 1
      // Fail once with a retryable status, then succeed.
      if (attempts === 1) {
        return new Response(JSON.stringify({ code: 'rate_limited', retry_after: 0 }), { status: 429 })
      }
      return new Response(JSON.stringify({ operation_uuid: 'op', status: 'in_progress' }), { status: 200 })
    }

    const client = new VoiceClient({
      appUuid: 'app_test',
      apiKey: 'sk_test',
      baseUrl: 'https://gateway.test',
      fetch: fakeFetch,
    })
    await client.dtmf.collect('sess-1', { maxDigits: 4, minDigits: 1 })

    expect(seen).toHaveLength(2)
    // The platform binds the idempotency key to the exact bytes; a retry that
    // re-serialises could reorder keys and be rejected with 422.
    expect(seen[0]).toBe(seen[1])
  })
})

describe('auth header', () => {
  it('uses the documented Bearer <app_uuid>:<api_key> form', async () => {
    const { client, calls } = clientThatCaptures({ sessions: [], has_more: false })
    await client.sessions.list()

    expect(calls[0]!.headers['Authorization']).toBe('Bearer app_test:sk_test')
  })
})

describe('local guards', () => {
  it('rejects a zero seek, which the platform turns into a one-second jump', async () => {
    const { client } = clientThatCaptures()
    await expect(client.playback.seekForward('sess-1', 0)).rejects.toThrow(/non-zero/)
  })

  it('sends seek as a relative offset, negative when rewinding', async () => {
    const { client, calls } = clientThatCaptures()
    await client.playback.seekBack('sess-1', 10_000)
    expect(calls[0]!.body).toEqual({ seek_ms: -10_000 })
  })

  it('rejects a relay URL that is not in canonical form', async () => {
    const { client } = clientThatCaptures()
    const mediaFormat = {
      fromSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
      toSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
    } as const

    await expect(client.relay.create('sess-1', { url: 'wss://host/path', mediaFormat })).rejects.toThrow(
      /port explicitly/,
    )

    await expect(
      client.relay.create('sess-1', { url: 'wss://host:443/path?a=b', mediaFormat }),
    ).rejects.toThrow(/query string/)

    // The canonical form must be accepted. URL normalisation strips the default
    // port, so a naive parsed-port check would reject this and break everything.
    await expect(
      client.relay.create('sess-1', { url: 'wss://host:443/ws/bot', mediaFormat }),
    ).resolves.toBeDefined()
  })

  it('accepts plaintext ws:// on its own default port', async () => {
    const { client } = clientThatCaptures()
    const mediaFormat = {
      fromSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
      toSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
    } as const

    // Added 2026-08-21. The default port that must be stated explicitly is 80
    // here, not 443, so the check cannot be hard-coded to one scheme.
    await expect(
      client.relay.create('sess-1', { url: 'ws://host:80/ws/bot', mediaFormat }),
    ).resolves.toBeDefined()

    await expect(client.relay.create('sess-1', { url: 'ws://host:443/ws/bot', mediaFormat })).rejects.toThrow(
      /ws:\/\/host:80/,
    )

    await expect(client.relay.create('sess-1', { url: 'http://host:80/ws', mediaFormat })).rejects.toThrow(
      /wss:\/\/ or ws:\/\//,
    )
  })

  it('requires a path, which the platform documents as non-empty', async () => {
    const { client } = clientThatCaptures()
    const mediaFormat = {
      fromSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
      toSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
    } as const

    await expect(client.relay.create('sess-1', { url: 'wss://host:443', mediaFormat })).rejects.toThrow(
      /must include a path/,
    )
    await expect(client.relay.create('sess-1', { url: 'wss://host:443/', mediaFormat })).rejects.toThrow(
      /must include a path/,
    )
  })

  it('rejects an offset combined with a playlist', async () => {
    const { client } = clientThatCaptures()
    await expect(
      client.playback.play('sess-1', { type: 'files', urls: ['a.wav', 'b.wav'], offsetMs: 500 }),
    ).rejects.toThrow(/exactly one file/)
  })
})

describe('rate limiting', () => {
  it('waits for the platform-supplied retry_after and then succeeds', async () => {
    let attempts = 0
    const fakeFetch: typeof fetch = async () => {
      attempts += 1
      if (attempts < 3) {
        return new Response(JSON.stringify({ code: 'rate_limited', error: 'slow down', retry_after: 0 }), {
          status: 429,
        })
      }
      return new Response(JSON.stringify({ operation_uuid: 'op', status: 'in_progress' }), { status: 200 })
    }

    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gateway.test',
      fetch: fakeFetch,
    })
    const ack = await client.playback.stop('sess-1')

    expect(attempts).toBe(3)
    expect(ack.operationUuid).toBe('op')
  })

  it('surfaces a typed error once retries are exhausted', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ code: 'rate_limited', retry_after: 0 }), { status: 429 })

    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gateway.test',
      fetch: fakeFetch,
      maxRetries: 1,
    })

    await expect(client.playback.stop('sess-1')).rejects.toMatchObject({
      name: 'VoiceRateLimitError',
      code: 'rate_limited',
    })
  })
})

describe('error mapping', () => {
  it('maps room_full to its own class, since waiting will not help', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ code: 'room_full', error: 'Room is full' }), { status: 409 })

    const client = new VoiceClient({ appUuid: 'a', apiKey: 'b', baseUrl: 'https://x', fetch: fakeFetch })
    await expect(client.rooms.addMember('room-1', 'sess-1')).rejects.toMatchObject({
      name: 'VoiceRoomFullError',
    })
  })

  it('replaces an HTML error page with a readable message', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response('<html><body><h1>503 Service Unavailable</h1></body></html>', { status: 503 })

    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://x',
      fetch: fakeFetch,
      maxRetries: 0,
    })

    await expect(client.sessions.list()).rejects.toThrow(/Platform unavailable \(HTTP 503\)/)
  })
})
