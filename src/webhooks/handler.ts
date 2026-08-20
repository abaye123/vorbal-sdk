import { MemoryDedupStore, type DedupStore, type EventRouter } from '../router.js'
import type { VoiceEvent } from './events.js'
import { normaliseEvent } from './normalise.js'
import { WebhookVerifier, type SignatureHeaders, type VerifierOptions } from './verify.js'

export interface HandlerOptions extends VerifierOptions {
  /** Your application UUID. Every delivery's signed `aud` must equal it. */
  appUuid: string
  /** Where verified events are delivered. Required for the awaiting API to work. */
  router?: EventRouter
  /** Called for every verified, deduplicated event. */
  onEvent?: (event: VoiceEvent) => void | Promise<void>
  /** Defaults to an in-memory store, which is correct for a single instance. */
  dedup?: DedupStore
  /**
   * Turns signature checking off. Only ever for local testing against a fake
   * gateway; leaving it off in production makes the endpoint forgeable.
   */
  skipVerification?: boolean
  /** Reports rejected deliveries, for logging and alerting. */
  onRejected?: (info: { reason: string; detail?: string; webhookId: string | null }) => void
}

/** What the caller should answer with. */
export interface HandlerResult {
  status: 200 | 400 | 425
  body: Record<string, unknown>
  /** Present on 425, telling the platform how long to hold off. */
  headers?: Record<string, string>
}

export interface IncomingWebhook {
  /** The exact bytes received, before any JSON parsing. */
  rawBody: Buffer | Uint8Array
  headers: SignatureHeaders
}

/**
 * Framework-agnostic webhook processing.
 *
 * The order below is the one the platform documents, and it matters:
 *
 *  1. verify the Ed25519 signature over the raw bytes
 *  2. parse the JSON only once the bytes are trusted
 *  3. require the signed `aud` to match this application
 *  4. claim the delivery so it is handled exactly once
 *  5. only then dispatch
 *
 * Step 3 is not optional. Verification keys are shared across the whole
 * cluster, so a valid delivery addressed to a different application would
 * otherwise verify perfectly against your endpoint.
 */
export class WebhookHandler {
  readonly verifier: WebhookVerifier
  #appUuid: string
  #router: EventRouter | undefined
  #onEvent: HandlerOptions['onEvent']
  #dedup: DedupStore
  #skipVerification: boolean
  #onRejected: HandlerOptions['onRejected']

  constructor(options: HandlerOptions) {
    if (!options.appUuid) throw new TypeError('appUuid is required to validate the aud claim')
    this.#appUuid = options.appUuid
    this.#router = options.router
    this.#onEvent = options.onEvent
    this.#dedup = options.dedup ?? new MemoryDedupStore()
    this.#skipVerification = Boolean(options.skipVerification)
    this.#onRejected = options.onRejected
    this.verifier = new WebhookVerifier(options)
  }

  /** Warms the key cache so the first real delivery is not slowed by a fetch. */
  async prepare(): Promise<void> {
    if (!this.#skipVerification) await this.verifier.refreshKeys(true)
  }

  async handle(incoming: IncomingWebhook): Promise<HandlerResult> {
    const headerWebhookId = firstHeader(incoming.headers['webhook-id'])
    let webhookId = headerWebhookId ?? null

    if (!this.#skipVerification) {
      const result = await this.verifier.verify(incoming.rawBody, incoming.headers)
      if (!result.ok) {
        this.#reject(result.reason, result.detail, webhookId)
        // A 4xx is a permanent consumer failure and is not retried, which is
        // right: a delivery we cannot verify will not verify on a retry either.
        return { status: 400, body: { ok: false, error: result.reason } }
      }
      webhookId = result.webhookId
    }

    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(Buffer.from(incoming.rawBody).toString('utf8')) as Record<string, unknown>
    } catch {
      this.#reject('invalid_json', undefined, webhookId)
      return { status: 400, body: { ok: false, error: 'invalid_json' } }
    }

    if (!this.#skipVerification && payload.aud !== this.#appUuid) {
      this.#reject('audience_mismatch', String(payload.aud ?? ''), webhookId)
      return { status: 400, body: { ok: false, error: 'audience_mismatch' } }
    }

    if (webhookId) {
      const claim = await this.#dedup.claim(`${this.#appUuid}:${webhookId}`)
      if (claim === 'duplicate') {
        // Already handled. Acknowledge so the platform stops redelivering.
        return { status: 200, body: { ok: true, duplicate: true } }
      }
      if (claim === 'in_progress') {
        // Another worker holds this delivery. The documented answer is 425.
        return {
          status: 425,
          body: { ok: false, error: 'in_progress' },
          headers: { 'Retry-After': '30' },
        }
      }
    }

    const event = normaliseEvent(payload, webhookId)

    try {
      await this.#onEvent?.(event)
      await this.#router?.dispatch(event)
      await this.#dedup.complete?.(`${this.#appUuid}:${webhookId}`)
    } catch (cause) {
      // Release the claim so a retry can succeed, and answer non-2xx so the
      // platform actually retries.
      await this.#dedup.release?.(`${this.#appUuid}:${webhookId}`)
      throw cause
    }

    return { status: 200, body: { ok: true } }
  }

  #reject(reason: string, detail: string | undefined, webhookId: string | null): void {
    try {
      this.#onRejected?.({ reason, detail, webhookId })
    } catch {
      // Reporting must never break handling.
    }
  }
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}
