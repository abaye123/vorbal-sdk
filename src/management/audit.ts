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

/**
 * Who acted. A person or key from above the caller's organization appears as
 * the parent `organization` or as `vorbal_staff`; `system` marks changes
 * Vorbal makes on its own, such as an expired invitation (since 2026-11-18).
 */
export type AuditActorKind = 'user' | 'key' | 'organization' | 'vorbal_staff' | 'system' | (string & {})

/**
 * Where the request came from. `mcp` was added on 2026-11-29, after the
 * first three, and the platform asks clients that handle every value to
 * expect more.
 */
export type AuditInterface = 'console' | 'cli' | 'mcp' | 'api' | (string & {})

export interface AuditEvent {
  id: string
  /**
   * What was done, such as `key.create`, `member.remove`, `user.login` or
   * `view`. An open vocabulary that grows with almost every release:
   * `ticket.*` and `limit.*` (2026-11-29), `sender_id.add`/`remove`
   * (2026-11-28) and `user.login` (2026-11-24) among the recent ones.
   */
  action: string
  actor: {
    kind: AuditActorKind
    /** `usr_...`, `ak_...` or `org_...`. Null for Vorbal staff and the system. */
    id: string | null
    /** An email, a key's name with its display prefix, the parent's name, or a fixed description. */
    label: string
  }
  /** Such as `organizations/org_.../keys/ak_...`. For a refused request, the one it addressed. */
  resource: string
  /** Names of the fields that changed. Values, and secrets in particular, are never recorded. */
  changedFields: string[]
  /**
   * `failed` for a change someone with access tried and that was refused or
   * failed (since 2026-11-24). Requests rejected earlier, for invalid input or
   * credentials, are not recorded. Filter on this to see only changes made.
   */
  outcome: 'success' | 'failed'
  occurredAt: string
  /** Present only when the actor is named. */
  interface: AuditInterface | null
  /** Present only when the actor is named. */
  sourceIp: string | null
  /** Present only when the actor is named. */
  userAgent: string | null
}

export interface ListAuditEventsOptions extends PageOptions, CallOptions {
  /** Only events by this person (`usr_...`), key (`ak_...`) or parent organization (`org_...`). */
  actor?: string
  /** Only events with this action, such as `key.create`. `view` lists reads. */
  action?: string
  /** Also list reads (`action: view`), which are kept for 18 months. */
  includeReads?: boolean
  /** Only events at or after this time, RFC 3339. */
  startTime?: string
  /** Only events before this time, RFC 3339. */
  endTime?: string
}

/**
 * The organization's audit log, newest first. Requires `audit:read`.
 *
 * Every change is recorded, and events cannot be changed or deleted; all but
 * reads are kept indefinitely, and a deleted organization's events stay
 * readable by its parent. A read repeated by the same caller within five
 * minutes is recorded once. Sign-ins can appear up to a minute late.
 */
export class AuditEventsResource {
  constructor(
    private readonly t: ManagementTransport,
    private readonly organization: string,
  ) {}

  async list(options?: ListAuditEventsOptions): Promise<Page<AuditEvent>> {
    const raw = await this.t.request<any>('GET', orgPath(this.organization, '/audit-events'), {
      ...options,
      query: {
        ...pageQuery(options),
        actor: options?.actor,
        action: options?.action,
        include_reads: options?.includeReads,
        start_time: options?.startTime,
        end_time: options?.endTime,
      },
    })
    return toPage(raw, 'events', toAuditEvent)
  }

  /** Every matching event, page after page. */
  listAll(options?: ListAuditEventsOptions): AsyncGenerator<AuditEvent, void, undefined> {
    return paginate((pageToken) => this.list({ ...options, pageToken }), options?.pageToken)
  }

  async get(event: string, options?: CallOptions): Promise<AuditEvent> {
    const raw = await this.t.request<any>(
      'GET',
      orgPath(this.organization, `/audit-events/${segment(event)}`),
      options,
    )
    return toAuditEvent(raw)
  }
}

function toAuditEvent(raw: any): AuditEvent {
  return {
    id: raw.id,
    action: raw.action,
    actor: { kind: raw.actor?.kind, id: raw.actor?.id ?? null, label: raw.actor?.label ?? '' },
    resource: raw.resource,
    changedFields: raw.changed_fields ?? [],
    outcome: raw.outcome,
    occurredAt: raw.occurred_at,
    interface: raw.interface ?? null,
    sourceIp: raw.source_ip ?? null,
    userAgent: raw.user_agent ?? null,
  }
}
