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
  type PostOptions,
} from './transport.js'

/** Use `friction` for something that works but got in the way, such as an unclear error. */
export type TicketType = 'question' | 'bug' | 'feature_request' | 'friction'

/** Who the ticket is waiting for, or `closed`. */
export type TicketStatus = 'waiting_for_support' | 'waiting_for_customer' | 'closed'

export type TicketImpact = 'blocked' | 'worked_around' | 'minor'

export interface TicketAuthor {
  kind: 'user' | 'key' | 'organization' | 'vorbal_staff'
  /** `usr_...`, `ak_...` or `org_...`. Null for Vorbal staff. */
  id: string | null
  label: string
}

export interface Ticket {
  id: string
  organization: string
  type: TicketType
  status: TicketStatus
  subject: string
  openedBy: TicketAuthor
  createdAt: string
  /** When it last got a message or was closed. */
  updatedAt: string
  impact: TicketImpact | null
  task: string | null
  expected: string | null
  actual: string | null
  /** The `support_id` of the failed request the ticket is about. */
  supportId: string | null
  /** The AI agent that opened it. */
  agent: string | null
  userAgent: string | null
}

export interface TicketMessage {
  /** Which side wrote it. */
  from: 'customer' | 'support'
  author: TicketAuthor
  text: string
  createdAt: string
}

export interface CreateTicketOptions {
  type: TicketType
  /** One line, 1 to 128 characters. */
  subject: string
  /** The details, as plain text. Leave out keys, passwords and other secrets. */
  message: string
  impact?: TicketImpact
  /** What you were trying to do. */
  task?: string
  /** What you expected to happen. */
  expected?: string
  /** What happened instead. */
  actual?: string
  /**
   * The `support_id` of the failed request the ticket is about: the
   * `supportId` of the error, which every Management API error carries.
   */
  supportId?: string
  /**
   * When an AI agent opens the ticket, its name, such as `claude-code`. The
   * platform asks an agent to set this and to tell its user the ticket's id.
   */
  agent?: string
}

export interface ListTicketsOptions extends PageOptions, CallOptions {
  status?: TicketStatus
}

/**
 * Support tickets, added on 2026-11-29.
 *
 * Any credential with access to the organization can open one, a key limited
 * to some apps included, with no permission at all; whoever opened a ticket
 * can always read, reply to and close it while they have access. Tickets
 * opened by others need `tickets:read` and `tickets:write`.
 */
export class TicketsResource {
  constructor(
    private readonly t: ManagementTransport,
    private readonly organization: string,
  ) {}

  /** Newest first. Without `tickets:read`, only the tickets the caller opened. */
  async list(options?: ListTicketsOptions): Promise<Page<Ticket>> {
    const raw = await this.t.request<any>('GET', orgPath(this.organization, '/tickets'), {
      ...options,
      query: { ...pageQuery(options), status: options?.status },
    })
    return toPage(raw, 'tickets', toTicket)
  }

  /** Every ticket, page after page. */
  listAll(options?: ListTicketsOptions): AsyncGenerator<Ticket, void, undefined> {
    return paginate((pageToken) => this.list({ ...options, pageToken }), options?.pageToken)
  }

  /** Opens a ticket with Vorbal support. */
  async create(options: CreateTicketOptions, request?: PostOptions): Promise<Ticket> {
    const raw = await this.t.request<any>('POST', orgPath(this.organization, '/tickets'), {
      ...request,
      body: {
        type: options.type,
        subject: options.subject,
        message: options.message,
        impact: options.impact,
        task: options.task,
        expected: options.expected,
        actual: options.actual,
        support_id: options.supportId,
        agent: options.agent,
      },
    })
    return toTicket(raw)
  }

  async get(ticket: string, options?: CallOptions): Promise<Ticket> {
    return toTicket(
      await this.t.request<any>('GET', orgPath(this.organization, `/tickets/${segment(ticket)}`), options),
    )
  }

  /**
   * Closes the ticket. Closing a closed ticket changes nothing, and a new
   * message from the customer reopens it.
   */
  async close(ticket: string, request?: PostOptions): Promise<void> {
    await this.t.request('POST', orgPath(this.organization, `/tickets/${segment(ticket)}:close`), request)
  }

  /** Oldest first; the first is the one the ticket was opened with. */
  async listMessages(ticket: string, options?: PageOptions & CallOptions): Promise<Page<TicketMessage>> {
    const raw = await this.t.request<any>(
      'GET',
      orgPath(this.organization, `/tickets/${segment(ticket)}/messages`),
      {
        ...options,
        query: pageQuery(options),
      },
    )
    return toPage(raw, 'messages', toMessage)
  }

  /** Every message of a ticket, page after page. */
  listAllMessages(
    ticket: string,
    options?: PageOptions & CallOptions,
  ): AsyncGenerator<TicketMessage, void, undefined> {
    return paginate((pageToken) => this.listMessages(ticket, { ...options, pageToken }), options?.pageToken)
  }

  /** Adds a message, after which the ticket waits for the other side. */
  async reply(ticket: string, text: string, request?: PostOptions): Promise<TicketMessage> {
    const raw = await this.t.request<any>(
      'POST',
      orgPath(this.organization, `/tickets/${segment(ticket)}/messages`),
      { ...request, body: { text } },
    )
    return toMessage(raw)
  }
}

function toAuthor(raw: any): TicketAuthor {
  return { kind: raw?.kind, id: raw?.id ?? null, label: raw?.label ?? '' }
}

function toTicket(raw: any): Ticket {
  return {
    id: raw.id,
    organization: raw.organization,
    type: raw.type,
    status: raw.status,
    subject: raw.subject,
    openedBy: toAuthor(raw.opened_by),
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    impact: raw.impact ?? null,
    task: raw.task ?? null,
    expected: raw.expected ?? null,
    actual: raw.actual ?? null,
    supportId: raw.support_id ?? null,
    agent: raw.agent ?? null,
    userAgent: raw.user_agent ?? null,
  }
}

function toMessage(raw: any): TicketMessage {
  return { from: raw.from, author: toAuthor(raw.author), text: raw.text, createdAt: raw.created_at }
}
