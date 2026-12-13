import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { accounts } = vi.hoisted(() => ({
  accounts: [] as Array<{ did: string; handle: string; role: "admin" | "owner" }>,
}));
vi.mock("@aws-sdk/client-ssm", () => ({
  SSMClient: class { async send() { return { Parameter: { Value: "synthetic-signing-key-for-mcp-test-only" } }; } },
  GetParameterCommand: class {},
}));
vi.mock("../lib/lambdas/auth/entitlements", () => ({
  resolveApprovedDids: vi.fn(async () => accounts),
}));
vi.mock("../lib/lambdas/auth/session-mint", () => ({
  mintFirstPartySessionFor: vi.fn(async (_email: string, did: string) => {
    const account = accounts.find(entry => entry.did === did);
    return account ? { ...account, accessJwt: "session-for-" + account.handle, refreshJwt: "refresh" } : null;
  }),
}));

const apex = { did: "did:web:social.example", handle: "social.example", role: "admin" as const };
const author = { did: "did:plc:author", handle: "author.example", role: "owner" as const };
const email = "owner@example.com";

let search: typeof import("../lib/lambdas/mcp/tools/search-posts");
let createPost: typeof import("../lib/lambdas/mcp/tools/create-post");
let McpToolError: typeof import("../lib/lambdas/mcp/tools/lib/mcp-tool-error").McpToolError;

type Call = { url: URL; init: RequestInit };
let calls: Call[];
let appView: () => Response;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const stubFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = new URL(String(input));
  calls.push({ url, init });
  if (url.pathname.endsWith("com.atproto.server.getServiceAuth")) return json({ token: "service-token" });
  if (url.pathname.endsWith("com.atproto.repo.createRecord")) return json({ uri: "at://did:plc:author/app.bsky.feed.post/new", cid: "bafynew" });
  return appView();
}) as typeof fetch;

const failure = async (run: () => unknown) => {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(McpToolError);
    return error as InstanceType<typeof McpToolError> & { detail: Record<string, unknown> };
  }
  throw new Error("Expected the call to fail");
};

const found = (overrides: Record<string, unknown> = {}) => ({
  uri: "at://did:plc:other/app.bsky.feed.post/3kabc",
  cid: "bafyother",
  author: { did: "did:plc:other", handle: "other.example", displayName: "Other Person", avatar: "https://cdn.example/a.jpg" },
  record: { $type: "app.bsky.feed.post", text: "Lambda cold starts", createdAt: "2026-12-01T10:00:00.000Z" },
  indexedAt: "2026-12-01T10:00:02.000Z",
  likeCount: 4,
  replyCount: 2,
  repostCount: 1,
  quoteCount: 9,
  ...overrides,
});

beforeAll(async () => {
  vi.stubEnv("PDS_ORIGIN", "https://social.example");
  vi.stubEnv("APEX_DID", apex.did);
  vi.stubEnv("APEX_HANDLE", apex.handle);
  vi.stubEnv("TENANTS_TABLE", "tenants-test");
  vi.stubEnv("JWT_SECRET_PARAM", "/test/jwt");
  search = await import("../lib/lambdas/mcp/tools/search-posts");
  createPost = await import("../lib/lambdas/mcp/tools/create-post");
  ({ McpToolError } = await import("../lib/lambdas/mcp/tools/lib/mcp-tool-error"));
});

beforeEach(() => {
  accounts.splice(0, accounts.length, apex, author);
  calls = [];
  appView = () => json({ posts: [], cursor: undefined });
  search.__testOnly__.fetchImpl = stubFetch;
  createPost.__testOnly__.fetchImpl = stubFetch;
  createPost.__testOnly__.resetIdempotencyCache();
});

describe("search_posts input validation", () => {
  it("applies the defaults and trims the query", () => {
    expect(search.parseSearchInput({ q: "  aws lambda  " })).toEqual({ q: "aws lambda", sort: "latest", limit: 25 });
  });

  it("passes every supported filter through, with datetimes normalized to UTC", () => {
    expect(search.parseSearchInput({
      q: "from:other.example #serverless",
      sort: "top",
      since: "2026-12-01T00:00:00-05:00",
      until: "2026-12-02T00:00:00Z",
      lang: "en",
      limit: 50,
      cursor: "25",
    })).toEqual({
      q: "from:other.example #serverless",
      sort: "top",
      since: "2026-12-01T05:00:00.000Z",
      until: "2026-12-02T00:00:00.000Z",
      lang: "en",
      limit: 50,
      cursor: "25",
    });
  });

  it.each([
    ["q", {}],
    ["q", { q: "   " }],
    ["q", { q: 42 }],
    ["sort", { q: "x", sort: "newest" }],
    ["limit", { q: "x", limit: 0 }],
    ["limit", { q: "x", limit: 51 }],
    ["limit", { q: "x", limit: 2.5 }],
    ["limit", { q: "x", limit: "10" }],
    ["since", { q: "x", since: "yesterday" }],
    ["since", { q: "x", since: "2026-12-01" }],
    ["until", { q: "x", until: "2026-13-45T00:00:00Z" }],
    ["until", { q: "x", since: "2026-12-02T00:00:00Z", until: "2026-12-01T00:00:00Z" }],
    ["lang", { q: "x", lang: "" }],
    ["cursor", { q: "x", cursor: 3 }],
  ])("rejects an invalid %s", async (field, input) => {
    const error = await failure(() => search.parseSearchInput(input));
    expect(error.code).toBe("invalid_input");
    expect(error.detail.field).toBe(field);
    expect(error.detail.message).toContain(`'${field}'`);
  });

  it("rejects before any network call", async () => {
    await failure(() => search.searchPostsTool(email, { q: "" }));
    expect(calls).toHaveLength(0);
  });
});

describe("search_posts account selection", () => {
  it("defaults to the only account besides the platform's own", () => {
    expect(search.pickAccount([apex, author], undefined, apex.did)).toBe(author);
  });

  it("defaults to the only account available", () => {
    expect(search.pickAccount([apex], undefined, apex.did)).toBe(apex);
  });

  it("accepts a DID or a handle the caller may use", () => {
    expect(search.pickAccount([apex, author], apex.handle, apex.did)).toBe(apex);
    expect(search.pickAccount([apex, author], author.did, apex.did)).toBe(author);
  });

  it("asks for an account when the default is ambiguous", async () => {
    const second = { did: "did:plc:second", handle: "second.example", role: "owner" as const };
    const error = await failure(() => search.pickAccount([apex, author, second], undefined, apex.did));
    expect(error.code).toBe("invalid_input");
    expect(error.detail.field).toBe("account");
  });

  it("refuses an account the caller may not use", async () => {
    expect((await failure(() => search.pickAccount([apex, author], "stranger.example", apex.did))).code).toBe("not_entitled");
    expect((await failure(() => search.pickAccount([], undefined, apex.did))).code).toBe("not_entitled");
    expect((await failure(() => search.pickAccount([apex], 7, apex.did))).code).toBe("invalid_account");
  });
});

describe("search_posts response mapping", () => {
  it("returns the documented fields and nothing else", () => {
    const { posts, cursor, excludedOwnPosts } = search.mapSearchResponse({ posts: [found()], cursor: "25" }, author.did);
    expect(posts).toEqual([{
      uri: "at://did:plc:other/app.bsky.feed.post/3kabc",
      cid: "bafyother",
      author: { handle: "other.example", displayName: "Other Person", did: "did:plc:other" },
      text: "Lambda cold starts",
      createdAt: "2026-12-01T10:00:00.000Z",
      indexedAt: "2026-12-01T10:00:02.000Z",
      likeCount: 4,
      replyCount: 2,
      repostCount: 1,
    }]);
    expect(cursor).toBe("25");
    expect(excludedOwnPosts).toBe(0);
  });

  it("includes the reply root and parent when the post is a reply", () => {
    const reply = {
      root: { uri: "at://did:plc:root/app.bsky.feed.post/1", cid: "bafyroot" },
      parent: { uri: "at://did:plc:parent/app.bsky.feed.post/2", cid: "bafyparent" },
    };
    const { posts } = search.mapSearchResponse({
      posts: [found({ record: { text: "agreed", createdAt: "2026-12-01T11:00:00.000Z", reply } })],
    }, author.did);
    expect(posts[0].reply).toEqual(reply);
  });

  it("leaves out posts by the calling account and counts them", () => {
    const own = found({ uri: "at://did:plc:author/app.bsky.feed.post/mine", author: { did: author.did, handle: author.handle } });
    const { posts, excludedOwnPosts } = search.mapSearchResponse({ posts: [own, found(), own] }, author.did);
    expect(posts.map(post => post.author.did)).toEqual(["did:plc:other"]);
    expect(excludedOwnPosts).toBe(2);
  });

  it("fills gaps in sparse posts and ends paging without a cursor", () => {
    const sparse = { uri: "at://did:plc:other/app.bsky.feed.post/x", cid: "bafyx", author: { did: "did:plc:other" }, record: {} };
    const { posts, cursor } = search.mapSearchResponse({ posts: [sparse, { uri: "at://broken" }, null] }, author.did);
    expect(posts).toEqual([{
      uri: sparse.uri,
      cid: "bafyx",
      author: { handle: "", displayName: null, did: "did:plc:other" },
      text: "",
      createdAt: null,
      indexedAt: null,
      likeCount: 0,
      replyCount: 0,
      repostCount: 0,
    }]);
    expect(cursor).toBeNull();
    expect(search.mapSearchResponse(null, author.did)).toEqual({ posts: [], cursor: null, excludedOwnPosts: 0 });
  });
});

describe("search_posts upstream errors", () => {
  const now = Date.parse("2026-12-12T00:00:00Z");

  it("reports the upstream status, error name and message", () => {
    const error = search.upstreamError(400, new Headers(), { error: "InvalidRequest", message: "Error: Params must have the property \"q\"" });
    expect(error.code).toBe("upstream_error");
    expect(error.detail).toMatchObject({ status: 400, error: "InvalidRequest", message: "Error: Params must have the property \"q\"" });
    expect((error.detail as { hint: string }).hint).toContain("HTTP 400");
  });

  it("keeps a non-JSON error body as the message", () => {
    const error = search.upstreamError(502, new Headers(), "<html>Bad Gateway</html>");
    expect(error.detail).toMatchObject({ status: 502, error: null, message: "<html>Bad Gateway</html>" });
  });

  it("turns a 429 into a retry hint from Retry-After seconds", () => {
    const error = search.upstreamError(429, new Headers({ "retry-after": "17" }), { error: "RateLimitExceeded", message: "Rate Limit Exceeded" }, now);
    expect(error.code).toBe("rate_limited");
    expect(error.detail).toMatchObject({ status: 429, retry_after_seconds: 17, retry_after_source: "upstream" });
    expect((error.detail as { hint: string }).hint).toContain("17 seconds");
  });

  it("reads a Retry-After date and the RateLimit-Reset header", () => {
    expect(search.retryAfterSeconds(new Headers({ "retry-after": "Sat, 12 Dec 2026 00:01:30 GMT" }), now)).toBe(90);
    expect(search.retryAfterSeconds(new Headers({ "ratelimit-reset": String(now / 1000 + 45) }), now)).toBe(45);
    expect(search.retryAfterSeconds(new Headers({ "ratelimit-reset": String(now / 1000 - 5) }), now)).toBe(0);
    expect(search.retryAfterSeconds(new Headers(), now)).toBeNull();
  });

  it("suggests a default wait when a 429 names none", () => {
    const error = search.upstreamError(429, new Headers(), null, now);
    expect(error.detail).toMatchObject({ retry_after_seconds: 60, retry_after_source: "default" });
  });
});

describe("search_posts end to end", () => {
  it("searches the AppView as the selected account with a method-bound service token", async () => {
    appView = () => json({ posts: [found()], cursor: "next" });
    const result = await search.searchPostsTool(email, { q: "lambda", sort: "top", limit: 10, lang: "en" });

    expect(result).toMatchObject({ account: { did: author.did, handle: author.handle }, cursor: "next", excludedOwnPosts: 0 });
    expect(result.posts).toHaveLength(1);

    const [auth, query] = calls;
    expect(auth.url.origin).toBe("https://social.example");
    expect(Object.fromEntries(auth.url.searchParams)).toEqual({ aud: "did:web:api.bsky.app", lxm: "app.bsky.feed.searchPosts" });
    expect((auth.init.headers as Record<string, string>).authorization).toBe("Bearer session-for-author.example");

    expect(query.url.origin + query.url.pathname).toBe("https://api.bsky.app/xrpc/app.bsky.feed.searchPosts");
    expect(Object.fromEntries(query.url.searchParams)).toEqual({ q: "lambda", sort: "top", limit: "10", lang: "en" });
    expect((query.init.headers as Record<string, string>).authorization).toBe("Bearer service-token");
    expect(query.init.method).toBe("GET");
  });

  it("surfaces a rate limit from the AppView", async () => {
    appView = () => json({ error: "RateLimitExceeded", message: "Rate Limit Exceeded" }, 429, { "retry-after": "30" });
    const error = await failure(() => search.searchPostsTool(email, { q: "lambda" }));
    expect(error.code).toBe("rate_limited");
    expect(error.detail).toMatchObject({ status: 429, message: "Rate Limit Exceeded", retry_after_seconds: 30 });
  });

  it("reports an AppView that cannot be reached", async () => {
    appView = () => { throw new TypeError("fetch failed"); };
    const error = await failure(() => search.searchPostsTool(email, { q: "lambda" }));
    expect(error.code).toBe("upstream_error");
    expect(error.detail).toMatchObject({ status: 502, error: "UpstreamFailure", message: "fetch failed" });
  });

  it("does not search as an account the caller may not use", async () => {
    const error = await failure(() => search.searchPostsTool(email, { q: "lambda", account: "stranger.example" }));
    expect(error.code).toBe("not_entitled");
    expect(calls).toHaveLength(0);
  });
});

describe("create_post reply target", () => {
  it("replies to a found post using its root and parent references", async () => {
    const result = await createPost.createPostTool(email, {
      account: author.handle,
      text: "Provisioned concurrency helps here.",
      reply_to: {
        root_uri: "at://did:plc:root/app.bsky.feed.post/1",
        root_cid: "bafyroot",
        parent_uri: "at://did:plc:other/app.bsky.feed.post/3kabc",
        parent_cid: "bafyother",
      },
    });
    expect(result).toEqual({ uri: "at://did:plc:author/app.bsky.feed.post/new", cid: "bafynew" });
    const body = JSON.parse(String(calls.at(-1)!.init.body));
    expect(body).toMatchObject({ repo: author.did, collection: "app.bsky.feed.post" });
    expect(body.record.reply).toEqual({
      root: { uri: "at://did:plc:root/app.bsky.feed.post/1", cid: "bafyroot" },
      parent: { uri: "at://did:plc:other/app.bsky.feed.post/3kabc", cid: "bafyother" },
    });
  });
});
