import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EventRouter } from '../src/router.js'
import { WebhookHandler, WebhookVerifier } from '../src/webhooks/index.js'

/**
 * Signature verification is the one place in this library where a mistake is a
 * security hole rather than a bug, so these tests sign with real Ed25519 keys
 * and assert against the exact preimage the platform uses.
 */

const APP_UUID = 'app_11111111-2222-4333-8444-555555555555'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
/** The wire format: standard base64 of the raw 32-byte key. */
const publicKeyBase64 = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')

/** A second key, to stand in for a rotation or an impostor. */
const other = generateKeyPairSync('ed25519')

function keyServer(keys: string[] = [publicKeyBase64]): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ keys: keys.map((k, i) => ({ akid: i + 1, alg: 'ed25519', public_key: k })) }), {
      status: 200,
    })) as typeof fetch
}

/** Builds a delivery exactly as the platform would: `<id>.<ts>.<raw body>`. */
function makeDelivery(
  body: Record<string, unknown>,
  options: { webhookId?: string; timestamp?: number; key?: typeof privateKey } = {},
) {
  const rawBody = Buffer.from(JSON.stringify(body), 'utf8')
  const webhookId = options.webhookId ?? '01JY0M6M2C1Z8ZQ0CNA1K8A6JM'
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000)
  const preimage = Buffer.concat([Buffer.from(`${webhookId}.${timestamp}.`, 'utf8'), rawBody])
  const signature = cryptoSign(null, preimage, options.key ?? privateKey).toString('base64')

  return {
    rawBody,
    headers: {
      'webhook-id': webhookId,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': `v1a,${signature}`,
    },
  }
}

const sampleEvent = {
  aud: APP_UUID,
  event: 'session.created',
  session_uuid: 'sess-1',
  caller_id: '+972501234567',
  did: '+972747713099',
  type: 'phone_in',
  timestamp: '2026-08-20T10:00:00.000Z',
}

describe('signature verification', () => {
  it('accepts a correctly signed delivery', async () => {
    const verifier = new WebhookVerifier({ fetch: keyServer() })
    const { rawBody, headers } = makeDelivery(sampleEvent)

    await expect(verifier.verify(rawBody, headers)).resolves.toMatchObject({ ok: true })
  })

  it('rejects a body that was altered after signing', async () => {
    const verifier = new WebhookVerifier({ fetch: keyServer() })
    const { headers } = makeDelivery(sampleEvent)
    const tampered = Buffer.from(JSON.stringify({ ...sampleEvent, caller_id: '+972500000000' }), 'utf8')

    await expect(verifier.verify(tampered, headers)).resolves.toMatchObject({
      ok: false,
      reason: 'signature_mismatch',
    })
  })

  it('rejects a signature from a key that is not published', async () => {
    const verifier = new WebhookVerifier({ fetch: keyServer() })
    const forged = makeDelivery(sampleEvent, { key: other.privateKey })

    await expect(verifier.verify(forged.rawBody, forged.headers)).resolves.toMatchObject({
      ok: false,
      reason: 'signature_mismatch',
    })
  })

  it('rejects a stale timestamp, which limits replay', async () => {
    const verifier = new WebhookVerifier({ fetch: keyServer(), maxSkewSeconds: 300 })
    const old = makeDelivery(sampleEvent, { timestamp: Math.floor(Date.now() / 1000) - 3600 })

    await expect(verifier.verify(old.rawBody, old.headers)).resolves.toMatchObject({
      ok: false,
      reason: 'stale_timestamp',
    })
  })

  it('rejects a delivery with headers missing', async () => {
    const verifier = new WebhookVerifier({ fetch: keyServer() })
    const { rawBody } = makeDelivery(sampleEvent)

    await expect(verifier.verify(rawBody, {})).resolves.toMatchObject({
      ok: false,
      reason: 'missing_headers',
    })
  })

  it('accepts during rotation, when only one of two published keys matches', async () => {
    const otherBase64 = other.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
    const verifier = new WebhookVerifier({ fetch: keyServer([otherBase64, publicKeyBase64]) })
    const { rawBody, headers } = makeDelivery(sampleEvent)

    await expect(verifier.verify(rawBody, headers)).resolves.toMatchObject({ ok: true })
  })

  it('accepts a Webhook-Id containing a dot, and flags it', async () => {
    // The spec says to reject these, but the platform emits them for relay
    // events. Rejecting drops real events, and accepting is safe because the
    // preimage is rebuilt from the received values rather than parsed.
    const verifier = new WebhookVerifier({ fetch: keyServer() })
    const dotted = makeDelivery(sampleEvent, { webhookId: 'relay.01JY0M6M2C1Z8ZQ0' })

    await expect(verifier.verify(dotted.rawBody, dotted.headers)).resolves.toMatchObject({
      ok: true,
      unusualId: true,
    })
  })

  it('ignores a signature that is not canonical base64', async () => {
    const verifier = new WebhookVerifier({ fetch: keyServer() })
    const { rawBody, headers } = makeDelivery(sampleEvent)

    await expect(
      verifier.verify(rawBody, { ...headers, 'webhook-signature': 'v1a,!!!not-base64!!!' }),
    ).resolves.toMatchObject({ ok: false })
  })
})

describe('handler', () => {
  let router: EventRouter

  beforeEach(() => {
    router = new EventRouter()
  })

  it('verifies, normalises and dispatches a good delivery', async () => {
    const seen = vi.fn()
    router.on('session.created', seen)

    const handler = new WebhookHandler({ appUuid: APP_UUID, router, fetch: keyServer() })
    const { rawBody, headers } = makeDelivery(sampleEvent)
    const result = await handler.handle({ rawBody, headers })

    expect(result.status).toBe(200)
    expect(seen).toHaveBeenCalledTimes(1)
    // snake_case on the wire becomes camelCase in the typed event.
    expect(seen.mock.calls[0]![0]).toMatchObject({
      event: 'session.created',
      sessionUuid: 'sess-1',
      callerId: '+972501234567',
    })
  })

  it('refuses a delivery addressed to another application', async () => {
    const seen = vi.fn()
    router.onAny(seen)

    const handler = new WebhookHandler({ appUuid: APP_UUID, router, fetch: keyServer() })
    const { rawBody, headers } = makeDelivery({ ...sampleEvent, aud: 'app_somebody_else' })
    const result = await handler.handle({ rawBody, headers })

    // The verification keys are cluster-wide, so a perfectly valid delivery for
    // a different app would otherwise be accepted here.
    expect(result.status).toBe(400)
    expect(result.body).toMatchObject({ error: 'audience_mismatch' })
    expect(seen).not.toHaveBeenCalled()
  })

  it('acknowledges a redelivery without dispatching it twice', async () => {
    const seen = vi.fn()
    router.onAny(seen)

    const handler = new WebhookHandler({ appUuid: APP_UUID, router, fetch: keyServer() })
    const delivery = makeDelivery(sampleEvent)

    const first = await handler.handle(delivery)
    const second = await handler.handle(delivery)

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(second.body).toMatchObject({ duplicate: true })
    expect(seen).toHaveBeenCalledTimes(1)
  })

  it('answers 425 when another worker holds the same delivery', async () => {
    const handler = new WebhookHandler({
      appUuid: APP_UUID,
      router,
      fetch: keyServer(),
      dedup: { claim: () => 'in_progress' },
    })
    const result = await handler.handle(makeDelivery(sampleEvent))

    expect(result.status).toBe(425)
    expect(result.headers?.['Retry-After']).toBe('30')
  })

  it('maps the old websocket.* names onto websocket_relay.*', async () => {
    const seen = vi.fn()
    router.onAny(seen)

    const handler = new WebhookHandler({ appUuid: APP_UUID, router, fetch: keyServer() })
    await handler.handle(
      makeDelivery({
        aud: APP_UUID,
        event: 'websocket.failed',
        session_uuid: 'sess-1',
        error: 'connection_failed',
        http_status: 0,
        timestamp: '2026-08-20T10:00:00.000Z',
      }),
    )

    expect(seen.mock.calls[0]![0]).toMatchObject({
      event: 'websocket_relay.failed',
      httpStatus: 0,
      error: 'connection_failed',
    })
  })

  it('passes an unmodelled event through instead of dropping it', async () => {
    const seen = vi.fn()
    router.onAny(seen)

    const handler = new WebhookHandler({ appUuid: APP_UUID, router, fetch: keyServer() })
    await handler.handle(
      makeDelivery({ aud: APP_UUID, event: 'something.new', timestamp: '2026-08-20T10:00:00.000Z', extra: 1 }),
    )

    expect(seen.mock.calls[0]![0]).toMatchObject({
      event: 'something.new',
      raw: { extra: 1 },
    })
  })
})
