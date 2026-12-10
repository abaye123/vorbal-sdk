import type { EventRouter } from './router.js'
import type {
  DtmfResource,
  PlaybackResource,
  RecordingResource,
  RelayResource,
  SessionsResource,
} from './resources.js'
import type {
  CollectOptions,
  DtmfKey,
  CollectStatus,
  DtmfSequenceItem,
  PlaybackSource,
  RecordingOptions,
  RecordingUuid,
  RejectReason,
  RelayOptions,
  SessionRecording,
  SessionUuid,
} from './types.js'
import type {
  DigitsCollectedEvent,
  PlaybackStoppedEvent,
  RecordingBecameAvailableEvent,
  RecordingEndedEvent,
  SessionEstablishedEvent,
  SessionEndedEvent,
} from './webhooks/events.js'

export interface CallDeps {
  sessions: SessionsResource
  playback: PlaybackResource
  dtmf: DtmfResource
  recording: RecordingResource
  relay: RelayResource
  router: EventRouter
}

/** Thrown when an awaiting method is used without a router wired up. */
export class MissingRouterError extends Error {
  constructor(method: string) {
    super(
      `call.${method}() waits for a webhook, which requires an EventRouter.\n` +
        'Create one, pass it to VoiceClient, and feed your webhook endpoint into it:\n' +
        '  const events = new EventRouter()\n' +
        '  const voice  = new VoiceClient({ appUuid, apiKey, events })\n' +
        "  app.post('/webhooks/voice', expressWebhooks({ appUuid, router: events }))\n" +
        'Without that wiring the promise would never settle.',
    )
    this.name = 'MissingRouterError'
  }
}

export interface GatherOptions extends CollectOptions {
  /**
   * How many extra attempts to make when the outcome is not a success.
   * The platform never retries on its own; this is the loop it expects the
   * client to own.
   */
  retries?: number
  /** Which outcomes justify another attempt. Defaults to invalid and no input. */
  retryOn?: readonly CollectStatus[]
  /** Played before the retry prompt when the input failed validation. */
  onInvalid?: string[]
  /** Played before the retry prompt when nothing was pressed. */
  onNoInput?: string[]
  /** Played once the outcome is final and successful. */
  onSuccess?: string[]
  /** Overall budget for the whole loop, retries included. Defaults to 120 s. */
  timeoutMs?: number
}

export interface GatherResult {
  status: CollectStatus
  digits: string
  terminator: string
  /** 1 for the first attempt. */
  attempts: number
  event: DigitsCollectedEvent
}

/**
 * A recording in progress, with the URLs the platform reported.
 *
 * Since 2026-08-30 stop, mask and unmask are addressed to one recording rather
 * than to the session, so every one of them needs a `recordingUuid`. This
 * handle exists so that nobody has to carry it: it closes over both ids at the
 * moment the recording starts, which is the only moment where they are
 * guaranteed to belong together. A session can hold more than one recording, so
 * a session-scoped `stop()` would now be ambiguous even if the platform still
 * offered one.
 *
 * The id is still exposed, because a recording outlives the process that
 * started it: store `recordingUuid` and you can stop it from anywhere through
 * `voice.recording.stop(sessionUuid, recordingUuid)`.
 */
export interface RecordingHandle {
  recordingUuid: RecordingUuid
  /**
   * The whole recording so far. Fetchable while recording continues.
   *
   * Called `pullUrl` until 2026-08-29, when the platform renamed the field to
   * `media_url` with no compatibility alias.
   */
  mediaUrl: string
  /** A live tail that joins at the current position. */
  liveUrl: string | undefined
  expiresAt: string
  /** Stops the recording and resolves once `recording.ended` arrives. */
  stop(): Promise<RecordingEndedEvent>
  /** Pauses writing without ending the recording. */
  mask(): Promise<void>
  unmask(): Promise<void>
}

/**
 * One call, with every operation awaiting its real outcome.
 *
 * Each method registers its wait before dispatching the command, because the
 * platform can emit the terminal event before the command's HTTP response has
 * been read.
 */
export class Call {
  readonly sessionUuid: SessionUuid
  #deps: CallDeps

  constructor(sessionUuid: SessionUuid, deps: CallDeps) {
    this.sessionUuid = sessionUuid
    this.#deps = deps
  }

  #router(method: string): EventRouter {
    if (!this.#deps.router) throw new MissingRouterError(method)
    return this.#deps.router
  }

  /**
   * Answers, resolving once `session.established` confirms a real SIP 200 OK.
   *
   * That event replaced `session.answered` on 2026-11-05. Until 0.5.0 this
   * waited for the old name, which the platform stopped sending, so every
   * answer timed out.
   */
  async answer(options: { timeoutMs?: number } = {}): Promise<SessionEstablishedEvent> {
    const router = this.#router('answer')
    return router.runCommand<SessionEstablishedEvent>(
      (operationId) => this.#deps.sessions.answer(this.sessionUuid, { operationId }),
      {
        sessionUuid: this.sessionUuid,
        resolveOn: ['session.established'],
        rejectOn: ['session.ended'],
        timeoutMs: options.timeoutMs ?? 45_000,
      },
    )
  }

  /**
   * Refuses an inbound call without answering it, resolving on `session.ended`.
   *
   * Deliberately not folded into `hangup()` with an optional reason, because
   * the two are different acts: answering and hanging up connects the call and
   * bills the caller for it, while rejecting maps `reason` onto a SIP response
   * so their carrier gives them a busy tone or an unobtainable number, and no
   * call is ever connected. Only valid before answer.
   */
  async reject(reason: RejectReason, options: { timeoutMs?: number } = {}): Promise<SessionEndedEvent> {
    const router = this.#router('reject')
    return router.runCommand<SessionEndedEvent>(
      (operationId) => this.#deps.sessions.reject(this.sessionUuid, reason, { operationId }),
      {
        sessionUuid: this.sessionUuid,
        resolveOn: ['session.ended'],
        timeoutMs: options.timeoutMs ?? 30_000,
      },
    )
  }

  /**
   * Gives up on an outbound call that is still ringing, resolving on
   * `session.ended`. The counterpart to {@link reject}.
   */
  async cancel(options: { timeoutMs?: number } = {}): Promise<SessionEndedEvent> {
    const router = this.#router('cancel')
    return router.runCommand<SessionEndedEvent>(
      (operationId) => this.#deps.sessions.cancel(this.sessionUuid, { operationId }),
      {
        sessionUuid: this.sessionUuid,
        resolveOn: ['session.ended'],
        timeoutMs: options.timeoutMs ?? 30_000,
      },
    )
  }

  /**
   * Plays audio and resolves when it stops.
   *
   * There is no need to stop a previous playback first; a new one replaces it.
   * Unreachable files fail synchronously here rather than as an event.
   */
  async play(
    source: PlaybackSource | string[],
    options: { timeoutMs?: number } = {},
  ): Promise<PlaybackStoppedEvent> {
    const router = this.#router('play')
    const resolved: PlaybackSource = Array.isArray(source) ? { type: 'files', urls: source } : source

    return router.runCommand<PlaybackStoppedEvent>(
      (operationId) => this.#deps.playback.play(this.sessionUuid, resolved, { operationId }),
      {
        resolveOn: ['playback.stopped'],
        rejectOn: ['playback.failed'],
        timeoutMs: options.timeoutMs ?? 300_000,
      },
    )
  }

  /** Starts playback without waiting for it to finish. */
  async startPlaying(source: PlaybackSource | string[]): Promise<string> {
    const resolved: PlaybackSource = Array.isArray(source) ? { type: 'files', urls: source } : source
    const ack = await this.#deps.playback.play(this.sessionUuid, resolved)
    return ack.operationUuid
  }

  stopPlaying(): Promise<unknown> {
    return this.#deps.playback.stop(this.sessionUuid)
  }

  /**
   * Collects digits, retrying according to the outcome.
   *
   * The retry prompt is prepended to the next round's prompt rather than played
   * separately: a separate playback would be replaced the moment the next
   * collect starts, so the caller would never hear it.
   */
  async gather(options: GatherOptions = {}): Promise<GatherResult> {
    const router = this.#router('gather')
    const retries = options.retries ?? 0
    const retryOn = options.retryOn ?? (['invalid', 'no_input', 'partial_then_timeout'] as const)
    const deadline = Date.now() + (options.timeoutMs ?? 120_000)

    const { retries: _r, retryOn: _ro, onInvalid, onNoInput, onSuccess, timeoutMs: _t, ...collect } = options
    let attempt = 0
    let lastEvent: DigitsCollectedEvent | undefined
    let extraPrompt: string[] = []

    while (attempt <= retries) {
      attempt += 1
      const remaining = deadline - Date.now()
      if (remaining <= 0) break

      const promptFiles = [...extraPrompt, ...(collect.promptFiles ?? [])]
      const event = await router.runCommand<DigitsCollectedEvent>(
        (operationId) =>
          this.#deps.dtmf.collect(
            this.sessionUuid,
            { ...collect, ...(promptFiles.length ? { promptFiles } : {}) },
            { operationId },
          ),
        { resolveOn: ['digits.collected'], rejectOn: ['session.ended'], timeoutMs: remaining },
      )
      lastEvent = event

      if (!retryOn.includes(event.status) || attempt > retries) break

      extraPrompt = event.status === 'no_input' ? (onNoInput ?? []) : (onInvalid ?? [])
    }

    if (!lastEvent) {
      throw new Error('gather(): the collection produced no result before the deadline')
    }
    if (lastEvent.status === 'success' && onSuccess?.length) {
      await this.play(onSuccess).catch(() => {})
    }

    return {
      status: lastEvent.status,
      digits: lastEvent.digits,
      terminator: lastEvent.terminator,
      attempts: attempt,
      event: lastEvent,
    }
  }

  /**
   * Sends keypresses to the far end, for navigating another system's menu.
   *
   * A string is expanded into one key action per character, so `"1234"` and the
   * equivalent array behave identically. Use the array form when you need
   * per-key durations or waits between presses.
   */
  async sendDigits(sequence: DtmfSequenceItem[] | string): Promise<void> {
    const items: DtmfSequenceItem[] = Array.isArray(sequence)
      ? sequence
      : [...sequence].map((digit) => ({ type: 'key', digit: digit as DtmfKey }))
    await this.#deps.dtmf.send(this.sessionUuid, items)
  }

  /**
   * Starts recording and resolves once the platform confirms the audio is
   * reaching durable storage, which is when the URLs become usable.
   */
  async record(options: RecordingOptions = {}, wait: { timeoutMs?: number } = {}): Promise<RecordingHandle> {
    const router = this.#router('record')
    const available = await router.runCommand<RecordingBecameAvailableEvent>(
      (operationId) => this.#deps.recording.start(this.sessionUuid, options, { operationId }),
      {
        resolveOn: ['recording.became_available'],
        rejectOn: ['recording.failed', 'session.ended'],
        timeoutMs: wait.timeoutMs ?? 30_000,
      },
    )

    const sessionUuid = this.sessionUuid
    const deps = this.#deps
    // The event is the source of the id rather than the start acknowledgement,
    // because it is the one that has already been correlated to this command.
    // `pullUrl` is the pre-2026-08-29 spelling and is only ever present on a
    // delivery that predates the rename.
    const recordingUuid = available.recordingUuid
    return {
      recordingUuid,
      mediaUrl: available.mediaUrl ?? available.pullUrl!,
      liveUrl: available.liveUrl,
      expiresAt: available.expiresAt,
      stop: () =>
        router.runCommand<RecordingEndedEvent>(
          (operationId) => deps.recording.stop(sessionUuid, recordingUuid, { operationId }),
          {
            recordingUuid,
            resolveOn: ['recording.ended'],
            rejectOn: ['recording.failed'],
            timeoutMs: 30_000,
          },
        ),
      mask: async () => {
        await deps.recording.mask(sessionUuid, recordingUuid)
      },
      unmask: async () => {
        await deps.recording.unmask(sessionUuid, recordingUuid)
      },
    }
  }

  /**
   * The recordings this call has active or stopping. A finished one is not
   * listed: keep the URL that `stop()` resolves with.
   */
  recordings(): Promise<SessionRecording[]> {
    return this.#deps.recording.list(this.sessionUuid)
  }

  /**
   * Attaches a WebSocket relay.
   *
   * While one is attached you cannot play a file into this session. To do both,
   * put the call and a standalone WebSocket session in a room and use room
   * playback.
   *
   * The underlying route was withdrawn from the deployment without notice and
   * throws {@link VoiceRouteNotFoundError} as of 2026-08-25. See
   * {@link RelayResource}.
   */
  async attachRelay(options: RelayOptions): Promise<string> {
    const ack = await this.#deps.relay.create(this.sessionUuid, options)
    return ack.operationUuid
  }

  detachRelay(): Promise<unknown> {
    return this.#deps.relay.delete(this.sessionUuid)
  }

  /** Hangs up and resolves on the terminal `session.ended`. */
  async hangup(options: { timeoutMs?: number } = {}): Promise<SessionEndedEvent> {
    const router = this.#router('hangup')
    return router.runCommand<SessionEndedEvent>(
      (operationId) => this.#deps.sessions.hangup(this.sessionUuid, { operationId }),
      {
        sessionUuid: this.sessionUuid,
        resolveOn: ['session.ended'],
        timeoutMs: options.timeoutMs ?? 30_000,
      },
    )
  }

  /**
   * Resolves when the call ends, however it ends.
   *
   * Takes an options object like every other method here rather than a bare
   * number, so that reaching for the shape you already used elsewhere is not
   * quietly wrong.
   */
  waitForEnd(options: { timeoutMs?: number } = {}): Promise<SessionEndedEvent> {
    const router = this.#router('waitForEnd')
    return router.waitFor<SessionEndedEvent>({
      sessionUuid: this.sessionUuid,
      resolveOn: ['session.ended'],
      timeoutMs: options.timeoutMs ?? 3_600_000,
    }).promise
  }

  /** Notifies on each key press, independently of any collection. */
  onDigit(listener: (digit: string) => void): () => void {
    return this.#router('onDigit').on('dtmf.received', (event) => {
      if (event.sessionUuid === this.sessionUuid) listener(event.digit)
    })
  }
}
