import { createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto'

/**
 * Standard Webhooks verification with Ed25519.
 *
 * The signing input is exactly `<webhook-id>.<webhook-timestamp>.<raw-body>`,
 * where the separators are literal `.` bytes and the body is the untouched
 * bytes as received. Verify before parsing JSON: parsing and re-encoding can
 * change whitespace, key order or escaping and invalidate a good signature.
 *
 * Keys are cluster-wide public keys, fetched from an unauthenticated endpoint.
 * There is no per-app shared secret, which is exactly why the signed `aud`
 * claim must also be checked, see `handler.ts`.
 */

const KEYS_PATH = '/.well-known/webhook-public-keys'

/** Node needs SPKI DER, not a bare 32-byte key. The prefix is fixed for Ed25519. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

export interface VerifierOptions {
  /** Gateway base URL. Defaults to production. */
  baseUrl?: string
  /** Reject deliveries whose timestamp is further away than this. Defaults to 300s. */
  maxSkewSeconds?: number
  /** How long a fetched key set stays fresh. Defaults to 10 minutes. */
  keyTtlMs?: number
  fetch?: typeof fetch
}

export type VerifyFailureReason =
  | 'missing_headers'
  | 'invalid_timestamp'
  | 'stale_timestamp'
  | 'no_signature'
  | 'keys_unavailable'
  | 'signature_mismatch'

export type VerifyResult =
  | {
      ok: true
      webhookId: string
      timestamp: number
      /**
       * True when the id contains a `.`, which the spec discourages.
       *
       * The platform does emit such ids, and rejecting them drops real events.
       * It is safe to accept: the rule exists to keep the signing input
       * unambiguous to *parse*, and this code never parses it. It rebuilds the
       * input from the received values and verifies the signature over it.
       */
      unusualId: boolean
    }
  | { ok: false; reason: VerifyFailureReason; detail?: string }

export interface SignatureHeaders {
  'webhook-id'?: string | string[] | undefined
  'webhook-timestamp'?: string | string[] | undefined
  'webhook-signature'?: string | string[] | undefined
  [key: string]: string | string[] | undefined
}

export class WebhookVerifier {
  #baseUrl: string
  #maxSkewSeconds: number
  #keyTtlMs: number
  #fetch: typeof fetch
  #keys: KeyObject[] = []
  #fetchedAt = 0
  #inflight: Promise<KeyObject[]> | null = null

  constructor(options: VerifierOptions = {}) {
    // Renamed from api.telekesher.dev on 2026-09-01; the key set served here
    // was byte-identical across both hosts when the move was made.
    this.#baseUrl = (options.baseUrl ?? 'https://api.vorbal.dev').replace(/\/+$/, '')
    this.#maxSkewSeconds = options.maxSkewSeconds ?? 300
    this.#keyTtlMs = options.keyTtlMs ?? 10 * 60 * 1000
    this.#fetch = options.fetch ?? globalThis.fetch
  }

  get keyCount(): number {
    return this.#keys.length
  }

  /**
   * Replaces the cached key set atomically.
   *
   * During rotation the endpoint publishes current and previous keys while a
   * delivery carries a signature from each, so accepting when any one verifies
   * is correct.
   */
  async refreshKeys(force = false): Promise<KeyObject[]> {
    if (!force && this.#keys.length && Date.now() - this.#fetchedAt < this.#keyTtlMs) return this.#keys
    if (this.#inflight) return this.#inflight

    this.#inflight = (async () => {
      const response = await this.#fetch(this.#baseUrl + KEYS_PATH, {
        headers: { Accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`Fetching public keys failed with HTTP ${response.status}`)
      const payload = (await response.json()) as { keys?: Array<{ alg?: string; public_key?: string }> }

      const keys: KeyObject[] = []
      for (const entry of payload.keys ?? []) {
        if (entry.alg && entry.alg !== 'ed25519') continue
        if (!entry.public_key) continue
        try {
          keys.push(toKeyObject(entry.public_key))
        } catch {
          // One malformed key must not invalidate the rest of the set.
        }
      }
      if (keys.length === 0) throw new Error('No usable Ed25519 keys were published')
      this.#keys = keys
      this.#fetchedAt = Date.now()
      return keys
    })()
      .catch((cause) => {
        // Keep serving with the previous set rather than rejecting everything.
        if (this.#keys.length) return this.#keys
        throw cause
      })
      .finally(() => {
        this.#inflight = null
      })

    return this.#inflight
  }

  /**
   * @param rawBody the exact bytes received, before any JSON parsing
   */
  async verify(rawBody: Buffer | Uint8Array, headers: SignatureHeaders): Promise<VerifyResult> {
    const webhookId = single(headers['webhook-id'])
    const timestampRaw = single(headers['webhook-timestamp'])
    const signatureRaw = single(headers['webhook-signature'])

    if (!webhookId || !timestampRaw || !signatureRaw) return { ok: false, reason: 'missing_headers' }

    const timestamp = Number.parseInt(timestampRaw, 10)
    if (!Number.isFinite(timestamp)) return { ok: false, reason: 'invalid_timestamp' }

    const skew = Math.abs(Math.floor(Date.now() / 1000) - timestamp)
    if (skew > this.#maxSkewSeconds) {
      return { ok: false, reason: 'stale_timestamp', detail: `${skew}s of skew` }
    }

    const signatures = parseSignatures(signatureRaw)
    if (signatures.length === 0) return { ok: false, reason: 'no_signature' }

    const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody)
    const signedInput = Buffer.concat([Buffer.from(`${webhookId}.${timestampRaw}.`, 'utf8'), body])

    let keys: KeyObject[]
    try {
      keys = await this.refreshKeys()
    } catch (cause) {
      return {
        ok: false,
        reason: 'keys_unavailable',
        detail: cause instanceof Error ? cause.message : String(cause),
      }
    }

    const unusualId = webhookId.includes('.')
    if (matches(signedInput, signatures, keys)) return { ok: true, webhookId, timestamp, unusualId }

    // The set may have rotated a moment ago; force one refresh before giving up.
    try {
      const fresh = await this.refreshKeys(true)
      if (matches(signedInput, signatures, fresh)) return { ok: true, webhookId, timestamp, unusualId }
    } catch {
      // Fall through to the mismatch result.
    }
    return { ok: false, reason: 'signature_mismatch' }
  }
}

function toKeyObject(base64Key: string): KeyObject {
  const raw = Buffer.from(base64Key, 'base64')
  if (raw.length !== 32) throw new Error(`Expected a 32-byte Ed25519 key, got ${raw.length}`)
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
}

/** Space-delimited entries; only `v1a` is defined today. Rotation yields two. */
function parseSignatures(header: string): Buffer[] {
  const out: Buffer[] = []
  for (const part of header.split(' ')) {
    const trimmed = part.trim()
    if (!trimmed.startsWith('v1a,')) continue
    const encoded = trimmed.slice(4)
    const decoded = Buffer.from(encoded, 'base64')
    // Require canonical base64: re-encoding must reproduce the input exactly.
    if (decoded.length === 0 || decoded.toString('base64') !== encoded) continue
    out.push(decoded)
  }
  return out
}

function matches(input: Buffer, signatures: Buffer[], keys: KeyObject[]): boolean {
  for (const key of keys) {
    for (const signature of signatures) {
      try {
        if (cryptoVerify(null, input, key, signature)) return true
      } catch {
        // A mismatched key/signature pair simply is not the right one.
      }
    }
  }
  return false
}

function single(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0]
  return value
}
