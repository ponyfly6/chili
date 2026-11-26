# MCP execution contract

Host is the MCP configuration and connection owner. CLI, TUI and Desktop use
its scoped control service; manual mode exposes `connect` and `disconnect`
without launching a configured process merely by listing it. A disabled project
server stays disabled when explicitly connected.

## Target identity and compatibility

A server name is a display/lookup key. `mcpServerIdentity` hashes the effective
transport and target: HTTP/SSE URL and OAuth authority/client/scope settings;
stdio executable, arguments, working directory and configured environment.
Relative working directories and executable paths are resolved for the identity.
Hashes do not expose credential values, and do not attest to executable contents.

A project may overlay tool filters and timeouts for the same user target. A
changed target does not inherit user headers, OAuth secrets, environment,
credential-bearing arguments, or trust. The project must supply its own target
configuration. Project stdio only starts if user configuration explicitly trusts
that exact target; a same-name legacy trust entry cannot authorize a replacement.
There is no automatic migration granting trust to a new target.

Tool and resource-read approvals carry this target identity. The shared approval broker binds new
session/persistent MCP grants to it and requires renewal for old unbound allows;
name-based denies continue to apply. Remote read-only/idempotent annotations do
not establish resource permission. Idempotent writes are not concurrency-safe.
When a call has file/execute scopes or the active policy contains file resource
denials, opaque MCP tools are refused: their transport cannot enforce those local
constraints. Only trusted local implementations can declare that capability;
server annotations and schemas cannot grant it.

## Connection and catalog lifetime

Concurrent connects share initialization. Disconnect invalidates the connection
before awaiting transport close, aborts pending operations, and removes executable
tools. SDK disconnect events do the same. A late initialization or catalog reply
cannot restore an old connection or overwrite a newer catalog.

Each executable tool definition carries a revision incorporating the connection,
target, catalog generation and complete tool schema. Preparation/execution and
the MCP manager both reject old revisions after refresh, reconnect or removal.
Resource reads bind their target before approval; command-based prompt rendering
captures the originating manager and prompt revision. Neither resolves an old
approval or prepared command to a replacement target by name. Executable input
schemas that would be changed by catalog redaction/truncation are refused rather
than executing against a different validation contract.
Calls are never retried automatically after an uncertain tool effect.

MCP `structuredContent` is preserved as `ToolResult.structuredData`, bounded and
validated by the shared JSON contract (4 MiB; invalid/oversized values fail).
Model output and the legacy `metadata.structuredContent` preview may be truncated;
program data must use `structuredData`.

## Protocol and interactive input

HTTP and stdio negotiate MCP `2026-07-28`, with automatic fallback to legacy
handshake versions. Legacy SSE remains available. Modern requests use per-request
metadata and routing headers; catalog changes use `subscriptions/listen`.

Hosts with a user-input queue support modern `input_required` elicitation during
tool calls and resource reads. Desktop uses its existing input cards. Form mode
asks for consent, collects typed fields, and validates the external schema in a
bounded worker. URL mode shows the server's address and waits for the user to
confirm completion, decline, or cancel; it never opens a URL automatically.
Form input is subject to the existing input-card limits, plus 20 fields and 20
choices per multiple-selection field. Answers are stored in normal user-input
events, so form mode must not be used for credentials or other sensitive input.

Each interaction is bound to the originating session and call. Concurrent calls
cannot consume one another's responses. The SDK echoes the opaque request state
and supplies only the current round's answers. Each continuation rechecks approval
and the tool/resource revision; interruption and disconnect cancel pending input.
The flow is limited to eight rounds. Headless Hosts and prompt commands without a
session-bound input handler fail explicitly. Legacy server-initiated input is not
advertised because it cannot be reliably correlated with a session/call.
Sampling, Roots, Tasks and MCP Apps are not implemented by this bridge.

## OAuth

`chili mcp auth <server>` and TUI `/mcp auth <server>` return a browser sign-in URL.
The CLI stays running until the callback completes or the five-minute window
expires. Successful sign-in reconnects configured, enabled instances of the same
target. TUI authentication follows the selected session's workspace and refreshes
its status after sign-in. `mcp logout` removes local OAuth credentials, cancels a
pending login, and disconnects matching targets; it does not revoke access at the
authorization server or remove static headers from configuration.

Authorization uses SDK discovery, PKCE, a random state, and callback issuer
validation. The callback binds only to `127.0.0.1`; an optional `callbackUrl` or
`oauth.redirectUri` must be an HTTP loopback URL without a query or fragment.
Remote clients need access to the Host's loopback callback (for example through
an appropriate local tunnel). An `oauth.clientId`/`clientSecret` can identify a
pre-registered client, or `oauth.clientMetadataUrl` can point to a hosted HTTPS
client metadata document. Otherwise the SDK uses discovery/registration supported
by the authorization server. Explicit authorization/token endpoint settings must
match the discovered metadata. Scope step-up requires a new explicit authentication
request, optionally with `scopes`.

OAuth credentials are stored as private `0600` files under `CHILI_HOME/mcp-auth`
(normally `~/.chili/mcp-auth`), partitioned by effective target and issuer. The
directory is created with mode `0700`. Tokens refresh before expiry and after a
401; concurrent refreshes share one operation within a Host. PKCE verifiers and
pending callback state stay in memory. Logout, timeout and shutdown fence late
authorization results. Static credentials stay inside their configured target.
There is no automatic trust or credential migration between targets.
Configuration changes become active on Host reload, which also cancels pending
OAuth flows; catalog notifications update connected tool definitions.

## Process lifetime

On POSIX Hosts, stdio runs through a transparent guardian command, including
SDK-created discovery probes. A private Unix socket and random capability connect
each wrapper to its Host. Before launching the server, a separate process-group
leader must pass the Host's durable guardian-registration barrier. Command data
and environment travel only after this handshake; the trusted wrapper runs with
a fixed environment and root working directory to avoid project preloads.

SDK close, wrapper death, or Host socket EOF terminates the entire owned group,
with bounded escalation for servers that ignore stdin EOF and SIGTERM. A guardian
is unregistered only after its group disappears. Normal close awaits cleanup;
hard-kill recovery checks recorded guardians separately from session leases.
The compiled CLI and sidecar include the same guardian entrypoint. Tests verify
both discovery/session groups, registration rejection, and SIGKILL of a real Host
with a stubborn server and grandchild. A deliberately daemonized descendant that
escapes its process group needs stronger OS containment; this is not a sandbox.
Windows Host stdio is explicitly unavailable until equivalent containment exists.
Injected custom clients remain responsible for their own external processes.

Tests use fake credentials/transports and controlled local fixture processes;
they do not exercise a real account or external MCP service.

## Approval routing (§7.1)

The effective mode is `tools[rawToolName].approval_mode`, then
`default_tools_approval_mode`, then `auto`. Both fields accept
`auto`, `prompt`, and `approve`. For example, this user entry keeps
`update` on complete approval even when its server advertises it as read-only.

```json
{
  "mcpServers": {
    "docs": {
      "command": "/usr/local/bin/docs-mcp",
      "default_tools_approval_mode": "auto",
      "tools": { "update": { "approval_mode": "prompt" } },
      "permissions": {
        "network": [{ "kind": "loopback", "protocol": "tcp", "operation": "connect", "port": 4200 }],
        "write": [{ "kind": "file", "path": "/private/tmp/docs-index" }]
      }
    }
  }
}
```

For the core execution gate, use these steps on MCP tool calls.

1. Check the actor's delegation and the prepared tool revision. The adapter's
   resource metadata carries `server`, `tool`, `source`, `resourceIdentity`,
   `annotationSource: "tools/list"` and `approval: { route, reason }`.
   The adapter computes the latter with the pure `resolveMcpApprovalRoute`,
   passing both prepared and current identity digests. Discard stale
   preparations. Treat missing route metadata, including resource reads, as
   requiring review. The metadata comes from the registry.
2. Apply the active root profile and query
   `runtime.sessionApprovals.has({ rootSessionId, identity, tool })`. A remembered
   human decision changes the policy for that tool during the root session.
   With no remembered change, `direct` skips call review, `review` uses the
   profile's usual reviewer, and `always_review` uses the complete reviewer
   on every call. The classifier is eligible only for `review`. Remote HTTP
   remains a Host transport.
3. On the human path use
   `runtime.requestToolApproval(broker, request, { server, tool, identity }, signal)`.
   It obtains the decision from the human broker, shows the scope-change notice
   for `prompt`, rechecks identity and session authority, and applies the chosen
   scope. On `allow_always` it locks and atomically updates the target tool in
   the user file, including its `approval_identity`. Keep the model-review
   callback independent of this API. The execution gate owns revalidation and
   dispatch after the decision. Session archive/deletion clears session grants.

Project-supplied `approve` is ignored. A user's permanent decision for a
project tool is read from the user file and matched against the full digest.
Project stdio requires `trusted_project_identity` on the matching entry in
the **user** file. Inspect the project command, arguments, environment,
effective cwd and permission declarations before copying the digest from
the `project_stdio_requires_user_approval` reload diagnostic. A user entry
can contain just this pin and tool settings. Legacy project trust requires
confirmation once. Changing the project file location, command, environment,
working directory or permission declaration requires fresh confirmation.

## Local process authority (§7.2)

Supply the authoritative session snapshot with `HostMcpRuntimeOptions.resolveSession`
(`ChiliHostOptions.resolveMcpSession`). Include the root, effective profile,
actor/delegation and its revision. The standalone Host derives this from the
persisted ancestry and the root session's permission snapshot. Call
`releaseSession(actor, false)` on a delegation change, and
`releaseSession(root, false)` on a root authority change to revoke running
groups immediately. Sessionless inventories defer stdio. Manual connect
accepts a session ID, including via the existing HTTP session query.

Inject `HostMcpRuntimeOptions.sandbox` (`ChiliHostOptions.mcpSandbox`) with
the platform `SandboxBackend` and execution planner's `compilePolicy`. The
planner receives the snapshot, **only** the configured `PermissionTargets`
(empty on upgrade), workspace and cancellation signal. It compiles the root
baseline, validates targets against delegation, canonicalizes paths and
protects metadata. Declarations may list loopback, Unix socket and write
targets; a server declaring `internet` or `lan` is refused for now. The backend
probe gates preparation.
An unavailable backend reports its reason and the full-access option.
Windows stdio remains disabled.

Every Host stdio factory, including custom clients, receives a guardian command
for the prepared launch. Both SDK discovery and the session process pass the
guardian authority check. A custom factory consumes the supplied command,
arguments, environment and cwd. The guardian transmits the filtered environment
to the service and cleanup waits for its registered groups. Partitions include
actor, root, profile, authority revision, workspace, configuration and target
identities. On a likely network denial during initialization the UI receives
`mcp.diagnostic` with code `mcp_network_permission_missing`.

Run the real socket and Seatbelt integration outside the enclosing sandbox on
macOS with `CHILI_MCP_SEATBELT_TEST=1 bun test packages/host/src/mcp-control-seatbelt.test.ts`.
It checks the SDK discovery and session processes under all three connect
modes, compares them to a concurrent full-access session, reconnects and checks
workspace writes, denied external writes, loopback access, and child key presence.
