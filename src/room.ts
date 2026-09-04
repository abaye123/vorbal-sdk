import type { EventRouter } from './router.js'
import type { RoomsResource } from './resources.js'
import type {
  MemberVolume,
  RecordingUuid,
  RoomId,
  RoomMember,
  RoomPlaybackVolume,
  RoomStatus,
  SessionUuid,
  VolumeDirection,
} from './types.js'
import type {
  RecordingBecameAvailableEvent,
  RecordingEndedEvent,
  RoomDeletedEvent,
  RoomMemberJoinedEvent,
  RoomMemberLeftEvent,
  RoomPlaybackEndedEvent,
} from './webhooks/events.js'
import { MissingRouterError } from './call.js'

export interface RoomDeps {
  rooms: RoomsResource
  router: EventRouter
}

export interface RoomPlayOptions {
  /** Replay from the beginning each time it finishes. Rooms only. */
  loop?: boolean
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
 * often no correlation id either, so waits here are keyed by room. Membership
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

  /** Current membership and playback state, straight from the platform. */
  status(): Promise<RoomStatus> {
    return this.#deps.rooms.get(this.roomId)
  }

  async members(): Promise<RoomMember[]> {
    const { members } = await this.#deps.rooms.listMembers(this.roomId)
    return members
  }

  /**
   * Adds a session and resolves once it has actually joined.
   *
   * A session already in another room is moved rather than rejected. The
   * platform answers `409 room_full` when the member cap is reached, which is a
   * count cap: waiting will not clear it.
   */
  async add(
    sessionUuid: SessionUuid,
    options: { muted?: boolean; timeoutMs?: number } = {},
  ): Promise<RoomMemberJoinedEvent> {
    const router = this.#router('add')
    const wait = router.waitFor<RoomMemberJoinedEvent>({
      sessionUuid,
      resolveOn: ['room.member.joined'],
      rejectOn: ['session.ended'],
      timeoutMs: options.timeoutMs ?? 30_000,
    })

    try {
      await this.#deps.rooms.addMember(this.roomId, sessionUuid, { muted: options.muted })
    } catch (cause) {
      wait.cancel()
      throw cause
    }
    return wait.promise
  }

  /**
   * Removes a session and resolves once it has left.
   *
   * Since 2026-09-03 `room.member.left` is held until the media layer confirms
   * the departure, so this resolving is a real guarantee that the member is out
   * of the mix rather than an acknowledgement that the removal was booked. It
   * can take correspondingly longer; the `202` from the command still arrives
   * immediately with `status: "leaving"`.
   */
  async remove(sessionUuid: SessionUuid, options: { timeoutMs?: number } = {}): Promise<RoomMemberLeftEvent> {
    const router = this.#router('remove')
    const wait = router.waitFor<RoomMemberLeftEvent>({
      sessionUuid,
      resolveOn: ['room.member.left'],
      timeoutMs: options.timeoutMs ?? 30_000,
    })

    try {
      await this.#deps.rooms.removeMember(this.roomId, sessionUuid)
    } catch (cause) {
      wait.cancel()
      throw cause
    }
    return wait.promise
  }

  /**
   * Plays into the room mix and resolves when playback ends.
   *
   * With `loop` the audio repeats until something stops it, so awaiting would
   * never return; use `startPlaying()` for that case.
   */
  async play(urls: string[], options: RoomPlayOptions = {}): Promise<RoomPlaybackEndedEvent> {
    if (options.loop) {
      throw new TypeError('play(): a looping playback never ends. Use startPlaying() and stop it explicitly.')
    }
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

  /** Starts playback without waiting. The right choice for hold music. */
  async startPlaying(urls: string[], options: { loop?: boolean } = {}): Promise<string> {
    const ack = await this.#deps.rooms.playbackPlay(this.roomId, {
      type: 'files',
      urls,
      loop: Boolean(options.loop),
    })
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

  mute(sessionUuid: SessionUuid): Promise<unknown> {
    return this.#deps.rooms.mute(sessionUuid)
  }

  unmute(sessionUuid: SessionUuid): Promise<unknown> {
    return this.#deps.rooms.unmute(sessionUuid)
  }

  /**
   * 1 to 9, where 5 is unchanged and 1 is quiet rather than silent. Not the
   * same scale as playback volume, whatever the published spec says.
   *
   * `direction` is named relative to the member: `to_member` is how loudly they
   * hear the room, `from_member` is how loudly the room hears them. Those
   * replaced `out` and `in` on 2026-08-30.
   */
  setMemberVolume(
    sessionUuid: SessionUuid,
    volume: MemberVolume,
    direction: VolumeDirection = 'both',
  ): Promise<unknown> {
    return this.#deps.rooms.setMemberVolume(sessionUuid, volume, direction)
  }

  /**
   * Notifies when a member's volume changes, or fails to.
   *
   * Since 2026-08-30 a volume command produces exactly one of the two events,
   * never both, so a listener here sees each request resolved once.
   */
  onVolumeChange(listener: (sessionUuid: SessionUuid, applied: boolean) => void): () => void {
    const router = this.#router('onVolumeChange')
    const offChanged = router.on('room.member.volume_changed', (event) => {
      if (event.roomId === this.roomId) listener(event.sessionUuid, true)
    })
    const offFailed = router.on('room.member.volume_change_failed', (event) => {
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
   */
  async record(options: { timeoutMs?: number } = {}): Promise<RoomRecordingHandle> {
    const router = this.#router('record')
    const available = await router.runCommand<RecordingBecameAvailableEvent>(
      () => this.#deps.rooms.startRecording(this.roomId),
      {
        roomId: this.roomId,
        resolveOn: ['recording.became_available'],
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
        router.runCommand<RecordingEndedEvent>(() => deps.rooms.stopRecording(roomId), {
          roomId,
          resolveOn: ['recording.ended'],
          timeoutMs: 30_000,
        }),
    }
  }

  /**
   * Deletes the room and resolves on confirmation.
   *
   * The delete request is acknowledged immediately; `room.deleted` follows when
   * teardown finishes, or with `reason: "timeout"` if confirmation never comes.
   * The room's slot against the per-app cap frees only once that completes.
   */
  async delete(options: { timeoutMs?: number } = {}): Promise<RoomDeletedEvent> {
    const router = this.#router('delete')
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

  /** Notifies as members start and stop talking. Useful for a speaker indicator. */
  onTalking(listener: (sessionUuid: SessionUuid, talking: boolean) => void): () => void {
    return this.#router('onTalking').on('room.member.voice_activity_changed', (event) => {
      if (event.roomId === this.roomId) listener(event.sessionUuid, event.talking)
    })
  }

  /** Notifies as members join and leave. */
  onMembershipChange(listener: (sessionUuid: SessionUuid, joined: boolean) => void): () => void {
    const router = this.#router('onMembershipChange')
    const offJoin = router.on('room.member.joined', (event) => {
      if (event.roomId === this.roomId) listener(event.sessionUuid, true)
    })
    const offLeave = router.on('room.member.left', (event) => {
      if (event.roomId === this.roomId) listener(event.sessionUuid, false)
    })
    return () => {
      offJoin()
      offLeave()
    }
  }
}
