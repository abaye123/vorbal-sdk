import { randomUUID } from 'node:crypto'
import { VoiceTimeoutError } from './errors.js'
import type { EventOf, VoiceEvent, VoiceEventName } from './webhooks/events.js'
import { eventNameAliases } from './webhooks/events.js'
import { operationIdOf, roomIdOf, sessionUuidOf } from './webhooks/normalise.js'

/**
 * Fans an event received by one instance out to all of them.
 *
 * Needed only when more than one process serves the same webhook URL: the
 * command may be sent by instance A while the load balancer delivers the
 * webhook to instance B, leaving A waiting forever.
 *
 * Durability is deliberately not required. Waits are short, and if the waiting
 * process dies its promise dies with it, so there is nobody left to deliver to.
 * Plain pub/sub is the right shape.
 */
export interface EventTransport {
  publish(event: VoiceEvent): void | Promise<void>
  subscribe(handler: (event: VoiceEvent) => void): void | Promise<void>
  close?(): void | Promise<void>
}

/**
 * Claims a delivery so it is processed exactly once.
 *
 * Unlike the transport this *does* need durability: a redelivery can arrive
 * minutes after the original, and the docs ask for claims to be retained for
 * at least 24 hours.
 *
 * `in_progress` exists so a handler can answer `425 Too Early` when another
 * worker currently holds the same delivery, which is the behaviour the
 * platform documents.
 */
export interface DedupStore {
  claim(
    key: string,
  ): 'claimed' | 'duplicate' | 'in_progress' | Promise<'claimed' | 'duplicate' | 'in_progress'>
  /** Marks a claim complete so it is not retried. */
  complete?(key: string): void | Promise<void>
  /** Releases a claim so delivery can be retried after a failure. */
  release?(key: string): void | Promise<void>
}

/** Single-process deduplication. Adequate until you run more than one instance. */
export class MemoryDedupStore implements DedupStore {
  #seen = new Map<string, number>()
  #ttlMs: number

  constructor(ttlMs = 24 * 60 * 60 * 1000) {
    this.#ttlMs = ttlMs
  }

  claim(key: string): 'claimed' | 'duplicate' {
    const now = Date.now()
    if (this.#seen.size > 5000) {
      for (const [seenKey, at] of this.#seen) {
        if (now - at > this.#ttlMs) this.#seen.delete(seenKey)
      }
    }
    if (this.#seen.has(key)) return 'duplicate'
    this.#seen.set(key, now)
    return 'claimed'
  }

  release(key: string): void {
    this.#seen.delete(key)
  }
}

export interface WaitOptions {
  /** Match events carrying this correlation id. */
  operationId?: string | null
  /** Match events for this session. Used for events that omit a correlation id. */
  sessionUuid?: string | null
  /** Match events for this room. Room lifecycle events carry no session at all. */
  roomId?: string | null
  /**
   * Match events of this recording, and nothing else: it outranks the other
   * keys. Every event of a recording carries the id of the command that
   * *started* it, so a wait for what a stop causes cannot use its own id, and
   * the session is too wide when several recordings run at once.
   */
  recordingUuid?: string | null
  /** Event names that settle the wait successfully. */
  resolveOn: readonly VoiceEventName[]
  /** Event names that settle it as a failure. */
  rejectOn?: readonly VoiceEventName[]
  /** Defaults to 60 seconds. A local timeout does not cancel remote processing. */
  timeoutMs?: number
  /**
   * Cancels the wait from outside, e.g. when the caller that asked for it has
   * gone away or a shutdown has begun.
   *
   * Like the timeout it is local only: aborting stops us listening, it does not
   * stop the platform from carrying the command out.
   */
  signal?: AbortSignal
}

/** Receives every event, used by `onAny`. */
export type Listener = (event: VoiceEvent) => void

interface Waiter {
  id: string
  options: WaitOptions
  settle: (event: VoiceEvent, rejected: boolean) => void
}

/**
 * Correlates commands with the webhooks that report their outcome.
 *
 * The router receives events from your webhook handler and hands them to
 * whoever is waiting. It cannot receive webhooks itself, which is why the
 * wiring between the two is explicit.
 */
export class EventRouter {
  #listeners = new Map<string, Set<Listener>>()
  #waiters = new Set<Waiter>()
  #transport: EventTransport | undefined
  #defaultTimeoutMs: number

  constructor(options: { transport?: EventTransport; defaultTimeoutMs?: number } = {}) {
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000
    if (options.transport) {
      this.#transport = options.transport
      // Events published by any instance, including this one, arrive here.
      void options.transport.subscribe((event) => this.#deliver(event))
    }
  }

  /**
   * Feeds a verified event in.
   *
   * Call this only after the signature and the `aud` claim have been checked
   * and the delivery has been deduplicated. The bundled handler does all three.
   */
  async dispatch(event: VoiceEvent): Promise<void> {
    if (this.#transport) {
      // Let the transport fan out; #deliver runs when it comes back around,
      // so an event is never delivered twice on the publishing instance.
      await this.#transport.publish(event)
      return
    }
    this.#deliver(event)
  }

  /** Subscribes to an event by name, with the payload narrowed to that event. */
  on<N extends VoiceEventName>(name: N, listener: (event: EventOf<N>) => void): () => void {
    return this.#addListener(name, listener as Listener)
  }

  /** Subscribes to every event, including ones the library does not model. */
  onAny(listener: Listener): () => void {
    return this.#addListener('*', listener)
  }

  #addListener(key: string, listener: Listener): () => void {
    let set = this.#listeners.get(key)
    if (!set) {
      set = new Set()
      this.#listeners.set(key, set)
    }
    set.add(listener)
    return () => {
      set.delete(listener)
      if (set.size === 0) this.#listeners.delete(key)
    }
  }

  /**
   * Registers a wait and only then runs the command.
   *
   * This ordering is the whole point. The platform can emit the terminal event
   * before the HTTP response for the command has even been read, so registering
   * afterwards loses the race intermittently, under load, in production.
   *
   * @param send receives the correlation id to attach to the command
   */
  async runCommand<T extends VoiceEvent = VoiceEvent>(
    send: (operationId: string) => Promise<unknown>,
    options: Omit<WaitOptions, 'operationId'> & { operationId?: string },
  ): Promise<T> {
    const operationId = options.operationId ?? randomUUID()
    const wait = this.waitFor<T>({ ...options, operationId })

    try {
      await send(operationId)
    } catch (cause) {
      wait.cancel()
      throw cause
    }
    return wait.promise
  }

  /**
   * Waits for a matching event.
   *
   * Returns the promise alongside a `cancel` so a caller that fails to dispatch
   * its command can tear the wait down instead of leaking it until timeout.
   */
  waitFor<T extends VoiceEvent = VoiceEvent>(
    options: WaitOptions,
  ): { promise: Promise<T>; cancel: () => void } {
    const timeoutMs = options.timeoutMs ?? this.#defaultTimeoutMs
    /**
     * A non-finite timeout makes `setTimeout` fire on the next tick after
     * warning on stderr, so the wait would appear to time out instantly for no
     * visible reason. Failing here names the argument instead.
     */
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError(
        `waitFor: timeoutMs must be a positive number, received ${String(options.timeoutMs)}`,
      )
    }
    const signal = options.signal
    let waiter: Waiter
    let timer: ReturnType<typeof setTimeout>
    let detachSignal = () => {}

    const promise = new Promise<T>((resolve, reject) => {
      const stopWaiting = () => {
        clearTimeout(timer)
        detachSignal()
        this.#waiters.delete(waiter)
      }

      const finish = (event: VoiceEvent, rejected: boolean) => {
        stopWaiting()
        if (rejected) {
          reject(new VoiceCommandFailedError(event))
        } else {
          resolve(event as T)
        }
      }

      waiter = { id: randomUUID(), options, settle: finish }
      this.#waiters.add(waiter)

      timer = setTimeout(() => {
        stopWaiting()
        reject(
          new VoiceTimeoutError(
            `Timed out after ${timeoutMs} ms waiting for ${options.resolveOn.join(' or ')}`,
            { operationId: options.operationId ?? null, waitedMs: timeoutMs },
          ),
        )
      }, timeoutMs)
      // A pending wait should not by itself keep the process alive.
      timer.unref?.()

      if (signal) {
        const startedAt = Date.now()
        // Deliberately the same error as a timeout rather than a new class.
        // Both mean the identical thing to a caller: the wait ended without an
        // outcome, while the command may still be running on the platform, so
        // the recovery is the same and existing `catch` blocks keep working.
        // The message says which one happened.
        const onAbort = () => {
          stopWaiting()
          reject(
            new VoiceTimeoutError(
              `Wait for ${options.resolveOn.join(' or ')} was aborted by its AbortSignal`,
              { operationId: options.operationId ?? null, waitedMs: Date.now() - startedAt },
            ),
          )
        }
        if (signal.aborted) {
          onAbort()
        } else {
          signal.addEventListener('abort', onAbort, { once: true })
          detachSignal = () => signal.removeEventListener('abort', onAbort)
        }
      }
    })

    return {
      promise,
      cancel: () => {
        clearTimeout(timer!)
        detachSignal()
        this.#waiters.delete(waiter!)
      },
    }
  }

  /** Number of waits currently outstanding. Useful in tests and health checks. */
  get pendingWaits(): number {
    return this.#waiters.size
  }

  async close(): Promise<void> {
    this.#waiters.clear()
    this.#listeners.clear()
    await this.#transport?.close?.()
  }

  #deliver(event: VoiceEvent): void {
    /**
     * Both spellings of a renamed event, so that subscribing to one of them is
     * enough.
     *
     * The WebSocket events were renamed from `websocket_relay.*` to
     * `websocket.*` on 2026-08-24, and deliveries are retried, so an event
     * emitted before the rename can still land here today. Matching on the set
     * of aliases rather than on the single literal name means a listener does
     * not have to register both spellings to be safe, and - unlike rewriting
     * the name on the way in - the event a listener receives is still exactly
     * what the platform sent.
     */
    const names = eventNameAliases(event.event) as VoiceEventName[]

    // Settling a waiter removes it, and a listener it wakes may register a new
    // wait. Iterating a snapshot keeps this delivery to the waiters that were
    // already outstanding when it arrived, so the copy is deliberate.
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const waiter of [...this.#waiters]) {
      if (!matches(event, waiter.options)) continue
      const rejectOn = waiter.options.rejectOn ?? []
      const rejected = names.some((name) => rejectOn.includes(name))
      const resolved = names.some((name) => waiter.options.resolveOn.includes(name))
      if (rejected || resolved) waiter.settle(event, rejected)
    }

    for (const name of names) {
      for (const listener of this.#listeners.get(name) ?? []) safely(listener, event)
    }
    for (const listener of this.#listeners.get('*') ?? []) safely(listener, event)
  }
}

/**
 * A wait settled on an event listed in `rejectOn`.
 *
 * The command was accepted and then failed; the event holds the reason.
 */
export class VoiceCommandFailedError extends Error {
  readonly event: VoiceEvent

  constructor(event: VoiceEvent) {
    // `error` is the category and `reason` an optional finer cause, the shape
    // playback.failed took on 2026-11-23. Name both when both are there.
    const { error, reason } = event as { error?: string; reason?: string }
    const detail = error && reason ? `${error} (${reason})` : (error ?? reason ?? event.event)
    super(`Command failed: ${detail}`)
    this.name = 'VoiceCommandFailedError'
    this.event = event
  }
}

/**
 * An event matches a wait when the correlation lines up.
 *
 * A recording id decides alone, see {@link WaitOptions.recordingUuid}. Otherwise
 * the correlation id is preferred. Session is the fallback for events that carry no
 * id at all, such as `session.ended`, or only sometimes, such as `session.established`.
 */
function matches(event: VoiceEvent, options: WaitOptions): boolean {
  if (options.recordingUuid) {
    return (event as { recordingUuid?: string }).recordingUuid === options.recordingUuid
  }
  if (options.operationId) {
    const eventOperation = operationIdOf(event)
    if (eventOperation) return eventOperation === options.operationId
    // Falls through: the event has no id, so try the session instead.
  }
  if (options.sessionUuid) return sameSession(sessionUuidOf(event), options.sessionUuid)
  if (options.roomId) return roomIdOf(event) === options.roomId
  return false
}

/** A bare RFC 4122 v4, with no node prefix in front of it. */
const BARE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Compares two session ids, tolerating a missing node prefix.
 *
 * Session ids normally look like `tB0vs-5f5218ea-f018-...`: a node prefix, a
 * hyphen, then a UUID. Observed on 2026-08-21: when a session ends through the
 * platform's own error path - `hangup_cause: failed`, `hangup_by: system` - the
 * event carries the **bare UUID** with the prefix stripped, while every normal
 * ending carries the full id. It was 11 out of 11 across three days of captured
 * traffic, so it is the behaviour rather than a glitch.
 *
 * Matching strictly would therefore drop exactly the events that report a
 * failure, and the caller would see a command accepted and then nothing at all
 * until their wait timed out. That is the worst possible failure mode here, so
 * a bare UUID is matched against the tail of a prefixed one.
 *
 * The direction is deliberately not symmetric in spirit: only a bare id is
 * allowed to match a prefixed one, never two different prefixes against each
 * other, so two sessions on different nodes can never be conflated. A v4 UUID
 * collision is the only way this can go wrong, and that is not a real risk.
 */
function sameSession(eventUuid: string | null | undefined, waitedFor: string): boolean {
  if (!eventUuid) return false
  if (eventUuid === waitedFor) return true

  if (BARE_UUID.test(eventUuid) && !BARE_UUID.test(waitedFor)) {
    return waitedFor.endsWith(`-${eventUuid}`)
  }
  if (BARE_UUID.test(waitedFor) && !BARE_UUID.test(eventUuid)) {
    return eventUuid.endsWith(`-${waitedFor}`)
  }
  return false
}

function safely(listener: Listener, event: VoiceEvent): void {
  try {
    const result = listener(event) as unknown
    if (result instanceof Promise) result.catch(() => {})
  } catch {
    // One bad listener must not stop the others or the waiters.
  }
}
