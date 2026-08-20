import { describe, expect, it, vi } from 'vitest'
import { expressWebhooks } from '../src/adapters/express.js'
import { fastifyWebhooks } from '../src/adapters/fastify.js'
import { RedisDedupStore, RedisEventTransport, type RedisLike } from '../src/adapters/redis.js'
import { EventRouter } from '../src/router.js'
import type { VoiceEvent } from '../src/webhooks/events.js'
import { APP_UUID, keyServer, makeDelivery, sampleEvent, type SignedDelivery } from './helpers/signing.js'

/**
 * The adapters are thin, and everything they do wrong is invisible until a real
 * delivery arrives in production: a body that is no longer the signed bytes, a
 * missing `Retry-After`, a dedup claim that lets the same delivery through
 * twice. Testing them against hand-written framework doubles keeps that
 * feedback immediate and avoids booting a server per assertion.
 */

// ------------------------------------------------------------------- express

/** Just enough of an express response to record what the middleware did. */
class FakeRes {
  statusCode = 0
  headers: Record<string, string> = {}
  body: unknown

  status(code: number): this {
    this.statusCode = code
    return this
  }

  json(payload: unknown): this {
    this.body = payload
    return this
  }

  setHeader(name: string, value: string): void {
    this.headers[name] = value
  }
}

/** Shapes a signed delivery the way express.raw() would hand it over. */
function asRequest(delivery: SignedDelivery): { body: Buffer; headers: Record<string, string> } {
  return { body: delivery.rawBody, headers: delivery.headers }
}

describe('express adapter', () => {
  it('explains itself when the body is not a Buffer', async () => {
    // The classic footgun: express.json() parsed the body, so the exact bytes
    // the signature covers are gone. Failing loudly beats a stream of
    // signature_mismatch rejections that look like a platform problem.
    const middleware = expressWebhooks({ appUuid: APP_UUID, fetch: keyServer() })
    const res = new FakeRes()

    await middleware({ body: { event: 'session.created' }, headers: {} }, res, undefined)

    expect(res.statusCode).toBe(500)
    expect(String((res.body as { error: string }).error)).toMatch(/express\.raw/)
  })

  it('accepts a correctly signed delivery', async () => {
    const router = new EventRouter()
    const seen = vi.fn()
    router.on('session.created', seen)

    const middleware = expressWebhooks({ appUuid: APP_UUID, router, fetch: keyServer() })
    const { rawBody, headers } = makeDelivery(sampleEvent)
    const res = new FakeRes()

    await middleware({ body: rawBody, headers }, res, undefined)

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ ok: true })
    expect(seen).toHaveBeenCalledTimes(1)
  })

  it('passes the Retry-After header through on a 425', async () => {
    const middleware = expressWebhooks({
      appUuid: APP_UUID,
      fetch: keyServer(),
      dedup: { claim: () => 'in_progress' },
    })
    const res = new FakeRes()

    await middleware(asRequest(makeDelivery(sampleEvent)), res, undefined)

    // Without the header the platform picks its own retry interval, which is
    // the one thing 425 exists to influence.
    expect(res.statusCode).toBe(425)
    expect(res.headers['Retry-After']).toBe('30')
  })

  it('hands a thrown error to next() rather than answering itself', async () => {
    const router = new EventRouter()
    const middleware = expressWebhooks({
      appUuid: APP_UUID,
      router,
      fetch: keyServer(),
      onEvent: () => {
        throw new Error('handler exploded')
      },
    })
    const res = new FakeRes()
    const next = vi.fn()

    await middleware(asRequest(makeDelivery(sampleEvent)), res, next)

    expect(next).toHaveBeenCalledTimes(1)
    expect((next.mock.calls[0]![0] as Error).message).toBe('handler exploded')
    // Answering as well would be a second response on the same request.
    expect(res.statusCode).toBe(0)
  })

  it('answers 500 itself when no next() was supplied', async () => {
    const router = new EventRouter()
    const middleware = expressWebhooks({
      appUuid: APP_UUID,
      router,
      fetch: keyServer(),
      onEvent: () => {
        throw new Error('handler exploded')
      },
    })
    const res = new FakeRes()

    await middleware(asRequest(makeDelivery(sampleEvent)), res, undefined)

    // Non-2xx on purpose: our processing failed, so the platform should retry.
    expect(res.statusCode).toBe(500)
  })
})

// ------------------------------------------------------------------- fastify

type ContentTypeParser = (
  request: { rawBody?: Buffer },
  body: Buffer,
  done: (err: Error | null, result?: unknown) => void,
) => void

type RouteHandler = (request: unknown, reply: FakeReply) => Promise<unknown>

/** Records the registrations the plugin makes, so they can be driven directly. */
class FakeFastify {
  parsers = new Map<string, ContentTypeParser>()
  hooks = new Map<string, () => Promise<void>>()
  routes = new Map<string, RouteHandler>()

  addContentTypeParser(type: string, _options: unknown, parser: ContentTypeParser): void {
    this.parsers.set(type, parser)
  }

  addHook(name: string, fn: () => Promise<void>): void {
    this.hooks.set(name, fn)
  }

  post(path: string, handler: RouteHandler): void {
    this.routes.set(path, handler)
  }
}

class FakeReply {
  statusCode = 0
  headers: Record<string, string> = {}
  payload: unknown

  code(status: number): this {
    this.statusCode = status
    return this
  }

  header(name: string, value: string): this {
    this.headers[name] = value
    return this
  }

  send(payload: unknown): this {
    this.payload = payload
    return this
  }
}

describe('fastify adapter', () => {
  it('registers a parser, a warm-up hook and the route', async () => {
    const app = new FakeFastify()
    await fastifyWebhooks(app, { appUuid: APP_UUID, fetch: keyServer() })

    expect(app.parsers.has('application/json')).toBe(true)
    expect(app.hooks.has('onReady')).toBe(true)
    expect(app.routes.has('/webhooks/voice')).toBe(true)
  })

  it('keeps the raw bytes on the request while still parsing the body', async () => {
    const app = new FakeFastify()
    await fastifyWebhooks(app, { appUuid: APP_UUID, fetch: keyServer() })

    const parser = app.parsers.get('application/json')!
    const request: { rawBody?: Buffer } = {}
    const body = Buffer.from('{"event":"session.created"}', 'utf8')
    const done = vi.fn()

    parser(request, body, done)

    // Both halves matter: verification needs the bytes, the rest of the app
    // needs the parsed object.
    expect(request.rawBody).toBe(body)
    expect(done).toHaveBeenCalledWith(null, { event: 'session.created' })
  })

  it('rejects the delivery when rawBody never made it onto the request', async () => {
    const app = new FakeFastify()
    await fastifyWebhooks(app, { appUuid: APP_UUID, fetch: keyServer(), registerParser: false })

    const reply = new FakeReply()
    await app.routes.get('/webhooks/voice')!({ headers: {} }, reply)

    expect(reply.statusCode).toBe(500)
    expect(String((reply.payload as { error: string }).error)).toMatch(/rawBody/)
  })

  it('accepts a correctly signed delivery', async () => {
    const router = new EventRouter()
    const seen = vi.fn()
    router.on('session.created', seen)

    const app = new FakeFastify()
    await fastifyWebhooks(app, { appUuid: APP_UUID, router, fetch: keyServer(), path: '/hook' })

    const { rawBody, headers } = makeDelivery(sampleEvent)
    const reply = new FakeReply()
    await app.routes.get('/hook')!({ rawBody, headers }, reply)

    expect(reply.statusCode).toBe(200)
    expect(reply.payload).toMatchObject({ ok: true })
    expect(seen).toHaveBeenCalledTimes(1)
  })
})

// --------------------------------------------------------------------- redis

interface Entry {
  value: string
  expiresAt: number
}

/** Shared state, so a `duplicate()` really does see the same server. */
class FakeRedisServer {
  keys = new Map<string, Entry>()
  channels = new Map<string, Set<(message: string) => void>>()
}

/**
 * An in-memory stand-in for the small slice of node-redis the adapter touches.
 *
 * `set` mirrors the real return contract, `'OK'` or `null`, because the whole
 * correctness of the dedup store rests on distinguishing the two.
 */
class FakeRedis implements RedisLike {
  server: FakeRedisServer
  subscriptions = new Set<string>()

  constructor(server = new FakeRedisServer()) {
    this.server = server
  }

  #live(key: string): Entry | undefined {
    const entry = this.server.keys.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= Date.now()) {
      this.server.keys.delete(key)
      return undefined
    }
    return entry
  }

  set(key: string, value: string, options?: { NX?: boolean; PX?: number; EX?: number }): string | null {
    const existing = this.#live(key)
    if (options?.NX && existing) return null
    const ttlMs = options?.PX ?? (options?.EX !== undefined ? options.EX * 1000 : undefined)
    this.server.keys.set(key, { value, expiresAt: ttlMs === undefined ? Infinity : Date.now() + ttlMs })
    return 'OK'
  }

  get(key: string): string | null {
    return this.#live(key)?.value ?? null
  }

  del(key: string): number {
    return this.server.keys.delete(key) ? 1 : 0
  }

  publish(channel: string, message: string): number {
    const listeners = this.server.channels.get(channel)
    if (!listeners) return 0
    for (const listener of listeners) listener(message)
    return listeners.size
  }

  subscribe(channel: string, listener: (message: string) => void): void {
    let listeners = this.server.channels.get(channel)
    if (!listeners) {
      listeners = new Set()
      this.server.channels.set(channel, listeners)
    }
    listeners.add(listener)
    this.subscriptions.add(channel)
  }

  unsubscribe(channel: string): void {
    this.server.channels.delete(channel)
    this.subscriptions.delete(channel)
  }

  duplicate(): FakeRedis {
    return new FakeRedis(this.server)
  }
}

function voiceEvent(partial: Partial<VoiceEvent> & { event: string }): VoiceEvent {
  return {
    aud: APP_UUID,
    timestamp: '2026-08-20T10:00:00.000Z',
    webhookId: null,
    ...partial,
  } as VoiceEvent
}

describe('RedisDedupStore', () => {
  it('claims once, reports in_progress while the lease is held, duplicate after completion', async () => {
    const client = new FakeRedis()
    const store = new RedisDedupStore({ client })

    expect(await store.claim('delivery-1')).toBe('claimed')
    // A second worker seeing the same delivery must not process it in parallel;
    // the handler turns this into the documented 425 Too Early.
    expect(await store.claim('delivery-1')).toBe('in_progress')

    await store.complete('delivery-1')
    // Once finished the answer changes, because a redelivery is now safe to
    // acknowledge rather than to hold off.
    expect(await store.claim('delivery-1')).toBe('duplicate')
  })

  it('lets a released claim be taken again, so a failed delivery can be retried', async () => {
    const client = new FakeRedis()
    const store = new RedisDedupStore({ client })

    expect(await store.claim('delivery-2')).toBe('claimed')
    await store.release('delivery-2')
    expect(await store.claim('delivery-2')).toBe('claimed')
  })

  it('keeps claims from different applications apart via the prefix', async () => {
    const client = new FakeRedis()
    const a = new RedisDedupStore({ client, prefix: 'app-a:' })
    const b = new RedisDedupStore({ client, prefix: 'app-b:' })

    expect(await a.claim('same-id')).toBe('claimed')
    expect(await b.claim('same-id')).toBe('claimed')
  })

  it('lets another worker take over once the lease has expired', async () => {
    const client = new FakeRedis()
    const store = new RedisDedupStore({ client, leaseSeconds: -1 })

    expect(await store.claim('delivery-3')).toBe('claimed')
    // A worker that died mid-delivery must not hold the claim forever.
    expect(await store.claim('delivery-3')).toBe('claimed')
  })
})

describe('RedisEventTransport', () => {
  it('delivers a published event to its subscriber', async () => {
    const client = new FakeRedis()
    const transport = new RedisEventTransport({ client })
    const received: VoiceEvent[] = []

    await transport.subscribe((event) => received.push(event))
    await transport.publish(voiceEvent({ event: 'session.answered', sessionUuid: 'sess-1' }))

    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({ event: 'session.answered', sessionUuid: 'sess-1' })
  })

  it('subscribes on a second connection, since a subscribed one cannot publish', async () => {
    const client = new FakeRedis()
    const transport = new RedisEventTransport({ client })

    await transport.subscribe(() => {})

    expect(client.subscriptions.size).toBe(0)
    expect(client.server.channels.has('voice:events')).toBe(true)
  })

  it('refuses to start without a second connection', () => {
    const client = new FakeRedis()
    // A client that cannot duplicate and no explicit subscriber is a wiring
    // mistake that would otherwise surface as a dead subscription.
    const noDuplicate = { ...client, duplicate: undefined } as unknown as RedisLike

    expect(() => new RedisEventTransport({ client: noDuplicate })).toThrow(TypeError)
  })

  it('survives a malformed message on the channel', async () => {
    const client = new FakeRedis()
    const transport = new RedisEventTransport({ client, channel: 'custom:events' })
    const received: VoiceEvent[] = []

    await transport.subscribe((event) => received.push(event))
    client.publish('custom:events', 'not json')
    await transport.publish(voiceEvent({ event: 'session.ended', sessionUuid: 'sess-1' }))

    // Anything can end up on a shared channel; one bad message must not take
    // the subscriber down with it.
    expect(received).toHaveLength(1)
  })

  it('unsubscribes on close', async () => {
    const client = new FakeRedis()
    const transport = new RedisEventTransport({ client })

    await transport.subscribe(() => {})
    await transport.close()

    expect(client.server.channels.has('voice:events')).toBe(false)
  })

  it('feeds a router that fans out over the transport', async () => {
    const client = new FakeRedis()
    const router = new EventRouter({ transport: new RedisEventTransport({ client }) })
    const seen = vi.fn()
    router.onAny(seen)

    // The router subscribes without awaiting, so give the subscription a turn
    // to land. In production it is established at boot, long before traffic.
    await new Promise((resolve) => setImmediate(resolve))
    await router.dispatch(voiceEvent({ event: 'session.created', sessionUuid: 'sess-1' }))

    // Exactly once: the publishing instance receives its own event back through
    // the subscription rather than delivering it locally as well.
    expect(seen).toHaveBeenCalledTimes(1)
  })
})
