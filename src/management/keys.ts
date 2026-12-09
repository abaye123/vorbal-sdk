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

// ------------------------------------------------------------------- types

/**
 * What a key may do, as listed on the permissions page on 2026-12-09.
 *
 * - `voice_api`, `sms` and `fax` are data-plane permissions. They replaced
 *   `calls` on 2026-11-12 (`fax` came on 2026-11-18): `voice_api` covers the
 *   Voice API except SMS and fax, `sms` only SMS, `fax` only fax. A key needs
 *   at least one of them to work on application endpoints.
 * - Every resource has its own `:read` since 2026-11-18; a `GET` without it
 *   answers `403`. Grant the read permission of everything a key reads.
 * - `tickets:read` and `tickets:write` came on 2026-11-29 and cover tickets
 *   others opened. A key can assign only roles whose permissions it holds, so
 *   a key that should assign Developer or above needs both.
 * - `sender_ids:write` exists but only Vorbal grants it.
 *
 * Widened with `string` because the list has grown on 2026-11-12, 2026-11-18
 * and 2026-11-29.
 * A key's permissions cannot exceed those of the credential creating it.
 */
export type Permission =
  | 'voice_api'
  | 'sms'
  | 'fax'
  | 'apps:read'
  | 'apps:write'
  | 'sender_ids:read'
  | 'numbers:read'
  | 'numbers:write'
  | 'keys:read'
  | 'keys:write'
  | 'usage:read'
  | 'members:read'
  | 'members:write'
  | 'audit:read'
  | 'organization:read'
  | 'organization:write'
  | 'plans:read'
  | 'billing:read'
  | 'billing:write'
  | 'tickets:read'
  | 'tickets:write'
  | (string & {})

/**
 * Where a key applies: organization ids (`org_...`) and app ids (`app_...`)
 * among those the owning organization reaches, which are itself, its child
 * organizations and their apps. Replaced the `apps` limit on 2026-11-12.
 *
 * - An organization entry covers itself, its children and all their apps; an
 *   app entry covers only that app, even in a child organization.
 * - `null` covers everything the owner reaches, including what is created
 *   later, except that data-plane access (`voice_api`, `sms`, `fax`) stays on
 *   the owner's own apps.
 * - An empty list is refused with `400 invalid_request`; the type requires at
 *   least one id. It only ever comes back from the platform, when everything a
 *   key listed was deleted, and then means the key applies to **nothing**.
 */
export type KeyScope = readonly [string, ...string[]]

export interface ApiKey {
  /** `ak_...` */
  id: string
  name: string
  /** The first characters of the value, to recognise it. Not enough to use it. */
  displayPrefix: string
  permissions: Permission[]
  /** See {@link KeyScope}. An empty array here means the key applies to nothing. */
  scope: string[] | null
  /** The person (`usr_...`) or key (`ak_...`) that created it. */
  createdBy: string
  createdAt: string
  /** Null for a key that never expires. From this time on the key answers `401`. */
  expiresAt: string | null
  /** Null if never rotated. */
  rotatedAt: string | null
}

/** A key as returned by create and rotate, the only two places its value appears. */
export interface ApiKeyWithSecret extends ApiKey {
  /**
   * The key value, `sk_...`. Shown only in this response: store it now.
   *
   * Null when the platform replayed an earlier result for the same
   * `Idempotency-Key`, which it documents as returning the key **without** its
   * secret. That happens when the transport retries a create or rotate whose
   * first answer was lost; the key exists, but its value is gone, so rotate it
   * to get a new one.
   */
  secret: string | null
}

export interface CreateKeyOptions {
  /** 1 to 64 characters in any language, without control characters or line breaks. Trimmed. */
  name: string
  permissions: Permission[]
  /** Omit or null for everything the organization reaches. See {@link KeyScope}. */
  scope?: KeyScope | null
  /**
   * RFC 3339, in the future and at most three years away. Omit or null for a
   * key that never expires. A key that expires cannot create one that outlives
   * it.
   */
  expiresAt?: string | null
}

/** A JSON Merge Patch. Takes effect before the response returns. */
export interface UpdateKeyPatch {
  name?: string
  /** Replaces the permissions. */
  permissions?: Permission[]
  /** Replaces the scope; null widens it to everything. See {@link KeyScope}. */
  scope?: KeyScope | null
  /** Null makes the key never expire. */
  expiresAt?: string | null
}

export interface ListKeysOptions extends PageOptions, CallOptions {
  /** Only keys created by this person (`usr_...`) or key (`ak_...`). */
  createdBy?: string
}

// --------------------------------------------------------------- resources

/**
 * The organization's API keys.
 *
 * A key belongs to one organization and is listed, updated, rotated and
 * revoked only there, even when its scope names a child.
 */
export class KeysResource {
  constructor(
    private readonly t: ManagementTransport,
    private readonly organization: string,
  ) {}

  /**
   * The keys this organization owns, including those that apply to its
   * children. Requires `keys:read`. A key limited to some apps sees only keys
   * whose scope is made of those apps.
   */
  async list(options?: ListKeysOptions): Promise<Page<ApiKey>> {
    const raw = await this.t.request<any>('GET', orgPath(this.organization, '/keys'), {
      ...options,
      query: { ...pageQuery(options), created_by: options?.createdBy },
    })
    return toPage(raw, 'keys', toKey)
  }

  /** Every key, page after page. */
  listAll(options?: ListKeysOptions): AsyncGenerator<ApiKey, void, undefined> {
    return paginate((pageToken) => this.list({ ...options, pageToken }), options?.pageToken)
  }

  /**
   * Creates a key and returns its value, once. Requires `keys:write`.
   *
   * An empty `scope` is refused here as well as by the platform, because it
   * reads like "nothing" and is easy to send by accident from a filtered list.
   */
  async create(options: CreateKeyOptions, request?: PostOptions): Promise<ApiKeyWithSecret> {
    assertScope(options.scope)
    const raw = await this.t.request<any>('POST', orgPath(this.organization, '/keys'), {
      ...request,
      body: {
        name: options.name,
        permissions: options.permissions,
        scope: options.scope,
        expires_at: options.expiresAt,
      },
    })
    return toKeyWithSecret(raw)
  }

  /** Requires `keys:read`. */
  async get(key: string, options?: CallOptions): Promise<ApiKey> {
    return toKey(
      await this.t.request<any>('GET', orgPath(this.organization, `/keys/${segment(key)}`), options),
    )
  }

  /**
   * Changes the name, permissions, scope or expiry. Requires `keys:write`, and
   * the result must lie within the credential's own permissions and scope.
   */
  async update(key: string, patch: UpdateKeyPatch, options?: CallOptions): Promise<ApiKey> {
    assertScope(patch.scope)
    const raw = await this.t.request<any>('PATCH', orgPath(this.organization, `/keys/${segment(key)}`), {
      ...options,
      body: {
        name: patch.name,
        permissions: patch.permissions,
        scope: patch.scope,
        expires_at: patch.expiresAt,
      },
    })
    return toKey(raw)
  }

  /** Revokes the key everywhere before the response returns. Requires `keys:write`. */
  async revoke(key: string, options?: CallOptions): Promise<void> {
    await this.t.request('DELETE', orgPath(this.organization, `/keys/${segment(key)}`), options)
  }

  /**
   * Replaces the key value and returns the new one, once. The old value stops
   * working before the response returns. Requires `keys:write`. Takes no body
   * since 2026-11-29.
   */
  async rotate(key: string, request?: PostOptions): Promise<ApiKeyWithSecret> {
    const raw = await this.t.request<any>(
      'POST',
      orgPath(this.organization, `/keys/${segment(key)}:rotate`),
      request,
    )
    return toKeyWithSecret(raw)
  }
}

function assertScope(scope: readonly string[] | null | undefined): void {
  if (Array.isArray(scope) && scope.length === 0) {
    throw new TypeError(
      'A key scope must list at least one id. Pass null, or omit it, for everything the organization reaches',
    )
  }
}

// ----------------------------------------------------------------- mapping

export function toKey(raw: any): ApiKey {
  return {
    id: raw.id,
    name: raw.name,
    displayPrefix: raw.display_prefix,
    permissions: raw.permissions ?? [],
    scope: raw.scope ?? null,
    createdBy: raw.created_by,
    createdAt: raw.created_at,
    expiresAt: raw.expires_at ?? null,
    rotatedAt: raw.rotated_at ?? null,
  }
}

function toKeyWithSecret(raw: any): ApiKeyWithSecret {
  return { ...toKey(raw), secret: typeof raw.secret === 'string' && raw.secret ? raw.secret : null }
}
