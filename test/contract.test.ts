import { describe, expect, it } from 'vitest'
import {
  AppResource,
  DEPRECATED_EVENT_ALIASES,
  KNOWN_EVENT_NAMES,
  MessagesResource,
  PaymentsResource,
  PLATFORM_EVENT_NAMES,
  PUSH_SAMPLE_RATES,
  RECORDING_DEFAULTS,
  RELAY_SAMPLE_RATES,
  VoiceClient,
  VoiceConflictError,
  VoiceNotFoundError,
  VoiceRequestInProgressError,
  VoiceRouteNotFoundError,
  VoiceValidationError,
} from '../src/index.js'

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
  it('sends the correlation id as the Operation-UUID header', async () => {
    const { client, calls } = clientThatCaptures()
    await client.sessions.answer('sess-1', { operationId: 'op-abc' })

    expect(calls[0]!.headers['Operation-UUID']).toBe('op-abc')
    // The gateway ignores the pre-2026-11-02 name without an error.
    expect(calls[0]!.headers['Operation-Id']).toBeUndefined()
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

describe('auth header and path style', () => {
  it('sends the key alone under /v1/apps/{app_uuid}, the 2026-12-05 scheme', async () => {
    const { client, calls } = clientThatCaptures({ sessions: [], has_more: false })
    await client.sessions.list()

    expect(new URL(calls[0]!.url).pathname).toBe('/v1/apps/app_test/sessions')
    // The pair is refused under the new paths with 400 invalid_authorization_header.
    expect(calls[0]!.headers['Authorization']).toBe('Bearer sk_test')
  })

  it('keeps the deprecated layout and the pair under pathStyle legacy', async () => {
    const calls: Array<{ method: string; path: string; auth: string }> = []
    const fakeFetch: typeof fetch = async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      calls.push({
        method: init?.method ?? 'GET',
        path: new URL(String(input)).pathname,
        auth: headers['Authorization']!,
      })
      return new Response(JSON.stringify({ sessions: [], rooms: [], has_more: false }), { status: 200 })
    }
    const client = new VoiceClient({
      appUuid: 'app_test',
      apiKey: 'sk_test',
      baseUrl: 'https://gateway.test',
      pathStyle: 'legacy',
      fetch: fakeFetch,
    })
    await client.sessions.list()
    await client.rooms.list()
    await client.app.get()

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/sessions',
      'GET /api/v1/rooms',
      'GET /api/v1/app',
    ])
    expect(calls.every((c) => c.auth === 'Bearer app_test:sk_test')).toBe(true)
  })

  it('defaults to the vorbal.io host the platform moved to on 2026-11-30', () => {
    const client = new VoiceClient({ appUuid: 'a', apiKey: 'b' })
    expect(client.transport.baseUrl).toBe('https://api.vorbal.io')
  })

  it('refuses an unknown path style instead of guessing', () => {
    expect(() => new VoiceClient({ appUuid: 'a', apiKey: 'b', pathStyle: 'v2' as never })).toThrow(
      /pathStyle/,
    )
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

  it('rejects a relay URL the gateway would refuse', async () => {
    const { client } = clientThatCaptures()
    const mediaFormat = {
      fromSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
      toSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
    } as const

    await expect(
      client.relay.create('sess-1', { url: 'wss://host:443/path?a=b', mediaFormat }),
    ).rejects.toThrow(/query string/)

    await expect(client.relay.create('sess-1', { url: 'http://host/ws', mediaFormat })).rejects.toThrow(
      /wss:\/\/ or ws:\/\//,
    )

    // The platform documents a non-empty path, and every example carries one.
    await expect(client.relay.create('sess-1', { url: 'wss://host:443', mediaFormat })).rejects.toThrow(
      /must include a path/,
    )
    await expect(client.relay.create('sess-1', { url: 'wss://host:443/', mediaFormat })).rejects.toThrow(
      /must include a path/,
    )
  })

  it('accepts any port and either scheme, because the platform now does', async () => {
    const { client } = clientThatCaptures()
    const mediaFormat = {
      fromSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
      toSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
    } as const

    /*
     * Until 2026-08-23 only the scheme's default port was allowed and it had to
     * be written out explicitly. Ports 1 to 65535 are accepted now, and
     * plaintext ws:// arrived on 2026-08-21. A validator still enforcing the old
     * rule would reject working URLs, which is worse than not checking at all.
     */
    for (const url of [
      'wss://host:443/ws/bot',
      'ws://host:80/ws/bot',
      'wss://host:8443/ws/bot',
      'ws://host:3000/ws/bot',
      'wss://host/ws/bot',
    ]) {
      await expect(client.relay.create('sess-1', { url, mediaFormat })).resolves.toBeDefined()
    }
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
    await expect(client.rooms.addParticipant('room-1', 'sess-1')).rejects.toMatchObject({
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

describe('explicit request fields', () => {
  /*
   * The platform announced on 2026-08-23 that it will stop supplying defaults
   * for non-boolean request fields, and that an omitted one becomes a 400. It
   * is not enforced yet, verified against the live API the same day. Sending
   * the values it currently applies changes nothing today and means nothing
   * breaks the day it lands.
   */

  it('sends every collection parameter, even when the caller omitted it', async () => {
    const { client, calls } = clientThatCaptures()
    await client.dtmf.collect('sess-1')

    expect(calls[0]!.body).toMatchObject({
      min_digits: 1,
      max_digits: 10,
      first_digit_timeout_ms: 5000,
      between_digits_timeout_ms: 2000,
      terminators: ['#'],
    })
  })

  it('never overwrites a value the caller chose', async () => {
    const { client, calls } = clientThatCaptures()
    await client.dtmf.collect('sess-1', {
      minDigits: 4,
      maxDigits: 4,
      firstDigitTimeoutMs: 8000,
      betweenDigitsTimeoutMs: 1000,
      terminators: ['*'],
    })

    expect(calls[0]!.body).toMatchObject({
      min_digits: 4,
      max_digits: 4,
      first_digit_timeout_ms: 8000,
      between_digits_timeout_ms: 1000,
      terminators: ['*'],
    })
  })

  it('keeps an explicit empty terminator list, which disables terminators', async () => {
    const { client, calls } = clientThatCaptures()
    await client.dtmf.collect('sess-1', { terminators: [] })

    // `?? ['#']` would silently re-enable `#` here, turning a deliberate choice
    // into its opposite. Only an absent value may be filled in.
    expect(calls[0]!.body).toMatchObject({ terminators: [] })
  })

  it('sends a press duration for every key', async () => {
    const { client, calls } = clientThatCaptures()
    await client.dtmf.send('sess-1', [
      { type: 'key', digit: '1' },
      { type: 'key', digit: '2', durationMs: 400 },
      { type: 'wait', durationMs: 100 },
    ])

    expect(calls[0]!.body).toMatchObject({
      sequence: [
        { type: 'key', digit: '1', duration_ms: 250 },
        { type: 'key', digit: '2', duration_ms: 400 },
        { type: 'wait', duration_ms: 100 },
      ],
    })
  })

  it('always names the playback type for a room', async () => {
    const { client, calls } = clientThatCaptures()
    await client.rooms.playbackPlay('room-1', { type: 'files', urls: ['https://x/a.wav'] })

    // Omitting `type` becomes a 400 once the change lands.
    expect(calls[0]!.body).toMatchObject({ type: 'files', urls: ['https://x/a.wav'] })
  })
})

describe('relay media format', () => {
  it('sends mulaw with an integer sample rate, not the string the spec declares', async () => {
    const { client, calls } = clientThatCaptures()
    await client.sessions.connectWebsocket({
      url: 'wss://relay.test/ws/bot',
      mediaFormat: {
        fromSession: { encoding: 'mulaw', sampleRate: 8000 },
        toSession: { encoding: 'mulaw', sampleRate: 8000 },
      },
    })

    // The published OpenAPI types this as the string "8000". The gateway
    // rejects the string with 400 and accepts the integer, verified 2026-08-25.
    const body = calls[0]!.body as { websocket: { media_format: Record<string, { sample_rate: unknown }> } }
    expect(body.websocket.media_format.from_session!.sample_rate).toBe(8000)
    expect(body.websocket.media_format.to_session!.sample_rate).toBe(8000)
    expect(calls[0]!.rawBody).toContain('"sample_rate":8000')
    expect(calls[0]!.rawBody).not.toContain('"sample_rate":"8000"')
  })

  it('carries a high pcm_s16le rate through untouched', async () => {
    const { client, calls } = clientThatCaptures()
    await client.sessions.connectWebsocket({
      url: 'wss://relay.test/ws/bot',
      mediaFormat: {
        fromSession: { encoding: 'pcm_s16le', sampleRate: 48000 },
        toSession: { encoding: 'pcm_s16le', sampleRate: 192000 },
      },
    })

    // The accepted range narrowed to 8000/16000/24000 for a few days and then
    // widened again. Both ends verified against the live API on 2026-08-25.
    const body = calls[0]!.body as { websocket: { media_format: Record<string, { sample_rate: unknown }> } }
    expect(body.websocket.media_format.from_session!.sample_rate).toBe(48000)
    expect(body.websocket.media_format.to_session!.sample_rate).toBe(192000)
  })

  it('offers every sample rate the gateway accepts and nothing else', () => {
    expect(RELAY_SAMPLE_RATES[0]).toBe(8000)
    expect(RELAY_SAMPLE_RATES.at(-1)).toBe(192000)
    expect(RELAY_SAMPLE_RATES).toHaveLength(24)
    expect(RELAY_SAMPLE_RATES.every((rate) => rate % 8000 === 0)).toBe(true)
  })
})

describe('push playback', () => {
  /*
   * `stream` was split into `push` and `stream` on 2026-08-30. Everything in
   * here was verified against the live API on 2026-08-31, and two of the
   * assertions contradict the published OpenAPI outright.
   */
  const pushResponse = {
    operation_uuid: 'op-1',
    status: 'in_progress',
    ingest: {
      url: 'https://gateway.test/v1/media-streams/op-1/source',
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      expires_at: '2026-08-31T12:00:00.000Z',
    },
  }

  it('names the source push, not stream carrying a media format', async () => {
    const { client, calls } = clientThatCaptures(pushResponse)
    await client.playback.push('sess-1', { encoding: 'pcm_s16le', sampleRate: 16000 })

    // The platform's own playback page still documents the superseded shape,
    // `{type: 'stream', media_format: {...}}`, which is now a 400.
    expect(calls[0]!.body).toEqual({
      type: 'push',
      media_format: { encoding: 'pcm_s16le', sample_rate: 16000 },
    })
  })

  it('sends the sample rate as an integer, not the string the spec declares', async () => {
    const { client, calls } = clientThatCaptures(pushResponse)
    await client.playback.push('sess-1', { encoding: 'mulaw', sampleRate: 8000 })

    // The spec types this as the string enum "8000"|"16000"|"24000"|"48000".
    // The live gateway answers 400 The request body is invalid to the string.
    expect(calls[0]!.rawBody).toContain('"sample_rate":8000')
    expect(calls[0]!.rawBody).not.toContain('"sample_rate":"8000"')
  })

  it('offers only the four rates push accepts, which are not the relay rates', () => {
    // 96000 is a perfectly good relay rate and is rejected by push.
    expect([...PUSH_SAMPLE_RATES]).toEqual([8000, 16000, 24000, 48000])
    expect(RELAY_SAMPLE_RATES).toContain(96000)
    expect(PUSH_SAMPLE_RATES as readonly number[]).not.toContain(96000)
  })

  it('hands back the ingest target rather than swallowing it', async () => {
    const { client } = clientThatCaptures(pushResponse)
    const ack = await client.playback.push('sess-1', { encoding: 'pcm_s16le', sampleRate: 8000 })

    expect(ack.ingest).toEqual({
      url: 'https://gateway.test/v1/media-streams/op-1/source',
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      expiresAt: '2026-08-31T12:00:00.000Z',
    })
  })

  it('fails loudly if a push is admitted with nowhere to send the audio', async () => {
    const { client } = clientThatCaptures({ operation_uuid: 'op-1', status: 'in_progress' })

    // Silently resolving would leave a playback running that can never receive
    // a byte, and the only symptom would be a caller hearing nothing.
    await expect(client.playback.push('sess-1', { encoding: 'pcm_s16le', sampleRate: 8000 })).rejects.toThrow(
      /without an ingest target/,
    )
  })

  it('uploads raw bytes to the ingest target with the app credentials', async () => {
    const uploads: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = []
    const uploadFetch: typeof fetch = async (input, init) => {
      uploads.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: { ...((init?.headers ?? {}) as Record<string, string>) },
        body: init?.body,
      })
      return new Response(null, { status: 204 })
    }

    const { client } = clientThatCaptures(pushResponse)
    await client.playback.pushAudio('sess-1', new Uint8Array([1, 2, 3]), {
      mediaFormat: { encoding: 'pcm_s16le', sampleRate: 16000 },
      credentials: { appUuid: 'app_test', apiKey: 'sk_test' },
      fetch: uploadFetch,
    })

    // The ingest target is scoped to the operation, not signed in place of the
    // credentials, so the ordinary auth header goes on it as well.
    expect(uploads).toHaveLength(1)
    expect(uploads[0]!.url).toBe('https://gateway.test/v1/media-streams/op-1/source')
    expect(uploads[0]!.method).toBe('POST')
    expect(uploads[0]!.headers['Content-Type']).toBe('application/octet-stream')
    // A legacy target, so the legacy credential: the pair.
    expect(uploads[0]!.headers['Authorization']).toBe('Bearer app_test:sk_test')
    expect(uploads[0]!.body).toBeInstanceOf(Uint8Array)
  })

  it('sends the key alone to a target under /v1/apps/{app_uuid}', async () => {
    const auth: string[] = []
    const uploadFetch: typeof fetch = async (_input, init) => {
      auth.push(((init?.headers ?? {}) as Record<string, string>)['Authorization']!)
      return new Response(null, { status: 204 })
    }
    const { client } = clientThatCaptures({
      ...pushResponse,
      ingest: {
        ...pushResponse.ingest,
        url: 'https://gateway.test/v1/apps/app_test/media-streams/op-1/source',
      },
    })
    await client.playback.pushAudio('sess-1', new Uint8Array([1]), {
      mediaFormat: { encoding: 'pcm_s16le', sampleRate: 16000 },
      credentials: { appUuid: 'app_test', apiKey: 'sk_test' },
      fetch: uploadFetch,
    })

    // Since 2026-12-05 a push started under the new path returns a target under
    // it too, and the pair is refused there.
    expect(auth).toEqual(['Bearer sk_test'])
  })

  it('streams chunks without buffering them into one body', async () => {
    let body: unknown
    const uploadFetch: typeof fetch = async (_input, init) => {
      body = init?.body
      return new Response(null, { status: 204 })
    }

    async function* chunks() {
      yield new Uint8Array([1])
      yield new Uint8Array([2])
    }

    const { client } = clientThatCaptures(pushResponse)
    await client.playback.pushAudio('sess-1', chunks(), {
      mediaFormat: { encoding: 'pcm_s16le', sampleRate: 16000 },
      credentials: { appUuid: 'app_test', apiKey: 'sk_test' },
      fetch: uploadFetch,
    })

    // A generator that produces audio as it goes must not be collected first:
    // that would delay the first byte until the last one exists.
    expect(body).toBeInstanceOf(ReadableStream)
  })
})

describe('silence takes no arguments', () => {
  it('sends a bare silence source', async () => {
    const { client, calls } = clientThatCaptures()
    await client.playback.play('sess-1', { type: 'silence' })

    // Adding `duration_ms` is a 400: silence runs until something replaces it.
    expect(calls[0]!.body).toEqual({ type: 'silence' })
  })
})

describe('standalone websocket body shape', () => {
  it('nests a media format per direction, which the flat form no longer is', async () => {
    const { client, calls } = clientThatCaptures()
    await client.sessions.connectWebsocket({
      url: 'wss://relay.test/ws/bot',
      mediaFormat: {
        fromSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
        toSession: { encoding: 'mulaw', sampleRate: 8000 },
      },
    })

    /*
     * The old flat `websocket.media_format: {encoding, sample_rate}` is
     * rejected with `400 The "websocket.media_format.encoding" field is not
     * allowed`. That change never reached the changelog and was found by
     * probing on 2026-08-31. A mixed pair like this one is accepted: 201.
     */
    expect(calls[0]!.body).toMatchObject({
      type: 'websocket',
      websocket: {
        url: 'wss://relay.test/ws/bot',
        media_format: {
          from_session: { encoding: 'pcm_s16le', sample_rate: 16000 },
          to_session: { encoding: 'mulaw', sample_rate: 8000 },
        },
      },
    })
    expect(calls[0]!.rawBody).not.toContain('"sample_rate":"8000"')
  })

  it('passes connection headers through for authenticating to your own server', async () => {
    const { client, calls } = clientThatCaptures()
    await client.sessions.connectWebsocket({
      url: 'wss://relay.test/ws/bot',
      mediaFormat: {
        fromSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
        toSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
      },
      connectionHeaders: { Authorization: 'Bearer mine' },
      startMuted: true,
    })

    expect(calls[0]!.body).toMatchObject({
      websocket: { connection_headers: { Authorization: 'Bearer mine' }, start_muted: true },
    })
  })
})

describe('session listing hides the ids that do not work', () => {
  it('collapses the duplicate row the platform emits for websocket sessions', async () => {
    const bare = '0d6100a7-7c7e-4a4a-8a38-e488f1f723af'
    const { client } = clientThatCaptures({
      sessions: [
        { session_uuid: bare, state: 'connecting', type: 'websocket', created_at: 't' },
        { session_uuid: `U87oB-${bare}`, state: 'answered', type: 'websocket', created_at: 't' },
        { session_uuid: 'lonely-uuid-with-no-pair', state: 'answered', type: 'phone_in', created_at: 't' },
      ],
      has_more: false,
    })
    const { sessions, unaddressable } = await client.sessions.list()

    /*
     * Observed 2026-08-31: five standalone sessions came back as ten rows.
     * Only the prefixed id is addressable - the bare one 404s on GET and on
     * DELETE - so leaving both in would make "list then act on each" fail on
     * every second entry and would double any count of live calls.
     */
    expect(sessions.map((s) => s.sessionUuid)).toEqual([`U87oB-${bare}`, 'lonely-uuid-with-no-pair'])
    expect(sessions[0]!.state).toBe('answered')
    expect(unaddressable.map((s) => s.sessionUuid)).toEqual([bare])
  })

  it('keeps a bare id that has no prefixed partner', async () => {
    const { client } = clientThatCaptures({
      sessions: [
        { session_uuid: '11111111-2222-4333-8444-555555555555', state: 'answered', created_at: 't' },
      ],
      has_more: false,
    })
    const { sessions, unaddressable } = await client.sessions.list()

    // Dropping it would erase the only record of that session there is.
    expect(sessions).toHaveLength(1)
    expect(unaddressable).toEqual([])
  })
})

describe('recordings are addressable resources', () => {
  it('creates one at the collection path and returns its id', async () => {
    const { client, calls } = clientThatCaptures({
      operation_uuid: 'op-1',
      recording_uuid: 'rec_1',
      status: 'in_progress',
    })
    const ack = await client.recording.start('sess-1')

    expect(calls[0]!.method).toBe('POST')
    expect(calls[0]!.url).toBe('https://gateway.test/v1/apps/app_test/sessions/sess-1/recordings')
    expect(ack.recordingUuid).toBe('rec_1')
  })

  it('always sends channels and direction, which became required', async () => {
    const { client, calls } = clientThatCaptures()
    await client.recording.start('sess-1')

    // Omitting `channels` answers `400 The "channels" field is required`. The
    // values sent are what the endpoint produced before the fields existed.
    expect(calls[0]!.body).toMatchObject({ channels: 'mono', direction: 'both' })
    expect(RECORDING_DEFAULTS).toEqual({ channels: 'mono', direction: 'both' })
  })

  it('passes the remaining recording options through', async () => {
    // `stereo`, `session_in` and `session_out` used to be exercised here. They
    // never worked and the types no longer admit them, verified 2026-10-26.
    const { client, calls } = clientThatCaptures()
    await client.recording.start('sess-1', {
      channels: 'mono',
      direction: 'both',
      includeGaps: true,
      startOnlyAfterAnswer: true,
    })

    expect(calls[0]!.body).toMatchObject({
      channels: 'mono',
      direction: 'both',
      include_gaps: true,
      start_only_after_answer: true,
    })
  })

  it('addresses stop, mask and unmask to the recording, not the session', async () => {
    const { client, calls } = clientThatCaptures()
    await client.recording.stop('sess-1', 'rec_1')
    await client.recording.mask('sess-1', 'rec_1')
    await client.recording.unmask('sess-1', 'rec_1')

    // The session-scoped paths were removed on 2026-08-30 and answer 404.
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/v1/apps/app_test/sessions/sess-1/recordings/rec_1/stop',
      '/v1/apps/app_test/sessions/sess-1/recordings/rec_1/mask',
      '/v1/apps/app_test/sessions/sess-1/recordings/rec_1/unmask',
    ])
    expect(calls.every((c) => !c.url.includes('/recording/'))).toBe(true)
  })

  it('unwraps a single recording however the gateway wraps it', async () => {
    const one = {
      recording_uuid: 'rec_1',
      status: 'completed',
      channels: 'mono',
      direction: 'both',
      include_gaps: false,
      created_at: 't',
    }
    // The published schema for the item route is the list envelope, which is a
    // copy-paste rather than a description of the response.
    const wrapped = clientThatCaptures({ recordings: [one] })
    await expect(wrapped.client.recording.get('sess-1', 'rec_1')).resolves.toMatchObject({
      recordingUuid: 'rec_1',
    })

    const bare = clientThatCaptures(one)
    await expect(bare.client.recording.get('sess-1', 'rec_1')).resolves.toMatchObject({
      recordingUuid: 'rec_1',
    })
  })
})

describe('refusing a call before it is answered', () => {
  it('sends the reason, which becomes what the caller hears', async () => {
    const { client, calls } = clientThatCaptures()
    await client.sessions.reject('sess-1', 'busy')

    expect(new URL(calls[0]!.url).pathname).toBe('/v1/apps/app_test/sessions/sess-1/reject')
    expect(calls[0]!.body).toEqual({ reason: 'busy' })
  })

  it('cancels an outbound dial with no body at all', async () => {
    const { client, calls } = clientThatCaptures()
    await client.sessions.cancel('sess-1')

    expect(new URL(calls[0]!.url).pathname).toBe('/v1/apps/app_test/sessions/sess-1/cancel')
    expect(calls[0]!.rawBody).toBeUndefined()
  })
})

describe('the member to participant rename', () => {
  it('addresses rooms through the participants routes', async () => {
    const { client, calls } = clientThatCaptures({
      room_id: 'room-1',
      status: 'ok',
      participants: [],
      has_more: false,
    })

    await client.rooms.listParticipants('room-1')
    await client.rooms.getParticipant('room-1', 'sess-1')
    await client.rooms.addParticipant('room-1', 'sess-1')
    await client.rooms.removeParticipant('room-1', 'sess-1')

    /*
     * The whole /members family was replaced by /participants on 2026-09-07 and
     * the old paths answer "No route matches this path". The spec no longer
     * contains the word member at all, event names included; there was no
     * changelog entry.
     */
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'GET /v1/apps/app_test/rooms/room-1/participants',
      'GET /v1/apps/app_test/rooms/room-1/participants/sess-1',
      'POST /v1/apps/app_test/rooms/room-1/participants',
      'DELETE /v1/apps/app_test/rooms/room-1/participants/sess-1',
    ])
  })

  it('keeps the retired method names working, pointed at the new routes', async () => {
    const { client, calls } = clientThatCaptures({
      room_id: 'room-1',
      status: 'ok',
      participants: [],
      has_more: false,
    })

    // A caller pinned to an earlier version should not have to rename on the
    // same day the platform did.
    await client.rooms.listMembers('room-1')
    await client.rooms.addMember('room-1', 'sess-1')
    await client.rooms.removeMember('room-1', 'sess-1')

    expect(calls.every((c) => new URL(c.url).pathname.includes('/participants'))).toBe(true)
    expect(calls.some((c) => new URL(c.url).pathname.includes('/members'))).toBe(false)
  })

  it('reads the renamed count fields', async () => {
    const { client } = clientThatCaptures({
      room_id: 'room-1',
      participant_count: 3,
      created_at: 'now',
      playback_status: 'stopped',
      playback_urls: [],
      playback_operation_uuid: '',
      playback_volume: 0,
      voice_activity_events: false,
    })

    await expect(client.rooms.get('room-1')).resolves.toMatchObject({ participantCount: 3 })
  })
})

describe('room participant volume', () => {
  it('refuses a volume above 9, whatever the published spec says', async () => {
    const { client } = clientThatCaptures()

    // The OpenAPI advertises 0 to 200 on this route. The gateway answers
    // `400 The "volume" field must be at most 9`, verified 2026-08-31.
    expect(() => client.rooms.setParticipantVolume('sess-1', 150 as never)).toThrow(/between 1 and 9/)
    expect(() => client.rooms.setParticipantVolume('sess-1', 0 as never)).toThrow(/between 1 and 9/)
  })

  it('names the rename when an untyped caller passes the old direction', async () => {
    const { client } = clientThatCaptures()

    // A plain 400 here would not mention that `out` used to be correct.
    expect(() => client.rooms.setParticipantVolume('sess-1', 5, 'out' as never)).toThrow(/from_participant/)
    expect(() => client.rooms.setParticipantVolume('sess-1', 5, 'in' as never)).toThrow(/renamed/)
  })

  it('sends the member-relative direction names', async () => {
    const { client, calls } = clientThatCaptures()
    await client.rooms.setParticipantVolume('sess-1', 9, 'to_participant')

    expect(calls[0]!.body).toEqual({ volume: 9, direction: 'to_participant' })
  })

  it('leaves room playback volume on its own 0-to-200 scale', async () => {
    const { client, calls } = clientThatCaptures()
    await client.rooms.setPlaybackVolume('room-1', 150)

    // A different route, and this one really does take 150.
    expect(calls[0]!.body).toEqual({ volume: 150 })
  })
})

describe('app configuration', () => {
  it('reads the whole document from the route that replaced the webhook one', async () => {
    const { client, calls } = clientThatCaptures({
      app_uuid: 'app_1',
      webhook_url: 'https://x/hook',
      blocked_webhook_events: ['playback.failed'],
      inbound_phone_numbers: ['+972500000000'],
      outbound_caller_ids: ['+972500000001'],
      sms_identities: [],
      limits: { max_rooms: 10, max_participants_per_room: null },
    })
    const app = new AppResource(client.transport)
    const config = await app.get()

    expect(new URL(calls[0]!.url).pathname).toBe('/v1/apps/app_test')
    expect(config).toEqual({
      appUuid: 'app_1',
      webhookUrl: 'https://x/hook',
      blockedWebhookEvents: ['playback.failed'],
      inboundPhoneNumbers: ['+972500000000'],
      outboundCallerIds: ['+972500000001'],
      smsIdentities: [],
      faxNumbers: [],
      inboundFaxNumbers: [],
      limits: {
        maxRooms: 10,
        maxParticipantsPerRoom: null,
        // Absent from this fixture, and so absent from the result, apart from
        // the one limit the library reports as null when it is missing.
        maxConcurrentDialSetups: null,
      },
    })
  })

  it('patches rather than replaces, since the field is no longer required', async () => {
    const { client, calls } = clientThatCaptures({})
    const app = new AppResource(client.transport)
    await app.setWebhookUrl(null)

    // `PUT /api/v1/app/webhook` is gone; this route is a PATCH and an omitted
    // field is left alone, so clearing has to be an explicit null.
    expect(calls[0]!.method).toBe('PATCH')
    expect(new URL(calls[0]!.url).pathname).toBe('/v1/apps/app_test')
    expect(calls[0]!.body).toEqual({ webhook_url: null })
  })
})

describe('SMS', () => {
  it('wraps the text in the content envelope the endpoint expects', async () => {
    const { client, calls } = clientThatCaptures({
      message_uuid: 'msg_1',
      channel: 'sms',
      direction: 'outbound',
      sending_status: 'queued',
      delivery_status: 'pending',
      created_at: 't',
    })
    const messages = new MessagesResource(client.transport)
    const sent = await messages.send({ from: 'Example', to: '+972500000000', text: 'hi' })

    expect(calls[0]!.body).toEqual({
      channel: 'sms',
      from: 'Example',
      to: '+972500000000',
      content: { type: 'text', text: 'hi' },
    })
    expect(sent.messageUuid).toBe('msg_1')
  })

  it('always carries an idempotency key, which this endpoint requires', async () => {
    const { client, calls } = clientThatCaptures({ message_uuid: 'msg_1' })
    const messages = new MessagesResource(client.transport)
    await messages.send({ from: 'Example', to: '+972500000000', text: 'hi' })

    // Omitting it answers `400 Idempotency-Key contains invalid characters or
    // exceeds maximum length`, which describes a header that was never sent.
    expect(calls[0]!.headers['Idempotency-Key']).toBeTruthy()
  })
})

describe('card payments', () => {
  it('never retries a charge, because the first attempt may already have taken the money', async () => {
    let attempts = 0
    const fakeFetch: typeof fetch = async () => {
      attempts += 1
      return new Response(JSON.stringify({ code: 'rate_limited', retry_after: 0 }), { status: 429 })
    }
    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gateway.test',
      fetch: fakeFetch,
      maxRetries: 5,
    })
    const payments = new PaymentsResource(client.transport)

    await expect(
      payments.charge('sess-1', {
        cardUuid: 'card_1',
        cvvUuid: 'cvv_1',
        expMonth: 1,
        expYear: 2030,
        amount: 100,
        currency: 'ils',
        provider: 'nedarim',
        terminalNumber: '1234567',
        category: 'donation',
        customerName: 'A Payer',
        customerAddress: '1 Example Street',
      }),
    ).rejects.toMatchObject({ name: 'VoiceRateLimitError' })

    /*
     * A charge's first provider attempt atomically consumes the card and cvv
     * references, and a timeout is reported as `indeterminate` with
     * `retryable: false` precisely because the platform cannot tell whether the
     * money moved. Replaying it transparently is the one retry in this library
     * that can charge somebody twice, so the client-wide maxRetries of 5 is
     * deliberately overridden to a single attempt.
     */
    expect(attempts).toBe(1)
  })

  it('sends only opaque references, never card data', async () => {
    const { client, calls } = clientThatCaptures()
    const payments = new PaymentsResource(client.transport)
    await payments.charge('sess-1', {
      cardUuid: 'card_1',
      cvvUuid: 'cvv_1',
      expMonth: 12,
      expYear: 2030,
      amount: 15_000,
      currency: 'ils',
      provider: 'nedarim',
      terminalNumber: '1234567',
      category: 'donation',
      customerName: 'A Payer',
      customerAddress: '1 Example Street',
    })

    expect(calls[0]!.body).toEqual({
      card_uuid: 'card_1',
      cvv_uuid: 'cvv_1',
      exp_month: 12,
      exp_year: 2030,
      amount: 15_000,
      currency: 'ils',
      provider: 'nedarim',
      terminal_number: '1234567',
      // Required for nedarim since 2026-09-07.
      category: 'donation',
      customer_name: 'A Payer',
      customer_address: '1 Example Street',
    })
    // The optional metadata is omitted entirely rather than sent as null.
    expect(calls[0]!.body).not.toHaveProperty('customer_email')
    expect(calls[0]!.body).not.toHaveProperty('customer_phone')
    expect(calls[0]!.body).not.toHaveProperty('note')
    // Nothing that could be a PAN or a CVV ever reaches a URL.
    expect(calls[0]!.url).not.toContain('card')
  })

  it('cancels a running collection without an idempotency key', async () => {
    const { client, calls } = clientThatCaptures()
    const payments = new PaymentsResource(client.transport)

    await payments.cancelCardCollection('sess-1')
    await payments.cancelCvvCollection('sess-1')

    // Added 2026-09-07 and absent from the changelog. An active collection holds
    // the session's media controls, so being able to abandon one matters.
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'DELETE /v1/apps/app_test/sessions/sess-1/payment/card/collect',
      'DELETE /v1/apps/app_test/sessions/sess-1/payment/cvv/collect',
    ])
    // The platform offers no Idempotency-Key on this route.
    expect(calls[0]!.headers['Idempotency-Key']).toBeUndefined()
  })

  it('refuses more prompt files than a payment collection accepts', async () => {
    const { client, calls } = clientThatCaptures()
    const payments = new PaymentsResource(client.transport)
    const collect = (count: number) =>
      payments.collectCard('sess-1', {
        firstDigitTimeoutMs: 30_000,
        betweenDigitsTimeoutMs: 5000,
        terminators: ['#'],
        promptFiles: Array.from({ length: count }, (_, i) => `https://cdn.test/p${i}.wav`),
      })

    await expect(collect(4)).resolves.toBeDefined()
    // The cap fell from 128 to 4 on 2026-09-02, and the platform's own answer
    // is a bare "The \"prompt_files\" field is invalid" that never says four.
    await expect(collect(5)).rejects.toThrow(/at most 4 prompt files, got 5/)
    expect(calls).toHaveLength(1)
  })

  it('keeps sending an idempotency key on a charge after the platform stopped requiring one', async () => {
    const { client, calls } = clientThatCaptures()
    const payments = new PaymentsResource(client.transport)
    await payments.charge('sess-1', {
      cardUuid: 'card_1',
      cvvUuid: 'cvv_1',
      expMonth: 12,
      expYear: 2030,
      amount: 100,
      currency: 'ils',
      provider: 'nedarim',
      terminalNumber: '1234567',
      category: 'donation',
      customerName: 'A Payer',
      customerAddress: '1 Example Street',
    })

    // The header stopped being marked required on 2026-09-02. It is what stops
    // a retried network failure from charging somebody twice, so this library
    // did not follow the platform down.
    expect(calls[0]!.headers['Idempotency-Key']).toBeTruthy()
  })

  it('treats the charge amount as major units, not the smallest unit', async () => {
    const { client, calls } = clientThatCaptures()
    const payments = new PaymentsResource(client.transport)
    const charge = (amount: number) =>
      payments.charge('sess-1', {
        cardUuid: 'card_1',
        cvvUuid: 'cvv_1',
        expMonth: 12,
        expYear: 2030,
        amount,
        currency: 'ils',
        provider: 'nedarim',
        terminalNumber: '1234567',
        category: 'donation',
        customerName: 'A Payer',
        customerAddress: '1 Example Street',
      })

    /*
     * The gateway declares `multipleOf: 0.01` and `exclusiveMinimum: 0` on a
     * field it describes as "major currency units". Verified live on
     * 2026-09-07: 18, 18.5, 18.55 and 0.01 are accepted, 18.555 and 0 are not.
     *
     * This library previously documented the field as the currency's smallest
     * unit and demanded a whole number, which told callers to send 1800 for an
     * eighteen shekel charge. Nothing downstream would have caught that: 1800
     * is a perfectly valid amount, so the caller would simply have been charged
     * a hundred times over.
     */
    await expect(charge(18)).resolves.toBeDefined()
    await expect(charge(18.5)).resolves.toBeDefined()
    await expect(charge(18.55)).resolves.toBeDefined()
    await expect(charge(0.01)).resolves.toBeDefined()
    expect(calls.map((c) => (c.body as { amount: number }).amount)).toEqual([18, 18.5, 18.55, 0.01])

    // 18.55 * 100 is 1854.9999999999998, so a naive modulo check rejects it.
    expect((calls[2]!.body as { amount: number }).amount).toBe(18.55)
  })

  it('refuses a charge amount the gateway would reject', async () => {
    const { client, calls } = clientThatCaptures()
    const payments = new PaymentsResource(client.transport)
    const charge = (amount: number) =>
      payments.charge('sess-1', {
        cardUuid: 'card_1',
        cvvUuid: 'cvv_1',
        expMonth: 12,
        expYear: 2030,
        amount,
        currency: 'ils',
        provider: 'nedarim',
        terminalNumber: '1234567',
        category: 'donation',
        customerName: 'A Payer',
        customerAddress: '1 Example Street',
      })

    // Three decimal places, zero and negatives are all refused by the gateway,
    // so they are refused here rather than spent on a round trip.
    await expect(charge(18.555)).rejects.toThrow(/two decimal places/)
    await expect(charge(0)).rejects.toThrow(/two decimal places/)
    await expect(charge(-100)).rejects.toThrow(/two decimal places/)
    await expect(charge(15_000)).resolves.toBeDefined()
    expect(calls).toHaveLength(1)
  })

  it('sends every collection parameter the endpoint marks required', async () => {
    const { client, calls } = clientThatCaptures()
    const payments = new PaymentsResource(client.transport)
    await payments.collectCard('sess-1', {
      firstDigitTimeoutMs: 30_000,
      betweenDigitsTimeoutMs: 5000,
      terminators: ['#'],
    })

    expect(new URL(calls[0]!.url).pathname).toBe('/v1/apps/app_test/sessions/sess-1/payment/card/collect')
    expect(calls[0]!.body).toEqual({
      first_digit_timeout_ms: 30_000,
      between_digits_timeout_ms: 5000,
      terminators: ['#'],
    })
  })
})

describe('the event catalogue', () => {
  it('matches the list the live app configuration enumerates', () => {
    /*
     * `blocked_webhook_events` is the only authoritative list the platform
     * publishes: the names it lets you block cannot drift from the ones it
     * emits. Taken from that enum, 40 names as of 2026-09-07 and 41 as of
     * 2026-10-26: the two `file.ended` events joined and `message.queued` left.
     *
     * It grew by two that day without a changelog entry. The
     * collection_started pair had been missing here since the payments surface
     * landed, which mattered because the platform's own guidance is to wait for
     * them before sending digits - and an event the library does not know
     * arrives as an UnknownEvent that `waitFor` cannot be typed against.
     */
    // 42 as of 2026-11-05: `session.answered` and `websocket.connected` left
    // for `session.established`, with `session.reconnecting` and
    // `session.reconnected` beside it. 45 with fax: `message.sending`,
    // `message.progress` and `message.received`. 47 with browser clients'
    // `client.online` and `client.offline`, the whole catalogue of 2026-12-09.
    expect(PLATFORM_EVENT_NAMES).toHaveLength(47)
    expect(PLATFORM_EVENT_NAMES).toContain('session.established')
    expect(PLATFORM_EVENT_NAMES as readonly string[]).not.toContain('session.answered')
    expect(PLATFORM_EVENT_NAMES).toContain('playback.file.ended')
    expect(PLATFORM_EVENT_NAMES).toContain('room.playback.file.ended')
    expect(PLATFORM_EVENT_NAMES as readonly string[]).not.toContain('message.queued')
    // Retired, not forgotten: a late retry must still arrive typed.
    expect(KNOWN_EVENT_NAMES).toContain('message.queued')
    expect(PLATFORM_EVENT_NAMES).toContain('payment.card.collection_started')
    expect(PLATFORM_EVENT_NAMES).toContain('payment.cvv.collection_started')
    expect(PLATFORM_EVENT_NAMES).toContain('session.held')
    expect(PLATFORM_EVENT_NAMES).toContain('session.resumed')
    expect(PLATFORM_EVENT_NAMES).toContain('room.participant.volume_changed')
    expect(PLATFORM_EVENT_NAMES).toContain('room.participant.volume_change_failed')
    expect(PLATFORM_EVENT_NAMES).toContain('payment.charge.completed')
    expect(PLATFORM_EVENT_NAMES).toContain('message.delivery_status')
  })

  it('carries no websocket_relay name and no recording.started', () => {
    // Neither exists upstream. The relay spelling was renamed on 2026-08-24,
    // and a recording announces itself with `recording.became_available`.
    expect(PLATFORM_EVENT_NAMES.some((name) => name.startsWith('websocket_relay.'))).toBe(false)
    expect(PLATFORM_EVENT_NAMES as readonly string[]).not.toContain('recording.started')
    // Three since `websocket.connected` became `session.established` on 2026-11-05.
    expect(PLATFORM_EVENT_NAMES.filter((name) => name.startsWith('websocket.'))).toHaveLength(3)
  })

  it('still parses every pre-rename spelling, because deliveries are retried', () => {
    /*
     * Two renames are carried here: websocket_relay.* -> websocket.* on
     * 2026-08-24, and room.member.* -> room.participant.* on 2026-09-07. An
     * event emitted before either and redelivered now must still become a typed
     * event rather than falling through as unknown.
     */
    for (const old of Object.keys(DEPRECATED_EVENT_ALIASES)) {
      expect(KNOWN_EVENT_NAMES as readonly string[]).toContain(old)
    }
    expect(Object.keys(DEPRECATED_EVENT_ALIASES).filter((n) => n.startsWith('room.member.'))).toHaveLength(7)
    // Plus retired names with no alias: `message.queued`, which left the
    // catalogue on 2026-09-22; `websocket.connected`, which is not aliased to
    // `session.established` because that would wake it for phone calls; and
    // the mute pair, which `audience_changed` replaced on 2026-11-04 with a
    // payload that also reports unmuting and whispers.
    expect(KNOWN_EVENT_NAMES).toHaveLength(
      PLATFORM_EVENT_NAMES.length + Object.keys(DEPRECATED_EVENT_ALIASES).length + 4,
    )
  })
})

describe('a withdrawn route is not an expired session', () => {
  function clientThatFails(status: number, body: unknown) {
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    return new VoiceClient({
      appUuid: 'app_test',
      apiKey: 'sk_test',
      baseUrl: 'https://gateway.test',
      fetch: fakeFetch,
      maxRetries: 0,
    })
  }

  const ROUTE_GONE = { success: false, error: 'No route matches this path', code: 'not_found' }
  const SESSION_GONE = { success: false, error: 'Session not found', code: 'not_found' }

  it('separates the two 404s the platform reports with the same code', async () => {
    // This is exactly what the seven sidecar-relay routes now return.
    await expect(
      clientThatFails(404, ROUTE_GONE).relay.create('sess-1', {
        url: 'wss://relay.test/ws/bot',
        mediaFormat: {
          fromSession: { encoding: 'pcm_s16le', sampleRate: 8000 },
          toSession: { encoding: 'pcm_s16le', sampleRate: 8000 },
        },
      }),
    ).rejects.toBeInstanceOf(VoiceRouteNotFoundError)

    await expect(clientThatFails(404, SESSION_GONE).sessions.answer('sess-1')).rejects.toBeInstanceOf(
      VoiceNotFoundError,
    )
    await expect(clientThatFails(404, SESSION_GONE).sessions.answer('sess-1')).rejects.not.toBeInstanceOf(
      VoiceRouteNotFoundError,
    )
  })

  it('rotates a burned idempotency key after a 503 that named a wait', async () => {
    const keys: (string | null)[] = []
    let calls = 0
    const fakeFetch: typeof fetch = async (_input, init) => {
      calls += 1
      keys.push(((init?.headers ?? {}) as Record<string, string>)['Idempotency-Key'] ?? null)
      if (calls === 1) {
        return new Response(
          JSON.stringify({ message: 'New session admission is closed.', code: 'unavailable' }),
          {
            status: 503,
            headers: { 'retry-after': '0', 'content-type': 'application/json' },
          },
        )
      }
      return new Response(JSON.stringify({ session_uuid: 'sess-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gw.test',
      fetch: fakeFetch,
    })

    await client.sessions.answer('sess-1')

    /*
     * The 503 declined the request and consumed the key anyway, so replaying
     * that key answers 409 Request already in progress for good. Verified
     * against the live platform on 2026-09-04 while session admission was
     * closed.
     */
    expect(calls).toBe(2)
    expect(keys[0]).toBeTruthy()
    expect(keys[1]).toBeTruthy()
    expect(keys[1]).not.toBe(keys[0])
  })

  it('reuses the idempotency key when the failure says nothing about admission', async () => {
    const keys: (string | null)[] = []
    let calls = 0
    const fakeFetch: typeof fetch = async (_input, init) => {
      calls += 1
      keys.push(((init?.headers ?? {}) as Record<string, string>)['Idempotency-Key'] ?? null)
      if (calls === 1) {
        return new Response(JSON.stringify({ message: 'Bad gateway', code: 'unavailable' }), { status: 502 })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gw.test',
      fetch: fakeFetch,
    })

    await client.sessions.answer('sess-1')

    // An indeterminate failure may already have executed, which is the whole
    // reason the key exists. Rotating here would defeat it.
    expect(calls).toBe(2)
    expect(keys[1]).toBe(keys[0])
  })

  it('names the stuck idempotency conflict for what it is', async () => {
    const error = await clientThatFails(409, { message: 'Request already in progress', code: 'conflict' })
      .sessions.answer('sess-1')
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(VoiceRequestInProgressError)
    expect(error).toBeInstanceOf(VoiceConflictError)

    // A genuine state conflict must not be swept into the same class.
    const other = await clientThatFails(409, { message: 'Room is full', code: 'room_full' })
      .sessions.answer('sess-1')
      .catch((e: unknown) => e)
    expect(other).not.toBeInstanceOf(VoiceRequestInProgressError)
  })

  it('treats a 406 as a request problem rather than an unclassified failure', async () => {
    /*
     * Since 2026-09-10 the platform answers 406 when Accept asks for
     * text/event-stream without also allowing JSON. The transport applies
     * Accept: application/json after any caller-supplied headers, so it cannot
     * reach that state - verified against the live gateway. This classifies the
     * status anyway, because one the platform sends with code invalid_request
     * should not be the only request problem that arrives unclassified.
     */
    const error = await clientThatFails(406, {
      message: 'Requested response format is not supported; use application/json',
      code: 'invalid_request',
    })
      .sessions.answer('sess-1')
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(VoiceValidationError)
    expect((error as VoiceValidationError).message).toMatch(/use application\/json/)
  })

  it('stays a plain not-found if the platform rewords the message', async () => {
    // The match is on prose, so the fallback has to be the safe direction.
    const error = await clientThatFails(404, { success: false, error: 'Unknown path', code: 'not_found' })
      .sessions.answer('sess-1')
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(VoiceNotFoundError)
    expect(error).not.toBeInstanceOf(VoiceRouteNotFoundError)
  })
})
