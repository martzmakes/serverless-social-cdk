# Serverless Social CDK

CDK v2 constructs for a DynamoDB-backed AT Protocol PDS, an optional shared firehose, and a site that connects to an existing PDS.

## Deploy a PDS and firehose

In a TypeScript CDK app, install the package:

```sh
npm install @martzmakes/serverless-social aws-cdk-lib constructs
```

```ts
import { App } from "aws-cdk-lib";
import { resolve } from "node:path";
import { ServerlessSocialStack } from "@martzmakes/serverless-social";

const app = new App();
new ServerlessSocialStack(app, "Social", {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: "us-east-1" },
  domain: "social.example.com",
  projectSlug: "example-social",
  siteName: "Example Social",
  adminEmail: "admin@example.com",
  hostedZoneId: "Z123456789",
  webAssetDirectory: resolve("web"),
  terminationProtection: true,
});
```

Use a public Route 53 zone named for `domain`. Omit `hostedZoneId` to let CDK look it up. For a subdomain like `social.example.com`, create and delegate a hosted zone for that subdomain. Deploy in `us-east-1` for CloudFront certificates and Lambda@Edge.

The web directory is the caller's static build. Include `index.html`, `_shell/home.<domain>.html` and `_shell/robots.<domain>.txt`. The full stack uses the first file for SPA routes and the other two for the homepage and robots file.

Bootstrap the AWS environment and create these SSM SecureString parameters under the chosen `projectSlug` before deployment:

| Path suffix | Value |
| --- | --- |
| `/jwt-secret` | Random JWT signing secret, at least 32 bytes of entropy |
| `/atproto-signing-key` | Hex-encoded secp256k1 private key kept for this PDS identity |
| `/app-password` | Optional password for first-party XRPC `createSession` |

After `cdk deploy`, verify SES DKIM and production sending access. Initialize the repository from the AWS environment that owns the stack. Set `REPO_TABLE` to the physical table name in the stack’s `RepoTableName` output.

```sh
AWS_REGION=us-east-1 PDS_HANDLE=social.example.com PROJECT_SLUG=example-social \
  REPO_TABLE='your-physical-repo-table-name' npx --no-install serverless-social-bootstrap
```

Use the same domain and project slug on subsequent deployments.

## Reuse an existing firehose

Set this property on `ServerlessSocialStack`:

```ts
firehose: {
  mode: "existing",
  hostname: "firehose.example.com",
  instanceId: "social.example.com",
},
```

The existing box owner registers the instance ID, repo table and DID in the box's registry and gives its role read access to the table. Use the new stack's `RepoTableName` and `PdsDid` outputs. The current box resolves table names in its own AWS account and region. Restart its service after a registry update and check that the new origin streams the intended repository. Set `ipAddressType` to `OriginIpAddressType.IPV6` for an IPv6-only origin.

## Deploy a site against an existing PDS

```ts
import { App, Stack } from "aws-cdk-lib";
import { HostedZone } from "aws-cdk-lib/aws-route53";
import { resolve } from "node:path";
import { ServerlessSocialSite } from "@martzmakes/serverless-social";

const app = new App();
const siteStack = new Stack(app, "PersonalSite", {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: "us-east-1" },
});
const zone = HostedZone.fromLookup(siteStack, "Zone", { domainName: "example.net" });

new ServerlessSocialSite(siteStack, "Site", {
  domain: "example.net",
  hostedZone: zone,
  webAssetDirectory: resolve("web"),
  pds: { hostname: "social.example.com" },
});
```

This construct deploys a static bundle and forwards app routes to the PDS. For a tenant on a Serverless Social backend, set `pds.apiHostname` to the direct backend hostname and include the site domain in the backend's `tenantHosts`. When both stacks are defined in one CDK app, pass the PDS stack's `apiHostname` directly. The public `pds.hostname` supplies the default WebSocket origin. The full UI uses Serverless Social's own auth and application routes. Static longform artifacts can be supplied with the site bundle. For shared render-on-write longform, configure a `secondarySite` on the backend stack so both distributions use the same bucket and renderer.

For staging, set `notifyOfUpdateTargets: []` on the PDS stack to suppress relay notifications while testing commits on its firehose.

## Add the web post editor

Set `editor: true` on `ServerlessSocialStack`. Sites attached to that backend use the same editor API, and each signed-in author can access drafts for the DIDs their session is entitled to edit. A site connected to an existing PDS can use the editor when the backend operator enables it.

The package exports the browser client and an optional React editor without loading the CDK in the browser:

```tsx
import { createEditorClient } from "@martzmakes/serverless-social/editor";
import { PostEditor } from "@martzmakes/serverless-social/editor-web";

// Create the client once per active identity.
const client = createEditorClient({
  origin: window.location.origin,
  did: activeDid,
  token: getStoredAppJwt,
});

<PostEditor client={client} identity={activeHandle} />;
```

The editor supports short posts and longform articles, autosave, image uploads, revocable unlisted previews, and revisions of published posts. The client uses the deployment's existing application JWT. Drafts and original uploads live in DynamoDB and private S3. Publishing promotes attached images and writes to the PDS, where the usual rendering and federation run. A revision leaves the currently published record visible until the revision is published. Recipients can save anything they can open via an unlisted preview link.

Scheduling uses one-time EventBridge Scheduler jobs and an SQS-triggered publisher. Scheduled times are stored in UTC. Scheduler delivers within the selected minute and publication follows queue processing. Canceled or replaced jobs are ignored when delivered. The draft table and media bucket are retained after stack deletion. Monitor the editor dead-letter queue for exhausted deliveries.

Longform drafts and revisions can include an optional YouTube companion. The published article and its unlisted preview link to YouTube from a card. Reading the article alone loads no YouTube assets.

## Add private messages

Set `directMessages: true` on the backend stack. Mount `DirectMessages` from `@martzmakes/serverless-social/direct-messages-web` inside a signed-in page. Create its client with `createDirectMessagesClient(getStoredAppJwt, window.location.origin)` from `@martzmakes/serverless-social/direct-messages`.

Each message request uses an app session issued for the current site hostname and the signing key for that site's publishing identity. Authors can list conversations, open a thread, start a conversation by Bluesky handle, and send text. Bluesky hosts the conversations. The gateway keeps message bodies out of the PDS, firehose, and analytics and sends responses with caching disabled.

Attached sites use the direct backend hostname so CloudFront can identify their viewer domain. Authors with an older session can sign in again on the site to use Messages.

For Mastodon and other compatible ActivityPub servers, mount `FediverseMessages` from `@martzmakes/serverless-social/fediverse-messages-web` with `createFediverseMessagesClient(getStoredAppJwt, window.location.origin)` from `@martzmakes/serverless-social/fediverse-messages`. Private mentions are signed, addressed to a specific receiving actor, and stored in a dedicated DynamoDB table. The sender's and recipient's servers can read message text.

## Plan an article launch

Enable `editor: true`, then choose **Plan the social launch separately** on a new longform draft. After the article is public, open **Article launches** to write announcements, choose where to send them, and launch or schedule the delivery. The editor can link directly to the article's plan through its optional `onPlanLaunch` callback.

Use the client exported by `@martzmakes/serverless-social/launches` with the signed-in session to mount the `ArticleLaunches` component from `@martzmakes/serverless-social/launches-web`. Pass the existing insights client for article selection and link preview. Both clients follow the site's sharing permissions.

The launch worker checks that the canonical article is public before sending announcements. Bluesky reports when the post is written to the publishing identity's PDS. ActivityPub reports when distribution is queued. The author can retry a failed network separately. Each network's share link includes source tagging for the article's existing insights.

## Add the publishing calendar

Pass your signed-in layout's origin and token provider to the calendar exported with the editor.

```tsx
import { PublishingCalendar } from "@martzmakes/serverless-social/editor-web";

<PublishingCalendar origin={window.location.origin} token={getStoredAppJwt}
  onOpen={(draft, did) => openDraftInYourEditor(did, draft.kind, draft.id)} />;
```

The calendar loads drafts and schedules for every approved publishing identity and displays schedules in the browser's local time. Opening a draft should pass its ID as `initialDraftId` to `PostEditor` with a client scoped to the selected DID. A cross-site copy creates a private unscheduled draft for another approved identity and copies its attached uploads. Choose a new URL slug, customize the copy, and schedule it separately in the destination editor.

## Add the post control room

The full `ServerlessSocialStack` includes article analytics for its primary and `secondarySite` CloudFront distributions. Both distributions deliver access logs to the existing private S3 bucket. A Lambda updates DynamoDB by viewer hostname, article slug, and UTC day. An authenticated read API serves reports only for publishing sites approved for the app session.

Mount the React view inside your signed-in layout and give it the same application JWT used by the rest of the site. The site picker defaults to the current hostname when the author has access to it.

```tsx
import { createInsightsClient } from "@martzmakes/serverless-social/insights";
import { PostInsights } from "@martzmakes/serverless-social/insights-web";

const client = createInsightsClient({
  origin: window.location.origin,
  token: getStoredAppJwt,
});

<PostInsights client={client} preferredHost={window.location.hostname} />;
```

The report counts page requests classified as human, grouped by day. It estimates mobile, tablet, desktop, and unknown device groups from the user agent. An allowlisted `utm_source` tag takes priority over the observed referrer. Share tagged links when an app may omit referrers. Without either signal the source is Direct or unavailable. CloudFront delivers logs asynchronously, so recent totals can change after a delay.

### Site overview and how views are counted

The analytics view opens with a site overview for 7, 30, or 90 days: human page views for articles, the home page, and short-post pages (`/profile/<handle>/post/<rkey>`), each compared with the previous period. It also shows a daily stacked chart with a table view, top articles, short posts with their page views and the Bluesky likes, reposts and replies they gained, sources, top referring sites, approximate countries and cities, devices, and Bluesky follower change. Mount `SiteOverview` from `@martzmakes/serverless-social/insights-web` on its own, or let `PostInsights` render it. MCP clients can read the same data with the `get_site_analytics` tool.

Only browsers count as human. A request counts only if its user agent starts with `Mozilla/` and contains no known crawler, preview, monitoring, or AI-agent token. Scripts such as Node's `fetch` (user agent `node`), `curl`, and share-sheet previewers are counted as automated. The overview reports how many automated requests it left out. Scrapers that copy a full browser user agent can still be counted.

Countries and cities come from the CloudFront edge location that served each request (`x-edge-location`). No IP address is looked up or stored. They show where readers are served from, which is usually but not always their country.

Set `analyticsExcludeCidrs` on the stack to leave your own networks out, such as `["203.0.113.7/32"]`. The aggregator compares viewer addresses with the list and drops matches before counting. It never stores the addresses.

The aggregator sums each log file in memory and writes each page/day row once, instead of once per request. To recount days that are still in the 30-day log bucket after a classification change, sync the bucket's `cf/` prefix to a directory and run `scripts/rebuild-analytics.ts` with `--logs`, `--table`, `--from`, `--to` and `--hosts`, then add `--apply`. It writes a marker, and the overview says that earlier days used the older filter and skips comparisons with them.

Existing per-site daily totals and referrer domains remain available. Source and device coverage starts when the updated aggregator processes logs. The rollup keeps counters and reduced referrer domains. Original access logs stay in the private bucket and expire after 30 days. The report uses the article's current canonical slug. It shows the latest saved Bluesky engagement snapshot when available, the Fediverse article object, and the Open Graph metadata from the published page. Open Article replies to read the Bluesky conversation alongside public and unlisted direct replies received over ActivityPub. Fediverse reply collection starts when the updated inbox handler is deployed and retains each reply for 90 days. The inbox lets an author send a reply from the selected publishing identity and mark a reply handled or reopen it. The handled state is private and shared across sites for that identity and article. Bluesky sends an AT Protocol reply with the original thread root and parent. Fediverse sends a signed ActivityPub reply to the commenter's instance, and transient failures use the existing delivery queue. A later Fediverse reply to one of the site's replies appears under the same article.

## Connect the MCP server

Use the stack's `McpUrl` output as the Streamable HTTP endpoint. Sign in through the email-link OAuth flow and start with `list_accounts`. Choose the publishing identity explicitly for each tool call.

- The server asks connecting clients for `mcp:read mcp:tools`, which authorizes the account and analytics tools plus publishing and record deletion. The OAuth consent screen displays those permissions.
- A client that requests `mcp:read` alone, or no scope, receives a read-only grant and a tool list without the publishing tools.

| Tool | Access | What it does |
| --- | --- | --- |
| `list_accounts` | Read | Lists the publishing identities the signed-in user can use. |
| `whoami` | Read | Returns the signed-in email, its identities, and sign-in times. |
| `search_posts` | Read | Searches public Bluesky posts as one of your identities and leaves out that identity's own posts. |
| `list_post_engagement` | Read | Current likes, reposts, and replies for an identity's posts. |
| `get_engagement_trends` | Read | Daily engagement history for a post or an identity. |
| `get_page_views` | Read | Page views per published article. |
| `get_site_analytics` | Read | Site overview for the last 7, 30, or 90 days. |
| `create_post` | Publish | Writes a short post, optionally with images or as a reply. |
| `create_longform` | Publish | Publishes a longform article. |
| `delete_record` | Publish | Deletes a post or article. |

`search_posts` takes `q` with [Bluesky search syntax](https://bsky.social/about/blog/05-31-2024-search), plus optional `sort` (`latest` or `top`), `since`, `until`, `lang`, `limit` (1 to 50, default 25), `cursor`, and `account`. Without `account` it searches as your only identity, or your only identity besides the platform's own. Each result has the post's `uri`, `cid`, author, text, timestamps, and like, reply, and repost counts, plus `reply.root` and `reply.parent` when the post is a reply. The response also carries the next `cursor`. The search runs against the Bluesky AppView with a service token from this PDS for the chosen identity. A failed search reports the AppView's status and message, and a rate limit includes `retry_after_seconds`.

To reply to a search result, call `create_post` with `reply_to`. Set `parent_uri` and `parent_cid` to the result's `uri` and `cid`. Set `root_uri` and `root_cid` to the result's `reply.root` when it has one, and to the result's own `uri` and `cid` otherwise.

The authorization server advertises S256 PKCE at `/.well-known/oauth-authorization-server/mcp`. The protected resource document is at `/.well-known/oauth-protected-resource/mcp`. These routes belong to MCP. The AT Protocol authorization flow keeps its own discovery endpoints.

MCP access tokens bind the issuer and audience to the canonical MCP URL and expire after one hour. Refresh tokens are bound to the client and resource and rotate on use. Existing connections must authorize again after upgrading from the earlier shared-token implementation. Browser sign-in continues to use its app session.

The server supports the MCP 2025-11-25 Streamable HTTP lifecycle and Dynamic Client Registration. The JSON transport does not need a persistent session. Browser clients with an `Origin` header need the canonical site origin or an exact match in the MCP Lambda's `MCP_ALLOWED_ORIGINS` setting.

## Add article replies to the signed-in inbox

Import `ArticleReplyQueue` from `@martzmakes/serverless-social/insights-web` and render `<ArticleReplyQueue client={client} />` with the same authenticated insights client. The queue merges replies across approved sites and sorts loaded replies by reply time. Search matches the loaded reply text, author, and article title. The site and network filters apply to both Open and Handled. Undo reverses your last status change.

The queue loads up to eight index entries at a time per site. **Load older articles** adds conversations from earlier articles. **Older Mastodon replies** loads further pages of a busy Fediverse conversation. Each load uses the existing publication index, stored ActivityPub replies, and Bluesky App View. The queue reports partial results when a source is unavailable and needs no background polling.

## Configure cross-site sharing

Render `<SiteSharingSettings client={client} />` from `@martzmakes/serverless-social/insights-web` in the signed-in settings of each site. An owner can limit both the site's outgoing sharing and the content it accepts from each connected site. A direction is available only when the source allows outgoing sharing and the destination allows incoming sharing. Existing deployments start with both directions enabled. A session created before site-bound sign-in requires a new sign-in on the site to save settings.

The server checks site membership and sharing before listing or operating on another site's drafts, analytics, and article replies. Copying drafts requires both publishing identities and an allowed direction from source to destination. Public posts, federation, unlisted preview links, and copies already made keep their existing access rules.

## Article link previews

Set `coverImage` on a published longform record to use that image in its Open Graph and X card. For PNG and JPEG covers stored as platform blobs, the renderer writes a 1200 × 630 JPEG to the site bucket and serves it from CloudFront. The article retains the original image. Set `coverImageAlt` to describe the cover or give the matching image in the Markdown body alt text. External cover URLs are included directly in the metadata.

To update generated pages for existing posts, build and run `infra/scripts/refresh-cover-previews.ts` with the tenant's site origin, PDS origin, DID, site bucket, and longform index table. Pass the tenant's S3 prefix for a secondary site. The default run lists affected pages. With `--apply` and a new `--backup-dir`, it backs up the original HTML and updates only its social tags. Invalidate the updated article paths in CloudFront after applying.

## Package verification

Run `npm run test:package` in this directory. It packs the library, installs the tarball in a fresh app, and synthesizes all three configurations using offline fixtures.

## License

The Serverless Social package source is available under the [MIT License](LICENSE). The npm tarball includes `dist/THIRD_PARTY_NOTICES.txt` with the licenses and notices for its bundled code. The notice list is regenerated from the actual bundle inputs each time the package is built.
