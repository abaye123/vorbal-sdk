import { WebhookHandler, type HandlerOptions } from '../webhooks/handler.js'

/**
 * Express adapter.
 *
 * ```ts
 * import express from 'express'
 * import { expressWebhooks } from '@abaye123/vorbal-sdk/express'
 *
 * const app = express()
 * app.post(
 *   '/webhooks/voice',
 *   express.raw({ type: 'application/json' }),   // required, see below
 *   expressWebhooks({ appUuid, router: events }),
 * )
 * ```
 *
 * The `express.raw()` line is not optional. Signatures cover the exact bytes
 * received, and `express.json()` parses and discards them: re-encoding can
 * change whitespace, key order or escaping, and a perfectly good signature then
 * fails to verify. Mount the raw parser on this route only, and keep
 * `express.json()` for the rest of your app.
 */
export function expressWebhooks(options: HandlerOptions) {
  const handler = new WebhookHandler(options)
  void handler.prepare().catch(() => {
    // Keys are fetched again on the first delivery if this warm-up failed.
  })

  return async function voiceWebhookMiddleware(req: any, res: any, next: any): Promise<void> {
    try {
      const rawBody = req.body
      if (!Buffer.isBuffer(rawBody)) {
        res.status(500).json({
          ok: false,
          error:
            'Expected a Buffer body. Mount express.raw({ type: "application/json" }) on this route ' +
            'so the exact bytes survive for signature verification.',
        })
        return
      }

      const result = await handler.handle({ rawBody, headers: req.headers })
      for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value)
      res.status(result.status).json(result.body)
    } catch (cause) {
      // A non-2xx makes the platform retry, which is what we want when our own
      // processing threw rather than the delivery being bad. Prefer express's
      // error pipeline when there is one, and answer directly only when the
      // middleware was invoked without a `next`, so the request never gets two
      // responses.
      if (typeof next === 'function') next(cause)
      else res.status(500).json({ ok: false, error: 'handler_error' })
    }
  }
}

export { WebhookHandler }
export type { HandlerOptions }
