import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto'

/**
 * Shared Ed25519 signing helpers.
 *
 * Deliveries are signed with real keys rather than stubbed out, because the
 * adapters and the handler are only worth testing against input the platform
 * could actually have produced. Keeping this in one place means the adapter
 * tests exercise the same preimage the verifier tests pin down.
 */

export const APP_UUID = 'app_11111111-2222-4333-8444-555555555555'

export const { publicKey, privateKey } = generateKeyPairSync('ed25519')

/** The wire format: standard base64 of the raw 32-byte key. */
export const publicKeyBase64 = publicKey
  .export({ format: 'der', type: 'spki' })
  .subarray(-32)
  .toString('base64')

/** A second key, to stand in for a rotation or an impostor. */
export const other = generateKeyPairSync('ed25519')

/** A fake `/.well-known/webhook-public-keys` endpoint. */
export function keyServer(keys: string[] = [publicKeyBase64]): typeof fetch {
  return (async () =>
    new Response(
      JSON.stringify({ keys: keys.map((k, i) => ({ akid: i + 1, alg: 'ed25519', public_key: k })) }),
      {
        status: 200,
      },
    )) as typeof fetch
}

export interface SignedDelivery {
  rawBody: Buffer
  headers: {
    'webhook-id': string
    'webhook-timestamp': string
    'webhook-signature': string
  }
}

/** Builds a delivery exactly as the platform would: `<id>.<ts>.<raw body>`. */
export function makeDelivery(
  body: Record<string, unknown>,
  options: { webhookId?: string; timestamp?: number; key?: KeyObject } = {},
): SignedDelivery {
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

/** A minimal, valid `session.created` payload addressed to {@link APP_UUID}. */
export const sampleEvent = {
  aud: APP_UUID,
  event: 'session.created',
  session_uuid: 'sess-1',
  caller_id: '+972501234567',
  did: '+972747713099',
  type: 'phone_in',
  timestamp: '2026-08-20T10:00:00.000Z',
}
