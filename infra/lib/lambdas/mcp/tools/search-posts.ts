/**
 * search-posts.ts — `search_posts` MCP tool.
 *
 * Read-only search of the Bluesky network through the AppView
 * (app.bsky.feed.searchPosts on api.bsky.app). The public, unauthenticated
 * AppView host refuses this method, so the call is made AS the selected
 * account: the tool mints the same first-party PDS session the publishing
 * tools use, asks this PDS for a service-auth token bound to
 * app.bsky.feed.searchPosts, and sends that to the AppView. Calling the AppView
 * directly (instead of through the PDS's buffered app.bsky.* proxy) keeps the
 * upstream status and rate-limit headers available for error reporting.
 *
 * Posts written by the calling account are left out of the results.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'

import { resolveApprovedDids, type Entitlement } from '../../auth/entitlements'
import { mintFirstPartySessionFor } from '../../auth/session-mint'
import { McpToolError } from './lib/mcp-tool-error'
import { pdsFetch, PdsHttpError } from './lib/pds-fetch'

const SEARCH_METHOD = 'app.bsky.feed.searchPosts'
const APPVIEW_DID = 'did:web:api.bsky.app'
const APPVIEW_ORIGIN = 'https://api.bsky.app'
const UPSTREAM_TIMEOUT_MS = 15_000
const DEFAULT_LIMIT = 25
const MAX_LIMIT = 50
/** Suggested wait when the AppView rate-limits without saying for how long. */
const FALLBACK_RETRY_SECONDS = 60

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const ssm = new SSMClient({})

let cachedSecret: Uint8Array | null = null
async function getSecret(): Promise<Uint8Array> {
  if (cachedSecret) return cachedSecret
  const res = await ssm.send(
    new GetParameterCommand({ Name: process.env.JWT_SECRET_PARAM!, WithDecryption: true }),
  )
  if (!res.Parameter?.Value) throw new Error('JWT secret missing')
  cachedSecret = new TextEncoder().encode(res.Parameter.Value)
  return cachedSecret
}

export const __testOnly__ = {
  /** Tests inject a stub fetch for both the PDS and AppView calls. */
  fetchImpl: undefined as typeof fetch | undefined,
}

export type SearchPostsInput = {
  q: string
  sort?: 'latest' | 'top'
  since?: string
  until?: string
  lang?: string
  limit?: number
  cursor?: string
  /** DID or handle from list_accounts. Optional; see pickAccount. */
  account?: string
}

type StrongRef = { uri: string; cid: string }

export type SearchPostResult = {
  uri: string
  cid: string
  author: { handle: string; displayName: string | null; did: string }
  text: string
  createdAt: string | null
  indexedAt: string | null
  likeCount: number
  replyCount: number
  repostCount: number
  /** Present only when the post is itself a reply. */
  reply?: { root: StrongRef; parent: StrongRef }
}

export type SearchPostsOutput = {
  account: { did: string; handle: string }
  posts: SearchPostResult[]
  /** Pass back as `cursor` for the next page; null when there are no more. */
  cursor: string | null
  /** Posts by the calling account that were removed from this page. */
  excludedOwnPosts: number
}

type SearchQuery = {
  q: string
  sort: 'latest' | 'top'
  limit: number
  since?: string
  until?: string
  lang?: string
  cursor?: string
}

function invalid(field: string, message: string): McpToolError {
  return new McpToolError('invalid_input', { field, message })
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(field, `'${field}' must be a non-empty string when given`)
  }
  return value.trim()
}

function isoDatetime(value: unknown, field: string): string | undefined {
  const text = optionalString(value, field)
  if (text === undefined) return undefined
  // Require a full date and time; a bare date would be read in an unstated zone.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text) || Number.isNaN(Date.parse(text))) {
    throw invalid(field, `'${field}' must be an ISO 8601 datetime such as 2026-01-31T00:00:00Z`)
  }
  return new Date(text).toISOString()
}

/** Validates the tool arguments and returns the AppView query. */
export function parseSearchInput(input: unknown): SearchQuery {
  const args = (input ?? {}) as Record<string, unknown>
  if (typeof args.q !== 'string' || args.q.trim() === '') {
    throw invalid('q', "'q' is required and must be a non-empty search string")
  }
  const sort = args.sort ?? 'latest'
  if (sort !== 'latest' && sort !== 'top') {
    throw invalid('sort', "'sort' must be \"latest\" or \"top\"")
  }
  const limit = args.limit ?? DEFAULT_LIMIT
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw invalid('limit', `'limit' must be a whole number from 1 to ${MAX_LIMIT}`)
  }
  const since = isoDatetime(args.since, 'since')
  const until = isoDatetime(args.until, 'until')
  if (since && until && since >= until) {
    throw invalid('until', "'until' must be later than 'since'")
  }
  const query: SearchQuery = { q: args.q.trim(), sort, limit }
  if (since) query.since = since
  if (until) query.until = until
  const lang = optionalString(args.lang, 'lang')
  if (lang) query.lang = lang
  const cursor = optionalString(args.cursor, 'cursor')
  if (cursor) query.cursor = cursor
  return query
}

/**
 * Chooses the account to search as. An explicit `account` must be one the
 * caller may use. With none given: the caller's only account, otherwise their
 * only account besides the platform's own (apex) identity.
 */
export function pickAccount(
  accounts: Entitlement[],
  requested: unknown,
  apexDid: string,
): Entitlement {
  if (requested !== undefined && requested !== null) {
    if (typeof requested !== 'string' || requested === '') throw new McpToolError('invalid_account')
    const match = accounts.find((a) => a.did === requested || a.handle === requested)
    if (!match) throw new McpToolError('not_entitled')
    return match
  }
  if (accounts.length === 0) throw new McpToolError('not_entitled')
  if (accounts.length === 1) return accounts[0]
  const tenants = accounts.filter((a) => a.did !== apexDid)
  if (tenants.length === 1) return tenants[0]
  throw invalid('account', "Several accounts are available; pass 'account' (DID or handle from list_accounts)")
}

function strongRef(value: unknown): StrongRef | null {
  const ref = value as { uri?: unknown; cid?: unknown } | undefined
  return typeof ref?.uri === 'string' && typeof ref?.cid === 'string'
    ? { uri: ref.uri, cid: ref.cid }
    : null
}

const count = (value: unknown) => (typeof value === 'number' ? value : 0)
const text = (value: unknown) => (typeof value === 'string' ? value : null)

/** Maps an app.bsky.feed.searchPosts response, dropping posts by `ownDid`. */
export function mapSearchResponse(
  body: unknown,
  ownDid: string,
): Pick<SearchPostsOutput, 'posts' | 'cursor' | 'excludedOwnPosts'> {
  const data = (body ?? {}) as { posts?: unknown; cursor?: unknown }
  const raw = Array.isArray(data.posts) ? data.posts : []
  const posts: SearchPostResult[] = []
  let excludedOwnPosts = 0
  for (const item of raw as Array<Record<string, any>>) {
    const author = item?.author ?? {}
    if (typeof item?.uri !== 'string' || typeof item?.cid !== 'string' || typeof author.did !== 'string') continue
    if (author.did === ownDid) {
      excludedOwnPosts++
      continue
    }
    const record = item.record ?? {}
    const post: SearchPostResult = {
      uri: item.uri,
      cid: item.cid,
      author: {
        handle: text(author.handle) ?? '',
        displayName: text(author.displayName),
        did: author.did,
      },
      text: text(record.text) ?? '',
      createdAt: text(record.createdAt),
      indexedAt: text(item.indexedAt),
      likeCount: count(item.likeCount),
      replyCount: count(item.replyCount),
      repostCount: count(item.repostCount),
    }
    const root = strongRef(record.reply?.root)
    const parent = strongRef(record.reply?.parent)
    if (root && parent) post.reply = { root, parent }
    posts.push(post)
  }
  return { posts, cursor: text(data.cursor), excludedOwnPosts }
}

/** Seconds to wait from a Retry-After or RateLimit-Reset header, if either is usable. */
export function retryAfterSeconds(headers: Headers, now = Date.now()): number | null {
  const retryAfter = headers.get('retry-after')
  if (retryAfter) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds)
    const date = Date.parse(retryAfter)
    if (!Number.isNaN(date)) return Math.max(0, Math.ceil((date - now) / 1000))
  }
  const reset = Number(headers.get('ratelimit-reset'))
  if (Number.isFinite(reset) && reset > 0) return Math.max(0, Math.ceil(reset - now / 1000))
  return null
}

/** Turns a non-2xx AppView response into the tool error the caller sees. */
export function upstreamError(status: number, headers: Headers, body: unknown, now = Date.now()): McpToolError {
  const parsed = (body && typeof body === 'object' ? body : {}) as { error?: unknown; message?: unknown }
  const upstream = {
    status,
    error: text(parsed.error),
    message: text(parsed.message) ?? (typeof body === 'string' && body ? body.slice(0, 500) : null),
  }
  const reason = upstream.message ?? upstream.error ?? 'no message'
  if (status === 429) {
    const known = retryAfterSeconds(headers, now)
    const wait = known ?? FALLBACK_RETRY_SECONDS
    return new McpToolError('rate_limited', {
      ...upstream,
      retry_after_seconds: wait,
      retry_after_source: known === null ? 'default' : 'upstream',
      hint: `Bluesky search is rate-limited (HTTP 429: ${reason}). Wait about ${wait} seconds before searching again.`,
    })
  }
  return new McpToolError('upstream_error', {
    ...upstream,
    hint: `Bluesky search failed (HTTP ${status}: ${reason}).`,
  })
}

function buildDepsBase() {
  const apexHandle = process.env.APEX_HANDLE ?? process.env.PDS_HANDLE ?? 'serverless.social'
  return {
    tenantsTable: process.env.TENANTS_TABLE!,
    apexDid: process.env.APEX_DID ?? `did:web:${apexHandle}`,
    apexHandle,
    allowedEmails: (process.env.ALLOWED_EMAILS || process.env.ADMIN_EMAIL || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    ddb,
  }
}

async function readBody(res: Response): Promise<unknown> {
  const raw = await res.text()
  try {
    return raw ? JSON.parse(raw) : null
  } catch {
    return raw
  }
}

export async function searchPostsTool(email: string, input: SearchPostsInput): Promise<SearchPostsOutput> {
  const query = parseSearchInput(input)

  const depsBase = buildDepsBase()
  const accounts = await resolveApprovedDids(email, depsBase)
  const account = pickAccount(accounts, input?.account, depsBase.apexDid)

  const session = await mintFirstPartySessionFor(email, account.did, {
    ...depsBase,
    secret: await getSecret(),
  })
  if (!session) throw new McpToolError('not_entitled')

  const fetchImpl = __testOnly__.fetchImpl ?? globalThis.fetch
  let token: unknown
  try {
    const auth = await pdsFetch(
      'GET',
      `/xrpc/com.atproto.server.getServiceAuth?aud=${encodeURIComponent(APPVIEW_DID)}&lxm=${SEARCH_METHOD}`,
      session.accessJwt,
      undefined,
      { fetchImpl },
    )
    token = auth?.token
  } catch (e) {
    if (e instanceof PdsHttpError) throw new McpToolError('pds_error', { status: e.status, body: e.body })
    throw e
  }
  if (typeof token !== 'string' || !token) {
    throw new McpToolError('pds_error', { status: 502, body: 'The PDS returned no service token' })
  }

  const url = new URL(`/xrpc/${SEARCH_METHOD}`, APPVIEW_ORIGIN)
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value))

  let res: Response
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
  } catch (e) {
    const timedOut = e instanceof Error && e.name === 'TimeoutError'
    throw new McpToolError('upstream_error', {
      status: timedOut ? 504 : 502,
      error: timedOut ? 'Timeout' : 'UpstreamFailure',
      message: e instanceof Error ? e.message : String(e),
      hint: timedOut
        ? `Bluesky search did not answer within ${UPSTREAM_TIMEOUT_MS / 1000} seconds.`
        : 'Bluesky search could not be reached.',
    })
  }
  const body = await readBody(res)
  if (!res.ok) throw upstreamError(res.status, res.headers, body)

  return {
    account: { did: account.did, handle: account.handle },
    ...mapSearchResponse(body, account.did),
  }
}
