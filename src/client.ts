import { Call, type CallDeps } from './call.js'
import { Room, type RoomDeps } from './room.js'
import { Transport, type TransportOptions } from './http.js'
import {
  AppResource,
  DtmfResource,
  MessagesResource,
  FilesResource,
  ClientTokensResource,
  PaymentsResource,
  PlaybackResource,
  RecordingResource,
  RelayResource,
  RoomsResource,
  SessionsResource,
  WebhookConfigResource,
} from './resources.js'
import { EventRouter } from './router.js'
import type { SessionSummary, SessionUuid } from './types.js'

export interface VoiceClientOptions extends TransportOptions {
  /**
   * Correlation hub for the awaiting API.
   *
   * Required for anything on `call()` that waits for an outcome, because those
   * outcomes arrive as webhooks. Feed your webhook endpoint into the same
   * router, otherwise the promises never settle.
   */
  events?: EventRouter
}

/**
 * Entry point.
 *
 * ```ts
 * const voice = new VoiceClient({ appUuid, apiKey })
 * await voice.sessions.answer(uuid)                 // one HTTP call
 *
 * const events = new EventRouter()
 * const voice  = new VoiceClient({ appUuid, apiKey, events })
 * await voice.call(uuid).answer()                   // waits for session.established
 * ```
 */
export class VoiceClient {
  readonly transport: Transport
  readonly sessions: SessionsResource
  readonly playback: PlaybackResource
  readonly dtmf: DtmfResource
  readonly recording: RecordingResource
  readonly rooms: RoomsResource
  readonly relay: RelayResource
  readonly messages: MessagesResource
  readonly files: FilesResource
  readonly clientTokens: ClientTokensResource
  readonly payments: PaymentsResource
  /**
   * The application's own configuration: webhook URL, blocked events, the
   * numbers it may dial from and be reached on, and its room limits.
   */
  readonly app: AppResource
  /**
   * @deprecated The platform replaced the webhook-specific routes with the
   * application-configuration ones on 2026-08-27. This is `app` under its old
   * name and will be removed; use {@link VoiceClient.app}.
   */
  readonly webhookConfig: WebhookConfigResource
  readonly events: EventRouter | undefined

  constructor(options: VoiceClientOptions) {
    this.transport = new Transport(options)
    this.sessions = new SessionsResource(this.transport)
    this.playback = new PlaybackResource(this.transport)
    this.dtmf = new DtmfResource(this.transport)
    this.recording = new RecordingResource(this.transport)
    this.rooms = new RoomsResource(this.transport)
    this.relay = new RelayResource(this.transport)
    this.messages = new MessagesResource(this.transport)
    this.files = new FilesResource(this.transport)
    this.clientTokens = new ClientTokensResource(this.transport)
    this.payments = new PaymentsResource(this.transport)
    this.app = new AppResource(this.transport)
    this.webhookConfig = this.app
    this.events = options.events
  }

  /** A handle for one room, with the awaiting API. */
  room(roomId: string): Room {
    return new Room(roomId, { rooms: this.rooms, router: this.events as RoomDeps['router'] })
  }

  /** A handle for one call, with the awaiting API. */
  call(sessionUuid: SessionUuid): Call {
    return new Call(sessionUuid, {
      sessions: this.sessions,
      playback: this.playback,
      dtmf: this.dtmf,
      recording: this.recording,
      relay: this.relay,
      router: this.events as CallDeps['router'],
    })
  }

  /**
   * Lists the calls the platform still considers live.
   *
   * Pending waits do not survive a process restart, but control over a call
   * does: a session UUID is all you need to keep commanding it. The docs also
   * ask you to reconcile through the API after any outage longer than the
   * five-minute webhook delivery window, rather than assuming every event
   * arrived while you were down.
   */
  async reconcile(): Promise<SessionSummary[]> {
    const active: SessionSummary[] = []
    for (const state of ['established', 'reconnecting', 'ringing', 'early_media', 'connecting'] as const) {
      const { sessions } = await this.sessions.list({ state })
      active.push(...sessions)
    }
    return active
  }

  /**
   * Releases what the client holds so the process can exit.
   *
   * Only the router owns anything long-lived: listeners, outstanding waits and,
   * when one is configured, a transport with an open subscription. The HTTP
   * side is stateless between requests and needs no teardown. Pending waits are
   * dropped rather than settled, because after `close()` nothing will ever feed
   * them an event.
   */
  async close(): Promise<void> {
    await this.events?.close()
  }
}
