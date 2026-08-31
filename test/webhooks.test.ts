import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EventRouter } from '../src/router.js'
import { WebhookHandler, WebhookVerifier } from '../src/webhooks/index.js'
import { APP_UUID, keyServer, makeDelivery, other, publicKeyBase64, sampleEvent } from './helpers/signing.js'

/**
 * Signature verification is the one place in this library where a mistake is a
 * security hole rather than a bug, so these tests sign with real Ed25519 keys
 * and assert against the exact preimage the platform uses.
 */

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
    const otherBase64 = other.publicKey
      .export({ format: 'der', type: 'spki' })
      .subarray(-32)
      .toString('base64')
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

  // The name went websocket.* -> websocket_relay.* on 2026-08-19 and back again
  // on 08-24. The current spelling is the one without the infix, and an event
  // sent under the retired spelling still has to arrive typed rather than as an
  // unknown event, because a delivery can be in flight across a rename.
  it('reports the current websocket.* name whichever spelling arrives', async () => {
    for (const sent of ['websocket.failed', 'websocket_relay.failed']) {
      const seen = vi.fn()
      const localRouter = new EventRouter()
      localRouter.onAny(seen)

      const handler = new WebhookHandler({ appUuid: APP_UUID, router: localRouter, fetch: keyServer() })
      await handler.handle(
        makeDelivery({
          aud: APP_UUID,
          event: sent,
          session_uuid: 'sess-1',
          error: 'connection_failed',
          http_status: 0,
          timestamp: '2026-08-20T10:00:00.000Z',
        }),
      )

      expect(seen.mock.calls[0]![0]).toMatchObject({
        event: 'websocket.failed',
        httpStatus: 0,
        error: 'connection_failed',
      })
    }
  })

  it('passes an unmodelled event through instead of dropping it', async () => {
    const seen = vi.fn()
    router.onAny(seen)

    const handler = new WebhookHandler({ appUuid: APP_UUID, router, fetch: keyServer() })
    await handler.handle(
      makeDelivery({
        aud: APP_UUID,
        event: 'something.new',
        timestamp: '2026-08-20T10:00:00.000Z',
        extra: 1,
      }),
    )

    expect(seen.mock.calls[0]![0]).toMatchObject({
      event: 'something.new',
      raw: { extra: 1 },
    })
  })
})
