# Managed egress proxy

Implements the `internet` grant of the permission design (§5, §5.1, acceptance
N3). An approved `{ kind: "internet" }` target does not open the network to the
sandbox. It opens **one loopback port** owned by the Host, and that proxy only
dials public internet addresses. Loopback, LAN and Unix sockets still need their
own grants.

Code: `packages/host/src/egress-proxy/`. It uses only Bun/Node built-ins. Import
it from inside `@chili/host` as `./egress-proxy/index.js`; it is not re-exported
from the package root yet.

## API

```ts
import { applyEgressProxyEnv, createEgressProxyManager } from "./egress-proxy/index.js";

const egress = createEgressProxyManager({ onConnection: (record) => log(record) });

// One grant per lease, opened after approval and before spawn.
const grant = await egress.openGrant({ leaseId, noProxy: approvedDirectTargets });
grant.port;      // 127.0.0.1:<port>, the grant's identity
grant.env;       // proxy variables to overlay on the child env
grant.ssh;       // { status: "proxied", tool, proxyCommand } | { status: "unavailable", reason }
grant.grants;    // SandboxGrantSummary[] for PreparedSandboxLaunch.grants
grant.recentConnections(); // last 100 EgressConnectionRecord
await grant.close();       // stop listening and drop every live connection (idempotent)

await egress.close();      // Host shutdown: closes every grant; later openGrant rejects
```

- `openGrant` rejects a `leaseId` that already has an open grant. Once the old
  grant is closed, the lease can open a new one.
- Options are injectable for tests: `resolver`, `isPublicAddress`, `connect`
  (upstream connector), `limits`, `sshTool` (`null` turns SSH routing off), and
  `recentRecordLimit`.
- `egressProxyEnv(port, { host?, noProxy?, sshTool? })` builds the same
  `{ env, ssh, grants }` without a manager. Linux uses it when the in-netns
  address differs from the Host's (see below).
- `applyEgressProxyEnv(baseEnv, grant)` removes inherited proxy settings from
  `baseEnv` (`*_PROXY` in any case, `npm_config_*proxy`, `YARN_*`, `BUNDLE_*`,
  `PIP_PROXY`, `DOCKER_*`, `GIT_SSH_COMMAND`, `NODE_USE_ENV_PROXY`), then
  overlays the grant's variables. `stripInheritedProxyEnv(env)` does only the
  removal. Use it for launches without an internet grant too, so a user's
  corporate `HTTP_PROXY` does not point the child at an address the sandbox
  blocks.

## Integration contract (core / seatbelt / linux / windows)

**core (execution plan, runner, leases, §5.2)**

1. If the approved plan contains an `internet` target, call
   `openGrant({ leaseId })` with the process tree's lease. Do this before
   `prepareLaunch`, and only once per lease, even for background processes.
2. Set `SandboxPolicy.network.egressProxy = { port: grant.port, leaseId }`.
3. Set the launch env to `applyEgressProxyEnv(env, grant)`. Append `grant.grants`
   to `PreparedSandboxLaunch.grants`. Use `grant.ssh.status` when building the
   card or diagnostics: if it is `unavailable`, git over SSH will not have network.
4. If the same command also has `loopback`/`lan` grants, pass those targets as
   `noProxy` (for example `["localhost", "127.0.0.1", "::1"]` or
   `["192.168.1.20"]`). Proxy-aware clients then reach them directly. The proxy
   itself always refuses them, so leaving `NO_PROXY` empty breaks those grants.
5. Teardown follows §5.2: freeze new processes, kill the tree, then call
   `grant.close()` (it destroys every tunnel and frees the port), then release the
   lease. Policy tightening and Host shutdown (`egress.close()`) take the same path.
6. `onConnection` gets one record per client connection when it ends. Forward it
   to Host diagnostics or the process lease view.

**seatbelt (macOS)**: allow only `(allow network-outbound (remote ip "localhost:<port>"))`
for `egressProxy.port`. Add no inbound rule and no DNS. The clients never resolve
names themselves: HTTP proxies and `socks5h://` send the name to the proxy, and
`nc -X 5` sends a SOCKS5 domain address. SSH runs `/usr/bin/nc` from the
ProxyCommand, so it has to be executable inside the profile. It is under the
read-all root.

**linux (bwrap netns)**: bridge Host `127.0.0.1:<port>` into the netns. If the
bridge listens on the netns `127.0.0.1` with the **same port number**, use
`grant.env` unchanged. If not, use `egressProxyEnv(bridgePort, { host, noProxy })`
for the env and summaries, and still call `grant.close()` for the lifecycle. The
SSH tool is detected on the Host (`nc.openbsd`, then `ncat`, then an
OpenBSD-flavoured `nc`). Its absolute path must also exist in the sandbox mount.
When none is found, `GIT_SSH_COMMAND` is not injected and `grant.ssh` /
`grant.grants` say why.

**windows**: allow only `127.0.0.1:<port>` (WFP), as §5.1 asks. SSH routing is
used only when `ncat` is on `PATH`.

## Environment

| Variable | Value |
|---|---|
| `HTTP_PROXY`, `http_proxy`, `HTTPS_PROXY`, `https_proxy` | `http://127.0.0.1:<port>` |
| `ALL_PROXY`, `all_proxy` | `socks5h://127.0.0.1:<port>` (the proxy resolves names) |
| `NO_PROXY`, `no_proxy` | empty, or the `noProxy` list |
| `NODE_USE_ENV_PROXY` | `1` (Node ≥ 24 `http`/`fetch` only honour `*_PROXY` with it) |
| `GIT_SSH_COMMAND` | `ssh -o ProxyCommand='/usr/bin/nc -X 5 -x 127.0.0.1:<port> %h %p'` on macOS; Linux uses `nc.openbsd -X 5 -x …` or `ncat --proxy-type socks5 --proxy … --proxy-dns remote %h %p` |

The HTTP proxy and SOCKS5 share one port. The proxy decides which protocol a
connection uses from its first byte (`0x05` means SOCKS5).

## Policy

- **Public only.** Refused: unspecified and "this network", loopback, RFC 1918,
  CGNAT `100.64/10`, link-local, IETF protocol assignments, documentation
  blocks, benchmarking, deprecated 6to4 relay, multicast, broadcast, `240/4`,
  `::1`, `::/96`-compatible, `fc00::/7`, `fe80::/10`, `fec0::/10`, `ff00::/8`,
  Teredo and `2001::/23`, `100::/64`, NAT64 local-use, SRv6 SIDs, everything
  outside `2000::/3`, and zoned addresses. IPv4-mapped, NAT64 (`64:ff9b::/96`)
  and 6to4 addresses are judged by the IPv4 address they embed. `localhost` and
  `*.localhost` are refused without a DNS lookup. Integer and hex IPv4 spellings
  are refused by whatever they resolve to.
- **DNS rebinding.** Each client connection resolves its host once and drops
  every non-public answer. If no public answer remains, the connection is
  refused. The proxy dials the surviving IP literals directly; the connector
  rejects non-IP input, so no second lookup is possible. All requests inside a
  tunnel go to the IP that was admitted.
- **Redirects.** The proxy does not follow redirects. A forward request is sent
  upstream with `Connection: close`, and the first final response is rewritten
  to `Connection: close`. A client that follows a redirect therefore opens a new
  connection, and that connection is admitted again. One forward connection
  never carries a second origin.
- Forward requests are rewritten to origin form. The proxy drops
  `Proxy-Authorization`, `Proxy-Connection`, hop-by-hop headers and URL
  userinfo, and sets `Host` from the URI. End-to-end headers (`Authorization`,
  `Cookie`, …) pass through untouched.
- Refusals are answered in the client's protocol:
  - HTTP gets `403/400/431/502/504/505` plus `X-Chili-Egress-Reason: <reason>`
    and a short text body.
  - SOCKS5 gets reply `0x02` (policy), `0x04` (DNS), `0x05` (refused), `0x06`
    (timeout), `0x07` (BIND / UDP ASSOCIATE), or `0x08` (address type).
    Authentication-only greetings get `0xFF`; SOCKS4 gets `0x5B`.

## Limits (`DEFAULT_EGRESS_PROXY_LIMITS`)

| Limit | Default | When exceeded |
|---|---|---|
| `maxConnectionsPerGrant` | 128 | the new socket is closed on accept, nothing is read or dialed, and the record says `connection_limit` |
| `handshakeTimeoutMs` | 10 s | silent or SOCKS clients are closed; a partial HTTP head gets `408` |
| `dnsTimeoutMs` | 5 s | the lookup is aborted; `504` / SOCKS `0x04` |
| `connectTimeoutMs` | 10 s per address | the next public address is tried; at most `maxConnectAttempts` (4) |
| `idleTimeoutMs` | 300 s | a tunnel with no bytes in either direction is closed (`closeReason: idle_timeout`) |
| `maxHeaderBytes` | 32 KiB | `431`; this also caps bytes buffered before the tunnel opens |

## Diagnostics

`EgressConnectionRecord` holds:
- `leaseId` and `connectionId`
- `protocol`
- the requested `target` (host and port only)
- the dialed `address`
- `decision` (`allowed` / `denied` / `failed`), `reason`, and `closeReason`
- rejected resolver answers with their range
- `bytesToUpstream` / `bytesFromUpstream`, `startedAt` / `durationMs`

The record never holds request paths, queries, headers (`Authorization`,
`Cookie`, `Proxy-Authorization`) or bodies. Host names supplied by the client are
reduced to printable ASCII.

## Limitations

- **Clients that ignore proxy settings stay offline.** A program that opens raw
  sockets, ignores `*_PROXY`, or uses UDP/QUIC cannot get out under an internet
  grant. The sandbox only allows the proxy port, so this fails safe. The
  enforcement is in the sandbox backends, not here, and cards and diagnostics
  must say so (§5.1).
- The proxy handles TCP only: no UDP, no SOCKS5 BIND/UDP ASSOCIATE, no
  `git://`. It does not chain to an upstream corporate proxy.
- Bun's `node:net` ignores `allowHalfOpen` on accepted sockets. A client that
  half-closes (sends FIN) and then waits for the reply loses the tunnel. Normal
  HTTP, TLS and SSH clients do not do this.
- `GIT_SSH_COMMAND` takes precedence over the user's `core.sshCommand` and any
  inherited `GIT_SSH_COMMAND`. `~/.ssh/config` still applies, but a
  command-line `ProxyCommand` overrides `ProxyJump` for that run.
- The proxy listens on IPv4 loopback only.

## Tests

- `address-policy.test.ts`: classification table and admission.
- `env.test.ts`: env and tool detection.
- `manager.test.ts`: real sockets for every acceptance item. "Public" targets are
  documentation-block IPs that the test marks as public and maps to local
  origins. Every other dial lands on a trap listener whose connection count must
  stay 0.
- `clients.test.ts`: real `curl` (env, `--proxytunnel`, `socks5h`, `-L`) and
  real `ssh` through the injected `GIT_SSH_COMMAND`.

No test leaves `127.0.0.1`.
