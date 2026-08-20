import type { DedupStore, EventTransport } from '../router.js'
import type { VoiceEvent } from '../webhooks/events.js'

/**
 * The subset of `redis` v4+ this adapter uses.
 *
 * Typed structurally rather than importing the package, so `redis` stays an
 * optional peer dependency and nothing is pulled in for single-instance users.
 */
export interface RedisLike {
  publish(channel: string, message: string): Promise<number> | number
  subscribe(channel: string, listener: (message: string) => void): Promise<void> | void
  unsubscribe?(channel: string): Promise<void> | void
  set(
    key: string,
    value: string,
    options?: { NX?: boolean; PX?: number; EX?: number },
  ): Promise<string | null> | string | null
  get(key: string): Promise<string | null> | string | null
  del(key: string): Promise<number> | number
  duplicate?(): RedisLike
  connect?(): Promise<void>
}

export interface RedisTransportOptions {
  /** A connected client. Publishing and subscribing need separate connections. */
  client: RedisLike
  /**
   * Connection used for subscribing. Redis puts a subscribed connection into a
   * mode where it cannot issue other commands, so it must not be the same one.
   * Defaults to `client.duplicate()` when available.
   */
  subscriber?: RedisLike
  /** Defaults to `voice:events`. */
  channel?: string
}

/**
 * Fans events out across instances over Redis pub/sub.
 *
 * Needed only when several processes serve the same webhook URL: the command
 * may be issued by one instance while the delivery lands on another.
 *
 * Pub/sub is deliberate. Waits are short lived and tied to a process, so a
 * durable queue would add cost without adding value: if the waiting process is
 * gone, there is nobody left to deliver to.
 */
export class RedisEventTransport implements EventTransport {
  #client: RedisLike
  #subscriber: RedisLike
  #channel: string
  #subscribed = false

  constructor(options: RedisTransportOptions) {
    this.#client = options.client
    this.#channel = options.channel ?? 'voice:events'
    const subscriber = options.subscriber ?? options.client.duplicate?.()
    if (!subscriber) {
      throw new TypeError(
        'RedisEventTransport needs a second connection for subscribing. ' +
          'Pass `subscriber`, or use a client that supports duplicate().',
      )
    }
    this.#subscriber = subscriber
  }

  async publish(event: VoiceEvent): Promise<void> {
    await this.#client.publish(this.#channel, JSON.stringify(event))
  }

  async subscribe(handler: (event: VoiceEvent) => void): Promise<void> {
    if (this.#subscribed) return
    this.#subscribed = true
    await this.#subscriber.connect?.().catch(() => {
      // Already connected, which is the common case.
    })
    await this.#subscriber.subscribe(this.#channel, (message) => {
      try {
        handler(JSON.parse(message) as VoiceEvent)
      } catch {
        // A malformed message must not take the subscriber down.
      }
    })
  }

  async close(): Promise<void> {
    if (!this.#subscribed) return
    this.#subscribed = false
    await this.#subscriber.unsubscribe?.(this.#channel)
  }
}

export interface RedisDedupOptions {
  client: RedisLike
  /** Key prefix. Defaults to `voice:dedup:`. */
  prefix?: string
  /** How long a completed claim is remembered. The docs ask for 24 hours. */
  ttlSeconds?: number
  /**
   * How long an in-progress claim is held before another worker may take over.
   * Should exceed your slowest handler. Defaults to 60 seconds.
   */
  leaseSeconds?: number
}

/**
 * Claims each delivery exactly once, across instances and across restarts.
 *
 * This is the piece that genuinely needs durability: a redelivery can arrive
 * minutes after the original, long after the process that saw it first has
 * gone.
 *
 * A claim starts as a lease. While it is held, another worker receiving the
 * same delivery is told `in_progress`, which the handler turns into the
 * documented `425 Too Early` rather than processing it twice. On completion
 * the lease is replaced by a long-lived marker.
 */
export class RedisDedupStore implements DedupStore {
  #client: RedisLike
  #prefix: string
  #ttlSeconds: number
  #leaseSeconds: number

  constructor(options: RedisDedupOptions) {
    this.#client = options.client
    this.#prefix = options.prefix ?? 'voice:dedup:'
    this.#ttlSeconds = options.ttlSeconds ?? 24 * 60 * 60
    this.#leaseSeconds = options.leaseSeconds ?? 60
  }

  async claim(key: string): Promise<'claimed' | 'duplicate' | 'in_progress'> {
    const fullKey = this.#prefix + key
    // SET NX is atomic, so exactly one worker can win the race.
    const won = await this.#client.set(fullKey, 'pending', { NX: true, EX: this.#leaseSeconds })
    if (won) return 'claimed'

    const current = await this.#client.get(fullKey)
    return current === 'done' ? 'duplicate' : 'in_progress'
  }

  async complete(key: string): Promise<void> {
    await this.#client.set(this.#prefix + key, 'done', { EX: this.#ttlSeconds })
  }

  async release(key: string): Promise<void> {
    await this.#client.del(this.#prefix + key)
  }
}
