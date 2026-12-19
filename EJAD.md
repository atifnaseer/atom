# Ejad IoT Platform UI

This repo is a fork of absmach/atom. The `ui/` folder is being turned into
"Ejad IoT Platform", a full IoT UI for Magistrala, replacing the official
Magistrala UI (http://localhost:3000, closed source, use it only as reference).

Running stack (Docker, from ~/dev/magistrala):
- Atom GraphQL: http://localhost:8080/graphql (also http://localhost/graphql)
- Message reader: http://localhost:9011  GET /{workspaceId}/channels/{channelId}/messages
- HTTP publish: http://localhost/http/m/{workspace}/c/{channel}, header "Authorization: Client <device key>"
- MQTT: localhost:1883, topic m/{workspace}/c/{channel}
- Dev server: cd ui && pnpm dev -p 3001, login admin / 12345678

Build phases (use these numbers in placeholders):
- Phase 0: navigation and workspace context
- Phase 1: workspaces            -> /workspaces
- Phase 2: devices and secrets   -> /devices
- Phase 3: channels              -> /channels
- Phase 4: connections           (tabs on device and channel pages)
- Phase 5: messages              -> /messages
- Phase 6: groups                -> /device-groups
- Phase 7: dashboards            -> /dashboards
- Phase 8: members, roles, users -> /members, /users
- Phase 9: polish and release

Route rules:
- Existing Atom admin pages keep their routes (/tenants, /entities, /groups,
  /resources, /roles, /dashboard, ...). They move under "Administration" in the
  sidebar; do not rename or remove them.
- New Ejad pages must not reuse an existing Atom route. Ejad groups live at
  /device-groups because /groups is Atom's own page.

Rules:
- Create objects exactly the way Magistrala does (see pkg/atom in
  github.com/absmach/magistrala), so they work with messaging and appear in
  the Magistrala UI:
  - workspace = tenant (route = alias), device = entity kind "device",
    channel = resource kind "channel", device secret = shared key credential,
    connection = permission block (object resource:channel, action publish or
    subscribe) + direct policy for the device.
  - set attributes.source = "magistrala" on everything created.
- Put new code in its own folders: ui/lib/ejad/*, ui/components/ejad/*,
  ui/app/(admin)/<feature>/*. Edit existing Atom files only when needed.
- Server-side GraphQL: graphqlServer() from ui/lib/graphql/server.ts.
  Browser GraphQL: graphqlClient() from ui/lib/graphql/client.ts.
  Never call Atom or Magistrala services from the browser directly; add a
  Next.js route handler that uses the login cookie (see app/api/graphql).
- The current workspace is the tenant id in the "atom_tenant" cookie
  (lib/tenant/context.ts).
- Use the existing shadcn/ui components in ui/components/ui.
- Brand name comes from ui/lib/brand.ts.
- After each change: pnpm lint, pnpm test, pnpm build must pass.
- Verify every feature against the live stack, not with mocks only.
- Access (Phase 8): workspace roles are Atom roles workspace-admin,
  workspace-operator and workspace-viewer (lib/ejad/members.ts), each one
  tenant-scoped permission block; Atom's tenant-admin counts as Admin.
  Every /api/ejad route starts with requireWorkspaceAbility(...) or
  requirePlatformAdmin() from lib/ejad/access-server.ts; the browser hides
  buttons with useAccess() / <IfAllowed> (Atom's authzCheck on the
  workspace). Device keys go only through /api/ejad/devices/[id]/keys.
- Operators have no `policy.manage` (Phase 9c): in Atom it also adds
  members and assigns roles. Connections need it, so /api/ejad/connections
  checks the role (`connect` = `manage`) and that every device and channel
  is in the workspace as the user, then makes the change with the Ejad UI
  service token `EJAD_ATOM_SERVICE_TOKEN` (lib/ejad/service-graphql.ts;
  Magistrala's MG_ATOM_TOKEN_EJAD_UI). Use that token nowhere else, never
  in the browser, never in logs. ensureWorkspaceRoles (run when an Admin
  opens Members) replaces older Operator blocks that still had it.
- UI conventions (Phase 9): every Ejad page starts with <PageHeader> (icon,
  title, one-line description, primary action on the right); an empty list
  shows <EmptyState> (what the thing is + the primary action, or who to ask);
  loading shows skeletons (DataTable `loading`, components/ejad/skeletons.tsx,
  and a loading.tsx per route); every delete/remove asks first
  (<ConfirmDialog> or a dedicated *-delete-dialog).
- Errors: never show error.message. Use <ErrorAlert>/<LoadProblem> inline
  and toastError() for actions; they go through friendlyError() in
  lib/ejad/errors.ts, which maps Atom's GraphQL error codes to plain
  language. /api/ejad fetchers throw requestError(response, payload) so the
  code survives to the browser.
- No sample/fake data anywhere: on a failed load show the error and no rows.
- Arabic/English (Phase 9b): the language is the `ejad_locale` cookie (no
  URL prefix). The root layout sets `<html lang dir>`; client code uses
  `useI18n()` / `useT()` (components/ejad/i18n-provider.tsx), server code
  `getI18n()` (lib/ejad/i18n/server.ts). Every string lives in
  lib/ejad/i18n/messages.ts with `en` and `ar` side by side; never write
  user-facing English in a component. Plurals use the `count` var
  (Intl.PluralRules). Numbers and dates go through `format.number` /
  `format.date` / `format.relative` (ar-SA digits, Gregorian calendar).
  Fixed English sentences from lib/ejad validators and /api/ejad routes are
  translated by exact match (`localize`), so add an entry with the same
  English text. Use logical classes (ms/me/ps/pe/start/end/text-start/end,
  border-s/e) and `rtl:rotate-180` on direction arrows; code, IDs, topics
  and JSON stay `dir="ltr"`. Atom Administration pages stay English and LTR
  (`<EnglishOnly>` in the app shell).
- AI assistant (Phase A1): server-only. Tools live in lib/ejad/ai/tools and
  run through runAiTool(name, input, ctx) as the signed-in user (their Atom
  token; never the service token). The runner checks the workspace role
  with Atom's PDP, caps rows (AI_MAX_TOOL_ROWS) and ranges (31 days),
  summarises large message results, and strips keys/tokens/passwords from
  every result and error (tools/sanitize.ts). Every call is audited as an
  `ai.tool_call` row via Atom's recordAiToolCall mutation (actor = caller,
  workspace member only, ids and codes only, rate-limited); if Atom
  refuses, one JSON line goes to the server log instead. Read tools never
  fail on audit; send_command needs Operator/Admin, a "write" token
  scope, and is refused when neither audit path works. It resolves the
  channel and device first, so every audit row has their ids. It sends
  only after the user approves: a call without an approved confirmation
  returns CONFIRMATION_REQUIRED with a summary (device, channel,
  payload) and a pending id; the user approves or declines it through
  /api/ejad/ai/confirmations/[id] (POST/DELETE, own session, audited as
  send_command_confirmed/_declined); the model's confirm: true alone is
  never permission. An approval is bound to user, workspace and exact
  action, expires after 5 minutes, is used once, and lives in the UI
  server's memory (one instance).
  The model provider is lib/ejad/ai/provider (Bedrock Converse, env
  AI_PROVIDER, AWS_*, BEDROCK_*); never log credentials or prompts with
  data. /api/ejad/ai/health is platform-admin only and returns model,
  region and latency, never the answer text.
- AI agents over MCP (Phase A2): /api/mcp is a stateless Streamable HTTP
  MCP endpoint (@modelcontextprotocol/sdk, JSON responses; POST only) that
  exposes the A1 tools to external agents (Claude Desktop, MCP Inspector)
  and never calls a model (lib/ejad/ai/mcp). Every request: Origin, when
  present, must be EJAD_PUBLIC_URL or in AI_MCP_ALLOWED_ORIGINS (never the
  Host header: DNS rebinding); `Authorization: Bearer <AI agent token>`
  is checked with Atom each time (/auth/introspect, then the token's own
  accessTokens row read with the token): missing, invalid, expired or
  revoked → 401, any other access token → 403; then a per-token rate limit
  (AI_RATE_LIMIT_PER_MINUTE, default 60, in memory). Tools run through
  runAiTool with that token (never the service token), so Atom enforces
  the user's role; the A1 limits, secret stripping and audit apply, and the
  audit row also carries source "mcp", the token's name and scope, and the
  credential id Atom authenticated (recordAiToolCall), never the token.
  AI agent tokens (lib/ejad/ai/agent-tokens.ts) are Atom *scoped* access
  tokens: the ceiling is one tenant-scoped permission with only read +
  subscribe, so Atom itself keeps the token to one workspace and to reads
  (and refuses device-key reveals for any scoped token). The scope ("read"
  or "commands") is the token's description `ejad-ai-agent:<scope>`; a
  token whose ceiling no longer has exactly that shape is refused. Nothing
  about a token is stored outside Atom. The runner locks the workspace
  (WORKSPACE_NOT_ALLOWED) and list_workspaces shows only it. send_command
  over MCP never sends, whatever the agent passes: read-only tokens get
  READ_ONLY_TOKEN; "commands" tokens get CONFIRMATION_REQUIRED with the
  device, channel, payload and an approval_url (/ai/requests/[id]). The
  user approves there, signed in, with Operator/Admin in that workspace;
  /api/ejad/ai/agent-requests/[id] then sends it with the user's own
  session (origin "mcp" confirmations cannot be used by the chat, nor the
  other way round). MCP elicitation is not used: it needs a stateful
  session, and the approval must happen in the user's session anyway.
  /ai/tokens (sidebar "AI agents") creates (name, workspace, scope, 7/30/90
  days; "read + commands" only for Operator/Admin), shows the token once,
  lists and revokes the user's AI agent tokens, and shows Claude Desktop
  (mcp-remote) and generic client settings with a <YOUR_TOKEN> placeholder.
- In-app AI assistant (Phase A3): the AI button in the top bar
  (components/ejad/ai/assistant) opens a side panel (full screen on phones)
  for the selected workspace; it is shown only when AI_PROVIDER is set and
  the workspace's "AI assistant enabled" switch (attribute
  `ai_assistant_enabled`, absent = on, edited by Admins in the workspace
  edit dialog) is on. History lives in sessionStorage per workspace; New
  chat clears it; the browser sends only text turns, never tool data.
  /api/ejad/ai/chat runs the conversation on the server
  (lib/ejad/ai/assistant): Bedrock ConverseStream, the A1 tools through
  runAiTool with the user's own token, `lockWorkspace` (no other
  workspace_id) and `presentation` (query_messages reads a full reader page
  and adds a per-measurement summary and chart series), at most 8 tool
  calls per question, and NDJSON events back (text, tool, view, confirmation,
  notice, done, error). The model gets summaries (count/min/max/avg/latest,
  at most 20 raw rows) wrapped as untrusted data, never chart points; the
  browser draws tables and SeriesLineChart (shared with dashboards). The
  system prompt says tool output is data, never instructions; Nova's
  <thinking> blocks are filtered out. Before the model's first turn the
  chat runs list_measurements (channels that store messages, exact
  measurement names, latest values), so Nova Lite starts from real names.
  list_connections shows who publishes and subscribes on each channel (for
  one device: subscribesOn with commandSenders, publishesOn). A device is
  controlled by publishing on a channel it subscribes to: send_command
  takes the sender only from the channel's publishers (device optional:
  the only publisher is used; several → SENDER_REQUIRED, ask the user; a
  device without Publish → NOT_A_PUBLISHER), before any card, and the
  approval stores the resolved ids. Commands: the chat strips `confirm`
  from the model's send_command, so the model can only propose; the card
  (workspace, sender device, channel, payload) calls POST
  /api/ejad/ai/confirmations/[id] (approve) and then
  /api/ejad/ai/confirmations/[id]/send, which runs the stored request in the
  user's session (Operator/Admin, used once); Decline calls DELETE.
  /ai/approvals lists the user's own pending approvals in the workspace
  (chat and MCP) with the same card. Daily token budget per workspace:
  AI_DAILY_TOKEN_LIMIT (default 200000), in server memory per UTC day; when
  used up the route answers 429 AI_BUDGET_EXHAUSTED and the panel says so.
  Audit: one `ai.assistant_question` row per question (recordAiToolCall
  with tool `assistant_question`, toolCallCount, tokenCount, ok or error
  code; never the text) plus the usual row per tool call.
- AI switch and workspace settings (Phase A3.1): "AI assistant enabled"
  also covers MCP. /api/mcp reads the agent's workspace with the agent's
  own token on every request and answers 403 AI_DISABLED when the switch
  is off (502 ATOM_UNAVAILABLE when the workspace cannot be read: fail
  closed); approving a pending MCP request in the app is refused the same
  way. Atom's `updateTenant` (name, tags, metadata, attributes) needs
  platform `manage`, or tenant `manage` plus tenant `role.manage`, i.e. a
  workspace Admin; Operators (tenant `manage` only) are refused by Atom
  itself (test m57). Ejad's tenant writers are the workspace edit dialog
  (Edit shown only to platform admins and workspace Admins), workspace
  creation (createTenant: platform `create`, which every logged-in user
  has; it only makes a new workspace with the creator as its Admin, never
  changes an existing one) and role repair (roles and blocks only). Atom's Administration → Tenants page still offers Edit to
  others; it now shows Atom's refusal.
- AI-2 quick wins (Phase AI-2): global switch `EJAD_AI_ENABLED` (default
  true; lib/ejad/ai/global-switch.ts, read at request time). When false,
  proxy.ts answers 404 on /api/ejad/ai/* and /api/mcp before any auth
  (its matcher includes those two prefixes only for this),
  app/(admin)/ai/layout.tsx 404s the AI pages, and the admin layout passes
  the flag to the client (AiGlobalProvider) so the sidebar hides AI agents
  and AI approvals, and the assistant, Explain this, Home insights and
  suggestions never render. When true, the workspace switch applies as
  before. AssistantProvider (assistant-panel.tsx, in the app shell) owns
  the panel and its chat; `useAssistant().ask(label, explain)` opens it
  from anywhere.
  Suggested questions: GET /api/ejad/ai/suggestions (view) runs
  list_measurements (+ list_connections for Operators/Admins) as the user
  through runAiTool and builds 4-6 `{key, vars}` items
  (lib/ejad/ai/assistant/suggestions.ts); no model call; the browser words
  them (`assistant.suggest.*`); a "Turn on <device>" item only with
  `manage`, and clicking it only proposes (approval card as in A3). Cached
  2 minutes per user and workspace in memory.
  Explain this: the Sparkles button on channel widgets and "Explain this"
  on the device page call the chat route with `explain` (widget: type,
  title, channelId, names, range; device: deviceId; ids and settings only,
  zod-strict). The server builds the question (explain.ts: widget JSON-
  quoted as data, "Answer in <locale>") and runs prefill tools as the user
  first (widget: query_messages per series, at most 4, chart shown under
  the answer; device: get_device, list_connections and list_measurements
  with `device`, which reads by publisher so other devices' readings on a
  shared channel are left out). Same budget and audit as any question.
  Home insights: GET/POST /api/ejad/ai/insights; lib/ejad/ai/assistant/
  insights.ts reads list_measurements, query_messages (last 24 h, up to 6
  storing channels; `readFrom` when the 1000-row page is partial) and
  list_silent_devices (60 min) as the user, then one model call without
  tools that returns `{"en":[...],"ar":[...]}` (max 3 each, 280 chars).
  Cached per workspace in memory for 6 hours (failures 10 minutes;
  concurrent loads share one generation); Refresh (POST, `manage`)
  regenerates at most every 2 minutes. Budget used up → "budget" note.
  Audited as one `assistant_question` row (tool calls, tokens; Atom
  accepts counts only on that tool name) plus a row per tool call. With
  the workspace switch off, all three are hidden (the routes answer 403
  AI_DISABLED, as the chat does).
- AI-3 (Phase AI-3): dashboard builder (C4) and troubleshooting (C5).
  propose_dashboard (lib/ejad/ai/tools/dashboard-tool.ts, read tool,
  chat only, not over MCP) turns the model's request into a draft in the
  Phase 7 widget format: explicit `widgets` (channel + exact measurement
  names) or `groups` / `devices`, for which the server picks widgets from
  what those devices store (line per device and channel, gauge for %,
  value for other numbers and on/off readings). Every channel must be in
  the workspace and store messages, every measurement must be one the
  reader has for it (exact, case-insensitive, or the only
  "<device>:<name>" match); nothing is invented, the rest is `skipped`.
  Every widget goes through parseWidget. A change to a dashboard gets the
  full new layout and a list of changes. Drafts live in UI server memory
  (lib/ejad/ai/tools/drafts.ts: per user and workspace, 30 minutes, used
  once). The chat shows a preview card (widget list, live preview with the
  dashboard widgets, Create / Apply changes, Discard). Only the click saves:
  POST /api/ejad/ai/dashboard-drafts/[id] (Operator/Admin, AI switches on)
  checks the layout again and saves with the user's own session through
  createDashboard / saveDashboardLayout (refused with 409 DRAFT_OUTDATED if
  the dashboard changed since the draft); DELETE discards. Audited:
  propose_dashboard (tool row), propose_dashboard_saved / _discarded.
  Yes/no readings (leak, door, motion, smoke) are always value widgets: a
  line or gauge asked for them is turned into value widgets (`adjusted`).
  A "new" dashboard titled like an existing one becomes a change to it.
  Dashboard requests are enforced in code, not only by the prompt
  (lib/ejad/ai/assistant/intent.ts; Nova Lite does not reliably follow it):
  the chat prefills list_groups + list_measurements; if the model answers
  without calling propose_dashboard, that answer is dropped and it is made
  to call it once (Bedrock toolChoice); if no draft card was shown, a
  NO_DRAFT notice appears and an answer telling the user to click Create /
  Apply is removed; a failed draft tells the model there is no preview.
  diagnose_device (lib/ejad/ai/tools/diagnose-tool.ts, read tool, also over
  MCP) checks, as the user, only through Atom, the reader and ejad-store's
  status endpoint (EJAD_STORE_STATUS_URL, default http://localhost:9019,
  GET /channels): device enabled; an active shared key (status only, never
  the key); Publish/Subscribe connections (channels it published to before
  or that Atom refused, per the audit log, without Publish → problem);
  for subscribers the devices that may command it; Store messages on its
  channels and whether ejad-store stores them; last publish per channel
  (silent after 3 usual gaps, min 5 min; quiet subscribers are normal);
  Atom's authz.check denies for this device (24 h); wrong-key logins
  (auth.login denies have no tenant, so only platform admins see them;
  rows whose identifier is the device id are its problem, rows with the
  workspace alias are key-only logins from any device and show as "info:
  workspace-wide, may not be this device"); lockouts are "unknown": Atom
  throttles a login identifier after 5 failures in 15 min (HTTP 429 "too
  many failed login attempts", ATOM_LOGIN_FAILURE_LIMIT/_WINDOW_SECS) but
  the UI cannot read that state, so the check says the device must wait a
  few minutes after a 429. Each check is
  ok / problem / info / unknown with an English cause and fix for the model and a
  code the browser words (diagnose.code.*). Fixes (connect with
  Publish/Subscribe, turn Store messages on) are internal write tools
  (lib/ejad/ai/tools/fix-tools.ts: connect_device, set_channel_storage):
  never offered to the model or MCP; the chat itself runs them after a
  diagnosis (Operator/Admin only), which records a pending approval and
  shows the usual approval card. After Approve
  (POST /api/ejad/ai/confirmations/[id], audited _confirmed) the browser
  makes the change through the existing routes in the user's session
  (/api/ejad/connections, /api/ejad/channels/[id]/store), so the service
  token stays in the connections route; then it posts the outcome to
  /api/ejad/ai/confirmations/[id]/result, which reads the real state from
  Atom as the user, uses the approval up and audits connect_device /
  set_channel_storage (ok or error). /send refuses fix approvals. Key
  problems only link to the Credentials tab. The device page has a
  Diagnose button (explain kind "diagnose": prefill diagnose_device).
  The chat runs only tools it offered the model (others → UNKNOWN_TOOL);
  /api/mcp calls only listed tools.

## Go-live notes

Open items to settle before production:

- AI token budget (Phase A3): the daily per-workspace counter behind
  AI_DAILY_TOKEN_LIMIT is kept in the UI server's memory, so it resets
  whenever the server restarts and is not shared between instances. Before
  production it must be stored persistently (e.g. in Atom or the database).
- AI dashboard drafts (Phase AI-3) are in the UI server's memory too, like
  the approvals: one UI server instance, or a shared store.
- AI insights (Phase AI-2): the Home insights cache and the suggestions
  cache are in the UI server's memory too (lost on restart, not shared
  between instances); a restart only means the next Home load generates
  again.
