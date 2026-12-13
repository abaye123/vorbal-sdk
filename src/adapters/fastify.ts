import { WebhookHandler, type HandlerOptions } from '../webhooks/handler.js'

export interface FastifyWebhooksOptions extends HandlerOptions {
  /** Defaults to `/webhooks/voice`. */
  path?: string
  /**
   * Register a content type parser that keeps the raw bytes.
   *
   * On by default. Turn it off only if your application already installs one,
   * and make sure it exposes the untouched bytes as `request.rawBody`.
   */
  registerParser?: boolean
}

/**
 * Fastify plugin.
 *
 * ```ts
 * import { fastifyWebhooks } from '@abaye123/vorbal-sdk/fastify'
 *
 * await app.register(fastifyWebhooks, { appUuid, router: events })
 * ```
 *
 * Signatures cover the exact bytes received, so the plugin installs a parser
 * that keeps them on `request.rawBody` while still giving the rest of the
 * application a parsed body. Verification runs against the bytes; nothing
 * downstream has to change.
 */
export async function fastifyWebhooks(fastify: any, options: FastifyWebhooksOptions): Promise<void> {
  const handler = new WebhookHandler(options)
  const path = options.path ?? '/webhooks/voice'

  if (options.registerParser !== false) {
    fastify.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (request: any, body: Buffer, done: (err: Error | null, result?: unknown) => void) => {
        request.rawBody = body
        if (!body || body.length === 0) {
          done(null, undefined)
          return
        }
        try {
          done(null, JSON.parse(body.toString('utf8')))
        } catch (cause) {
          const error = cause as Error & { statusCode?: number }
          error.statusCode = 400
          done(error)
        }
      },
    )
  }

  fastify.addHook('onReady', async () => {
    await handler.prepare().catch(() => {
      // Retried lazily on the first delivery.
    })
  })

  fastify.post(path, async (request: any, reply: any) => {
    const rawBody: Buffer | undefined = request.rawBody
    if (!Buffer.isBuffer(rawBody)) {
      return reply.code(500).send({
        ok: false,
        error:
          'request.rawBody is missing. Let this plugin register its parser, or provide the raw bytes yourself.',
      })
    }

    const result = await handler.handle({ rawBody, headers: request.headers })
    for (const [name, value] of Object.entries(result.headers ?? {})) reply.header(name, value)
    return reply.code(result.status).send(result.body)
  })
}

// Marks the plugin as safe to register at the root scope, so the content type
// parser it installs is visible to the route it registers.
;(fastifyWebhooks as unknown as { [key: symbol]: boolean })[Symbol.for('skip-override')] = true

export { WebhookHandler }
export type { HandlerOptions }
