import type { EventRouter } from './router.js'
import type { RoomsResource } from './resources.js'
import type {
  ParticipantVolume,
  RecordingUuid,
  RoomAudience,
  RoomId,
  RoomParticipant,
  RoomPlaybackVolume,
  RoomStatus,
  SessionUuid,
  VolumeDirection,
} from './types.js'
import type {
  RoomParticipantAudienceChangedEvent,
  RoomParticipantAudienceChangeFailedEvent,
  RecordingBecameAvailableEvent,
  RecordingEndedEvent,
  RoomDeletedEvent,
  RoomParticipantJoinedEvent,
  RoomParticipantLeftEvent,
  RoomPlaybackEndedEvent,
} from './webhooks/events.js'
import { MissingRouterError } from './call.js'
import { assertNoLoop } from './resources.js'

export interface RoomDeps {
  rooms: RoomsResource
  router: EventRouter
}

export interface RoomPlayOptions {
  /** Only valid with exactly one file. */
  offsetMs?: number
  timeoutMs?: number
}

/** A room recording in progress. */
export interface RoomRecordingHandle {
  recordingUuid: RecordingUuid
  /** Renamed from `pullUrl` on 2026-08-29, when the wire field became `media_url`. */
  mediaUrl: string
  expiresAt: string
  stop(): Promise<RecordingEndedEvent>
}

/**
 * One room, with each operation awaiting the event that confirms it.
 *
 * Correlation differs from a call: room lifecycle events carry no session and
 * often no correlation id either, so waits here are keyed by room. Participation
 * events do carry a session, which is what `add()` and `remove()` match on.
 */
export class Room {
  readonly roomId: RoomId
  #deps: RoomDeps

  constructor(roomId: RoomId, deps: RoomDeps) {
    this.roomId = roomId
    this.#deps = deps
  }

  #router(method: string): EventRouter {
    if (!this.#deps.router) throw new MissingRouterError(`room().${method}`)
    return this.#deps.router
  }

  /** Current participants and playback state, straight from the platform. */
  status(): Promise<RoomStatus> {
    return this.#deps.rooms.get(this.roomId)
  }

  async participants(): Promise<RoomParticipant[]> {
    const { participants } = await this.#deps.rooms.listParticipants(this.roomId)
    return participants
  }

  /** @deprecated Renamed on 2026-09-07. Use {@link Room.participants}. */
  members(): Promise<RoomParticipant[]> {
    return this.participants()
  }

  /**
   * Adds a session and resolves once it has actually joined.
   *
   * A session already in another room is moved rather than rejected. The
   * platform answers `409 room_full` when the participant cap is reached, which is a
   * count cap: waiting will not clear it.
   *
   * `audience` chooses who hears them; `muted` is its deprecated spelling.
   */
  async add(
    sessionUuid: SessionUuid,
    options: { audience?: RoomAudience; muted?: boolean; timeoutMs?: number } = {},
  ): Promise<RoomParticipantJoinedEvent> {
    const router = this.#router('add')
    const wait = router.waitFor<RoomParticipantJoinedEvent>({
      sessionUuid,
      resolveOn: ['room.participant.joined'],
      rejectOn: ['session.ended'],
      timeoutMs: options.timeoutMs ?? 30_000,
    })

    try {
      const { audience, muted } = options
      await this.#deps.rooms.addParticipant(this.roomId, sessionUuid, {
        ...(audience ? { audience } : {}),
        ...(muted !== undefined ? { muted } : {}),
      })
    } catch (cause) {
      wait.cancel()
      throw cause
    }
    return wait.promise
  }

  /**
   * Removes a session and resolves once it has left.
   *
   * Since 2026-09-03 `room.participant.left` is held until the media layer
   * confirms the departure, so this resolving is a real guarantee that they are
   * out
   * of the mix rather than an acknowledgement that the removal was booked. It
   * can take correspondingly longer; the `202` from the command still arrives
   * immediately with `status: "in_progress"`, which was `"leaving"` until
   * 2026-11-04.
   */
  async remove(
    sessionUuid: SessionUuid,
    options: { timeoutMs?: number } = {},
  ): Promise<RoomParticipantLeftEvent> {
    const router = this.#router('remove')
    const wait = router.waitFor<RoomParticipantLeftEvent>({
      sessionUuid,
      resolveOn: ['room.participant.left'],
      timeoutMs: options.timeoutMs ?? 30_000,
    })

    try {
      await this.#deps.rooms.removeParticipant(this.roomId, sessionUuid)
    } catch (cause) {
      wait.cancel()
      throw cause
    }
    return wait.promise
  }

  /**
   * Plays into the room mix and resolves when playback ends.
   *
   * Each call plays once; see {@link RoomsResource.playbackPlay} for repeating.
   */
  async play(urls: string[], options: RoomPlayOptions = {}): Promise<RoomPlaybackEndedEvent> {
    assertNoLoop(options)
    const router = this.#router('play')
    return router.runCommand<RoomPlaybackEndedEvent>(
      (operationId) =>
        this.#deps.rooms.playbackPlay(
          this.roomId,
          { type: 'files', urls, ...(options.offsetMs !== undefined ? { offsetMs: options.offsetMs } : {}) },
          { operationId },
        ),
      {
        roomId: this.roomId,
        resolveOn: ['room.playback.ended'],
        rejectOn: ['room.playback.failed'],
        timeoutMs: options.timeoutMs ?? 300_000,
      },
    )
  }

  /** Starts playback without waiting. Plays once, like {@link Room.play}. */
  async startPlaying(urls: string[], options: object = {}): Promise<string> {
    assertNoLoop(options)
    const ack = await this.#deps.rooms.playbackPlay(this.roomId, { type: 'files', urls })
    return ack.operationUuid
  }

  stopPlaying(): Promise<unknown> {
    return this.#deps.rooms.playbackStop(this.roomId)
  }

  pausePlaying(): Promise<unknown> {
    return this.#deps.rooms.playbackPause(this.roomId)
  }

  resumePlaying(): Promise<unknown> {
    return this.#deps.rooms.playbackResume(this.roomId)
  }

  /**
   * 0 to 200, where 100 is unchanged. Not the same scale as member volume.
   *
   * A room that has just been created reports `playbackVolume: 0` rather than
   * the 100 the scale calls unchanged, so set this explicitly if the first
   * playback has to be audible.
   */
  setPlaybackVolume(volume: RoomPlaybackVolume): Promise<unknown> {
    return this.#deps.rooms.setPlaybackVolume(this.roomId, volume)
  }

  /**
   * Choose who hears a participant. Resolves on admission, not on effect: a
   * request for the audience already in effect emits no event at all, so a
   * wait here could only time out. Use {@link Room.onAudienceChange} to follow
   * the outcome.
   */
  setAudience(sessionUuid: SessionUuid, audience: RoomAudience): Promise<{ roomId: RoomId; status: string }> {
    return this.#deps.rooms.setAudience(sessionUuid, audience)
  }

  /**
   * Let only `recipients` hear a participant, for example a supervisor coaching
   * an agent while the customer stays on the call. Each recipient may carry a
   * `volume` from 1 to 9 for how loudly it hears the whisper. End the whisper
   * with `setAudience(uuid, {type: 'everyone'})`.
   */
  whisper(
    sessionUuid: SessionUuid,
    recipients: Array<SessionUuid | { uuid: SessionUuid; volume?: ParticipantVolume }>,
  ): Promise<{ roomId: RoomId; status: string }> {
    const participants = recipients.map((r) => (typeof r === 'string' ? { uuid: r } : r))
    return this.setAudience(sessionUuid, { type: 'participants', participants })
  }

  /** @deprecated The platform replaced muting with audiences on 2026-11-04. Use {@link Room.setAudience} with `nobody`. */
  mute(sessionUuid: SessionUuid): Promise<unknown> {
    return this.#deps.rooms.mute(sessionUuid)
  }

  /** @deprecated Use {@link Room.setAudience} with `everyone`. */
  unmute(sessionUuid: SessionUuid): Promise<unknown> {
    return this.#deps.rooms.unmute(sessionUuid)
  }

  /**
   * Notifies when a participant's audience takes effect, or a whisper fails.
   * On failure `audience` is the one actually in effect, and the participant is
   * never left audible to the whole room because of it.
   */
  onAudienceChange(
    listener: (
      sessionUuid: SessionUuid,
      audience: RoomAudience,
      failure?: { reason: string; failedParticipants: SessionUuid[] },
    ) => void,
  ): () => void {
    const router = this.#router('onAudienceChange')
    const offChanged = router.on(
      'room.participant.audience_changed',
      (event: RoomParticipantAudienceChangedEvent) => {
        if (event.roomId === this.roomId) listener(event.sessionUuid, event.audience)
      },
    )
    const offFailed = router.on(
      'room.participant.audience_change_failed',
      (event: RoomParticipantAudienceChangeFailedEvent) => {
        if (event.roomId === this.roomId) {
          listener(event.sessionUuid, event.audience, {
            reason: event.reason,
            failedParticipants: event.failedParticipants ?? [],
          })
        }
      },
    )
    return () => {
      offChanged()
      offFailed()
    }
  }

  /**
   * 1 to 9, where 5 is unchanged and 1 is quiet rather than silent. Not the
   * same scale as playback volume, whatever the published spec says.
   *
   * `direction` is named relative to the participant: `to_participant` is how
   * loudly they hear the room, `from_participant` is how loudly the room hears
   * them. Those replaced `to_member`/`from_member` on 2026-09-07, which had
   * themselves replaced `out`/`in` eight days earlier.
   */
  setParticipantVolume(
    sessionUuid: SessionUuid,
    volume: ParticipantVolume,
    direction: VolumeDirection = 'both',
  ): Promise<unknown> {
    return this.#deps.rooms.setParticipantVolume(sessionUuid, volume, direction)
  }

  /** @deprecated Renamed on 2026-09-07. Use {@link Room.setParticipantVolume}. */
  setMemberVolume(
    sessionUuid: SessionUuid,
    volume: ParticipantVolume,
    direction: VolumeDirection = 'both',
  ): Promise<unknown> {
    return this.setParticipantVolume(sessionUuid, volume, direction)
  }

  /**
   * Notifies when a participant's volume changes, or fails to.
   *
   * Since 2026-08-30 a volume command produces exactly one of the two events,
   * never both, so a listener here sees each request resolved once.
   */
  onVolumeChange(listener: (sessionUuid: SessionUuid, applied: boolean) => void): () => void {
    const router = this.#router('onVolumeChange')
    const offChanged = router.on('room.participant.volume_changed', (event) => {
      if (event.roomId === this.roomId) listener(event.sessionUuid, true)
    })
    const offFailed = router.on('room.participant.volume_change_failed', (event) => {
      if (event.roomId === this.roomId) listener(event.sessionUuid, false)
    })
    return () => {
      offChanged()
      offFailed()
    }
  }

  /**
   * Records the room mix, resolving once the audio is confirmed to be reaching
   * storage. A room recording keeps running while the room is empty.
   *
   * Rejects on `recording.failed`, which a room recording has emitted since
   * 2026-11-11 when the platform cannot confirm it within about ten seconds.
   * Before that the room emitted nothing and this waited out its timeout.
   */
  async record(options: { timeoutMs?: number } = {}): Promise<RoomRecordingHandle> {
    const router = this.#router('record')
    const available = await router.runCommand<RecordingBecameAvailableEvent>(
      (operationId) => this.#deps.rooms.startRecording(this.roomId, { operationId }),
      {
        roomId: this.roomId,
        resolveOn: ['recording.became_available'],
        rejectOn: ['recording.failed'],
        timeoutMs: options.timeoutMs ?? 30_000,
      },
    )

    const roomId = this.roomId
    const deps = this.#deps
    return {
      recordingUuid: available.recordingUuid,
      // `pullUrl` only appears on a delivery emitted before the 2026-08-29 rename.
      mediaUrl: available.mediaUrl ?? available.pullUrl!,
      expiresAt: available.expiresAt,
      stop: () =>
        router.runCommand<RecordingEndedEvent>(
          (operationId) => deps.rooms.stopRecording(roomId, { operationId }),
          {
            recordingUuid: available.recordingUuid,
            resolveOn: ['recording.ended'],
            rejectOn: ['recording.failed'],
            timeoutMs: 30_000,
          },
        ),
    }
  }

  /**
   * Deletes the room and resolves on confirmation.
   *
   * The delete request is acknowledged immediately; `room.deleted` follows when
   * teardown finishes, or with `reason: "timeout"` if confirmation never comes.
   * The room's slot against the per-app cap frees only once that completes.
   *
   * Since 2026-11-04 the room must be empty: otherwise this rejects with
   * `VoiceRoomNotEmptyError` and the room is untouched. Pass
   * `evictParticipants` to remove everyone first and wait for each to leave.
   */
  async delete(options: { timeoutMs?: number; evictParticipants?: boolean } = {}): Promise<RoomDeletedEvent> {
    const router = this.#router('delete')
    if (options.evictParticipants) {
      const participants = await this.participants()
      await Promise.all(participants.map((p) => this.remove(p.uuid, { timeoutMs: options.timeoutMs })))
    }
    const wait = router.waitFor<RoomDeletedEvent>({
      roomId: this.roomId,
      resolveOn: ['room.deleted'],
      timeoutMs: options.timeoutMs ?? 30_000,
    })

    try {
      await this.#deps.rooms.delete(this.roomId)
    } catch (cause) {
      wait.cancel()
      throw cause
    }
    return wait.promise
  }

  /** Notifies as participants start and stop talking. Useful for a speaker indicator. */
  onTalking(listener: (sessionUuid: SessionUuid, talking: boolean) => void): () => void {
    return this.#router('onTalking').on('room.participant.voice_activity_changed', (event) => {
      if (event.roomId === this.roomId) listener(event.sessionUuid, event.talking)
    })
  }

  /** Notifies as participants join and leave. */
  onParticipationChange(listener: (sessionUuid: SessionUuid, joined: boolean) => void): () => void {
    const router = this.#router('onParticipationChange')
    const offJoin = router.on('room.participant.joined', (event) => {
      if (event.roomId === this.roomId) listener(event.sessionUuid, true)
    })
    const offLeave = router.on('room.participant.left', (event) => {
      if (event.roomId === this.roomId) listener(event.sessionUuid, false)
    })
    return () => {
      offJoin()
      offLeave()
    }
  }

  /** @deprecated Renamed on 2026-09-07. Use {@link Room.onParticipationChange}. */
  onMembershipChange(listener: (sessionUuid: SessionUuid, joined: boolean) => void): () => void {
    return this.onParticipationChange(listener)
  }
}
