import {
  orgPath,
  pageQuery,
  paginate,
  segment,
  toPage,
  type CallOptions,
  type ManagementTransport,
  type Page,
  type PageOptions,
} from './transport.js'

// ------------------------------------------------------------------- types

/** One monthly allowance. */
export interface UsageMeter {
  /** Consumed so far this month. */
  used: number
  /**
   * The part of `used` that counts toward `limit`; lower than `used` if Vorbal
   * reset the count this month. Use this to show what is left. Since 2026-11-29.
   */
  counted: number
  /** Monthly limit. Zero means no limit. */
  limit: number
}

/** One app's consumption in the current month, Asia/Jerusalem calendar. */
export interface AppUsage {
  app: string
  periodStartsAt: string
  periodEndsAt: string
  /**
   * Minutes of connected calls, weighted by what each session connected to.
   * Outbound phone calls stopped counting here on 2026-11-30; they use
   * outbound minutes only.
   */
  callMinutes: UsageMeter
  dialAttempts: UsageMeter
  /** Text message units sent. Faxes use none since 2026-12-05. */
  smsUnits: UsageMeter
  /** Faxes sent this month. Received faxes are not counted. */
  faxes: { used: number }
}

/** Why a usage record does not count toward billing. */
export type NotBillableReason = 'platform_failure' | 'incomplete_evidence'

/** A period for the usage reports: at most 366 days, RFC 3339. */
export interface UsagePeriod {
  /** Inclusive. */
  startTime: string
  /** Exclusive. */
  endTime: string
}

export interface SessionUsageRecord {
  sessionUuid: string
  /** `websocket` for a standalone WebSocket session. */
  direction: 'inbound' | 'outbound' | 'websocket'
  /** What the session connected to. */
  leg: 'phone' | 'webrtc' | 'sip' | 'websocket'
  outcome: 'answered' | 'no_answer' | 'busy' | 'canceled' | 'failed'
  /** Calling number. Null for WebSocket sessions and when unknown. */
  from: string | null
  /** Called number. Null for WebSocket sessions and when unknown. */
  to: string | null
  createdAt: string
  answeredAt: string | null
  endedAt: string
  setupMs: number
  /** Null when never answered. */
  connectedMs: number | null
  durationMs: number
  /**
   * What counted toward the monthly minutes: an inbound phone call in full,
   * an outbound one not at all (since 2026-11-30), and 0.75 of it for webrtc,
   * sip and websocket. Null when never answered.
   */
  usageMs: number | null
  /** Whether it counts toward billing. Not a price. */
  billable: boolean
  notBillableReason: NotBillableReason | null
}

export interface RoomUsageRecord {
  room: string
  sessionUuid: string
  /** Clipped to the period. */
  joinedAt: string
  /** Clipped to the period. */
  leftAt: string
  participantMs: number
  billable: boolean
  notBillableReason: NotBillableReason | null
}

export interface RecordingUsageRecord {
  recording: string
  /** The session or room that was recorded. */
  owner: string
  /** Clipped to the period. */
  startedAt: string
  /** Clipped to the period. */
  endedAt: string
  durationMs: number
  /** Null when it ended outside the period or the length is unknown. */
  mediaMs: number | null
  /** Null when it ended outside the period or the size is unknown. */
  sizeBytes: number | null
  billable: boolean
  notBillableReason: NotBillableReason | null
}

export interface CallTotals {
  /** Calls that started in the period. */
  attempts: number
  /** Of those, calls never answered. */
  unanswered: number
  setupMs: number
  connectedMs: number
  durationMs: number
}

export interface UsageTotals {
  /** Counted toward the monthly minutes, within the period. */
  usageMs: number
  /** Telephone network only; browser and SIP calls are apart since 2026-11-18. */
  phoneCalls: CallTotals
  webrtcCalls: CallTotals
  sipCalls: CallTotals
  websocketSessions: { attempts: number; setupMs: number; connectedMs: number; durationMs: number }
  rooms: { joins: number; occupiedMs: number; participantMs: number }
  recordings: {
    started: number
    durationMs: number
    mediaMs: number
    /** Recordings whose length is unknown; `mediaMs` leaves them out. */
    mediaUnmeasured: number
    sizeBytes: number
    /** Recordings whose size is unknown; `sizeBytes` leaves them out. */
    sizeUnmeasured: number
  }
}

export interface UsageSummary {
  app: string
  /** Complete measurements with a normal outcome. Durations, not prices. */
  billable: UsageTotals
  /** Excluded because of a platform failure or an incomplete measurement. */
  notBillable: UsageTotals
}

export type PerformanceRange = '24h' | '7d' | '30d'

export interface OperationPerformance {
  /** The Voice API operation, by its operation ID. */
  operation: string
  requests: number
  /** Null when it cannot be measured. */
  p50Ms: number | null
  /** Null when it cannot be measured. */
  p95Ms: number | null
  /** Share of 4xx answers, 0 to 1. */
  clientErrorRatio: number
  /** Share of 5xx answers, 0 to 1. */
  serverErrorRatio: number
}

export interface AppPerformance {
  range: PerformanceRange
  /** The most requested first. */
  operations: OperationPerformance[]
}

/** A {@link UsagePeriod} with paging. */
export type UsagePeriodOptions = UsagePeriod & PageOptions & CallOptions

// --------------------------------------------------------------- resources

/**
 * Usage and performance. Every operation requires `usage:read`, and a key
 * limited to some apps sees only those apps.
 *
 * Two kinds of report: {@link listCurrent} measures the current month against
 * its limits, while the period reports (2026-11-18) measure any window of up
 * to 366 days. Period usage is recorded after each session, room membership or
 * recording ends; it usually appears within a minute but can be hours late, so
 * a recent period can still grow.
 */
export class UsageResource {
  constructor(
    private readonly t: ManagementTransport,
    private readonly organization: string,
  ) {}

  /** Each app's consumption and limits in the current month. */
  async listCurrent(options?: { app?: string } & PageOptions & CallOptions): Promise<Page<AppUsage>> {
    const raw = await this.t.request<any>('GET', orgPath(this.organization, '/usage'), {
      ...options,
      query: { ...pageQuery(options), app: options?.app },
    })
    return toPage(raw, 'usage', toAppUsage)
  }

  /** Every app's current-month usage, page after page. */
  listAllCurrent(
    options?: { app?: string } & PageOptions & CallOptions,
  ): AsyncGenerator<AppUsage, void, undefined> {
    return paginate((pageToken) => this.listCurrent({ ...options, pageToken }), options?.pageToken)
  }

  /**
   * Each app's measured usage in a period, including apps without any.
   * Durations are clipped to the period; a call counts as an attempt in the
   * period it started.
   */
  async listSummaries(options: UsagePeriodOptions & { app?: string }): Promise<Page<UsageSummary>> {
    const raw = await this.t.request<any>('GET', orgPath(this.organization, '/usage/summaries'), {
      ...options,
      query: { ...periodQuery(options), app: options.app },
    })
    return toPage(raw, 'summaries', toSummary)
  }

  /** Every summary, page after page. */
  listAllSummaries(
    options: UsagePeriodOptions & { app?: string },
  ): AsyncGenerator<UsageSummary, void, undefined> {
    return paginate((pageToken) => this.listSummaries({ ...options, pageToken }), options.pageToken)
  }

  /** The app's sessions that overlapped the period, newest first. */
  async listSessions(app: string, options: UsagePeriodOptions): Promise<Page<SessionUsageRecord>> {
    const raw = await this.t.request<any>('GET', this.#appPath(app, '/usage/sessions'), {
      ...options,
      query: periodQuery(options),
    })
    return toPage(raw, 'sessions', toSessionRecord)
  }

  /** Every session record, page after page. */
  listAllSessions(
    app: string,
    options: UsagePeriodOptions,
  ): AsyncGenerator<SessionUsageRecord, void, undefined> {
    return paginate((pageToken) => this.listSessions(app, { ...options, pageToken }), options.pageToken)
  }

  /** Each time a session was in one of the app's rooms during the period, newest first. */
  async listRooms(app: string, options: UsagePeriodOptions): Promise<Page<RoomUsageRecord>> {
    const raw = await this.t.request<any>('GET', this.#appPath(app, '/usage/rooms'), {
      ...options,
      query: periodQuery(options),
    })
    return toPage(raw, 'rooms', toRoomRecord)
  }

  /** Every room record, page after page. */
  listAllRooms(app: string, options: UsagePeriodOptions): AsyncGenerator<RoomUsageRecord, void, undefined> {
    return paginate((pageToken) => this.listRooms(app, { ...options, pageToken }), options.pageToken)
  }

  /** The app's recordings that overlapped the period, newest first. */
  async listRecordings(app: string, options: UsagePeriodOptions): Promise<Page<RecordingUsageRecord>> {
    const raw = await this.t.request<any>('GET', this.#appPath(app, '/usage/recordings'), {
      ...options,
      query: periodQuery(options),
    })
    return toPage(raw, 'recordings', toRecordingRecord)
  }

  /** Every recording record, page after page. */
  listAllRecordings(
    app: string,
    options: UsagePeriodOptions,
  ): AsyncGenerator<RecordingUsageRecord, void, undefined> {
    return paginate((pageToken) => this.listRecordings(app, { ...options, pageToken }), options.pageToken)
  }

  /**
   * Voice API response times of one app (2026-11-20): for each operation it
   * called in the range, the request count, the median and 95th percentile
   * measured at the server, network excluded, and the share of 4xx and 5xx.
   * Requests that fail authentication are not counted. Answers `503` while
   * performance data is unavailable.
   */
  async getPerformance(
    app: string,
    options?: { range?: PerformanceRange } & CallOptions,
  ): Promise<AppPerformance> {
    const raw = await this.t.request<any>('GET', this.#appPath(app, '/performance'), {
      ...options,
      query: { range: options?.range },
    })
    return {
      range: raw.range,
      operations: (raw.operations ?? []).map((o: any): OperationPerformance => ({
        operation: o.operation,
        requests: o.requests,
        p50Ms: o.p50_ms ?? null,
        p95Ms: o.p95_ms ?? null,
        clientErrorRatio: o.client_error_ratio,
        serverErrorRatio: o.server_error_ratio,
      })),
    }
  }

  #appPath(app: string, suffix: string): string {
    return orgPath(this.organization, `/apps/${segment(app)}${suffix}`)
  }
}

function periodQuery(options: UsagePeriodOptions): Record<string, string | number | undefined> {
  return { start_time: options.startTime, end_time: options.endTime, ...pageQuery(options) }
}

// ----------------------------------------------------------------- mapping

function toMeter(raw: any): UsageMeter {
  return { used: raw?.used ?? 0, counted: raw?.counted ?? raw?.used ?? 0, limit: raw?.limit ?? 0 }
}

function toAppUsage(raw: any): AppUsage {
  return {
    app: raw.app,
    periodStartsAt: raw.period_starts_at,
    periodEndsAt: raw.period_ends_at,
    callMinutes: toMeter(raw.call_minutes),
    dialAttempts: toMeter(raw.dial_attempts),
    smsUnits: toMeter(raw.sms_units),
    faxes: { used: raw.faxes?.used ?? 0 },
  }
}

function toSessionRecord(raw: any): SessionUsageRecord {
  return {
    sessionUuid: raw.session_uuid,
    direction: raw.direction,
    leg: raw.leg,
    outcome: raw.outcome,
    from: raw.from ?? null,
    to: raw.to ?? null,
    createdAt: raw.created_at,
    answeredAt: raw.answered_at ?? null,
    endedAt: raw.ended_at,
    setupMs: raw.setup_ms,
    connectedMs: raw.connected_ms ?? null,
    durationMs: raw.duration_ms,
    usageMs: raw.usage_ms ?? null,
    billable: Boolean(raw.billable),
    notBillableReason: raw.not_billable_reason ?? null,
  }
}

function toRoomRecord(raw: any): RoomUsageRecord {
  return {
    room: raw.room,
    sessionUuid: raw.session_uuid,
    joinedAt: raw.joined_at,
    leftAt: raw.left_at,
    participantMs: raw.participant_ms,
    billable: Boolean(raw.billable),
    notBillableReason: raw.not_billable_reason ?? null,
  }
}

function toRecordingRecord(raw: any): RecordingUsageRecord {
  return {
    recording: raw.recording,
    owner: raw.owner,
    startedAt: raw.started_at,
    endedAt: raw.ended_at,
    durationMs: raw.duration_ms,
    mediaMs: raw.media_ms ?? null,
    sizeBytes: raw.size_bytes ?? null,
    billable: Boolean(raw.billable),
    notBillableReason: raw.not_billable_reason ?? null,
  }
}

function toCalls(raw: any): CallTotals {
  return {
    attempts: raw?.attempts ?? 0,
    unanswered: raw?.unanswered ?? 0,
    setupMs: raw?.setup_ms ?? 0,
    connectedMs: raw?.connected_ms ?? 0,
    durationMs: raw?.duration_ms ?? 0,
  }
}

function toTotals(raw: any): UsageTotals {
  const ws = raw?.websocket_sessions
  const rooms = raw?.rooms
  const rec = raw?.recordings
  return {
    usageMs: raw?.usage_ms ?? 0,
    phoneCalls: toCalls(raw?.phone_calls),
    webrtcCalls: toCalls(raw?.webrtc_calls),
    sipCalls: toCalls(raw?.sip_calls),
    websocketSessions: {
      attempts: ws?.attempts ?? 0,
      setupMs: ws?.setup_ms ?? 0,
      connectedMs: ws?.connected_ms ?? 0,
      durationMs: ws?.duration_ms ?? 0,
    },
    rooms: {
      joins: rooms?.joins ?? 0,
      occupiedMs: rooms?.occupied_ms ?? 0,
      participantMs: rooms?.participant_ms ?? 0,
    },
    recordings: {
      started: rec?.started ?? 0,
      durationMs: rec?.duration_ms ?? 0,
      mediaMs: rec?.media_ms ?? 0,
      mediaUnmeasured: rec?.media_unmeasured ?? 0,
      sizeBytes: rec?.size_bytes ?? 0,
      sizeUnmeasured: rec?.size_unmeasured ?? 0,
    },
  }
}

function toSummary(raw: any): UsageSummary {
  return { app: raw.app, billable: toTotals(raw.billable), notBillable: toTotals(raw.not_billable) }
}
