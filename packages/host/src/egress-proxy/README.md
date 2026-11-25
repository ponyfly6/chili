# Managed egress proxy

Implements the `internet` grant of the permission design (§5, §5.1, acceptance
N3). It also implements `lan` grants on platforms whose sandbox cannot allow a
LAN address directly; on macOS (Seatbelt) the feature is `partial`, as explained
below. An approved target never opens the network to the sandbox. It opens **one
loopback port** owned by the Host. The proxy behind that port dials only what the
grant allows:

- **internet**: public addresses, excluding the host's own networks.
- **lan**: exactly the approved `address:port` pairs.

Loopback and Unix sockets keep their own grant kinds.

Code: `packages/host/src/egress-proxy/`. It uses only Bun/Node built-ins. Import
it from inside `@chili/host` as `./egress-proxy/index.js`; it is not re-exported
from the package root yet.

## API

```ts
import { applyEgressProxyEnv, createEgressProxyManager } from "./egress-proxy/index.js";

const egress = createEgressProxyManager({
  onConnection: (record) => log(record),
  avoidPorts: () => activeLoopbackGrantPorts(), // never place a proxy on one of these
});

// One grant per lease, opened after approval and before spawn.
const grant = await egress.openGrant({ leaseId });                        // internet (default)
const lan = await egress.openGrant({ leaseId, mode: "lan", targets: [{ address: "192.168.1.20", port: 8080 }] });
const both = await egress.openGrant({ leaseId, lanTargets: [{ address: "10.0.0.5", port: 22 }] }); // internet + LAN, one port

grant.port;      // 127.0.0.1:<port>, the grant's identity
grant.env;       // proxy variables to overlay on the child env
grant.ssh;       // { status: "proxied", tool, proxyCommand } | { status: "unavailable", reason }
grant.grants;    // SandboxGrantSummary[] for PreparedSandboxLaunch.grants
grant.recentConnections(); // last 100 EgressConnectionRecord
await grant.close();       // stop listening and drop every live connection (idempotent)

egress.reservedPorts();    // every port a proxy currently listens on
egress.isHostOwnedPort(p); // same question for one port
await egress.close();      // Host shutdown: closes every grant; later openGrant rejects
```

- **One grant per lease.** `openGrant` rejects a `leaseId` that already has an
  open grant. Once that grant is closed, the lease can open a new one. A command
  holding both an internet and a LAN grant uses **one** grant with `lanTargets`,
  so its single proxy env covers both.
- **Validation runs before listening.** The lease, mode, `noProxy` entries and
  LAN targets are checked before any socket opens. If something fails after the
  socket is listening, that listener is closed and unregistered again.
- **Injectable options** (for tests): `resolver`, `isPublicAddress`, `connect`,
  `limits`, `sshTool` (`null` turns SSH routing off; an unsafe tool throws when
  the manager is created), `networkInterfaces`, `localNetworkCacheMs`,
  `avoidPorts`, and `recentRecordLimit`.
- **`egressProxyEnv(port, { host?, noProxy?, sshTool?, scope? })`** builds the
  same `{ env, ssh, grants }` without a manager. Linux uses it when the
  in-netns address differs from the Host's (see below). `host` must be an IP
  literal.
- **`applyEgressProxyEnv(baseEnv, grant)`** removes inherited proxy settings
  from `baseEnv` (`*_PROXY` in any case, `npm_config_*proxy`, `YARN_*`,
  `BUNDLE_*`, `PIP_PROXY`, `DOCKER_*`, `GIT_SSH_COMMAND`, `NODE_USE_ENV_PROXY`),
  then overlays the grant's variables. `stripInheritedProxyEnv(env)` does only
  the removal; use it for launches without a proxied grant too.

## Integration contract (core / seatbelt / linux / windows)

**core (execution plan, runner, leases, §5.2)**

1. If the approved plan contains `internet`, or `lan` targets that the backend
   serves through the proxy, call `openGrant` once for the process tree's lease:
   - `internet` only: `{ leaseId }`
   - LAN only: `{ leaseId, mode: "lan", targets }`
   - both: `{ leaseId, lanTargets }`

   Do this before `prepareLaunch`, including for background processes.
2. Set `SandboxPolicy.network.egressProxy = { port: grant.port, leaseId }`.
3. Set the launch env to `applyEgressProxyEnv(env, grant)`. Append `grant.grants`
   to `PreparedSandboxLaunch.grants`. If `grant.ssh.status` is `unavailable`,
   git over SSH has no network; say so on the card or in diagnostics.
4. **Port hygiene.** Refuse any `loopback` grant whose port satisfies
   `egress.isHostOwnedPort(port)`; otherwise a loopback grant could borrow
   another lease's proxy. Pass `avoidPorts` so a new proxy is never placed on an
   active loopback grant's port. On a conflict the manager closes the socket and
   retries, up to 16 times. Audit records still attribute traffic to a lease
   only by the proxy port.
5. If the command also has separately approved `loopback` targets, pass them as
   `noProxy` (for example `["localhost", "127.0.0.1", "::1"]`). The proxy refuses
   loopback, so leaving `NO_PROXY` empty breaks those grants.
6. Teardown follows §5.2: freeze new processes, kill the tree, then call
   `grant.close()` (it destroys every tunnel and frees the port), then release the
   lease. Policy tightening and Host shutdown (`egress.close()`) take the same path.

**seatbelt (macOS)**: allow only `(allow network-outbound (remote ip "localhost:<port>"))`
for `egressProxy.port`. Add no inbound rule and no DNS. The clients never resolve
names themselves: HTTP proxies and `socks5h://` send the name to the proxy, and
`nc -X 5` sends a SOCKS5 domain address.

**LAN on macOS.** Seatbelt cannot allow LAN addresses, so `lan` grants go
through this proxy and the backend reports `lan: "partial"`. Only proxy-aware
TCP clients (HTTP, HTTPS, SOCKS5) reach the target. UDP, mDNS and inbound
connections are unavailable, and the grant summary says so.

**linux (bwrap netns)**: bridge Host `127.0.0.1:<port>` into the netns. If the
bridge listens on the netns `127.0.0.1` with the **same port number**, use
`grant.env` unchanged. If not, use `egressProxyEnv(bridgePort, { host, noProxy, scope })`
for the env and summaries, and still call `grant.close()` for the lifecycle.

**windows**: allow only `127.0.0.1:<port>` (WFP). No SSH route is detected on
Windows (there is no fixed system path for a netcat), so `grant.ssh` is
`unavailable`.

## Environment

| Variable | Value |
|---|---|
| `HTTP_PROXY`, `http_proxy`, `HTTPS_PROXY`, `https_proxy` | `http://127.0.0.1:<port>` |
| `ALL_PROXY`, `all_proxy` | `socks5h://127.0.0.1:<port>` (the proxy resolves names) |
| `NO_PROXY`, `no_proxy` | empty, or the validated `noProxy` list (no commas, spaces or quotes) |
| `NODE_USE_ENV_PROXY` | `1` (Node ≥ 24 `http`/`fetch` only honour `*_PROXY` with it) |
| `GIT_SSH_COMMAND` | `ssh -o 'ProxyCommand=/usr/bin/nc -X 5 -x 127.0.0.1:<port> %h %p'`; Linux may use `nc.openbsd -X 5 -x …` or `ncat --proxy-type socks5 --proxy … --proxy-dns remote %h %p` |

Each value is shell-quoted for both shell layers: git's `sh` and ssh's
ProxyCommand shell. `%h` and `%p` are expanded by ssh from the destination the
sandboxed command chose. A hostile name can at most run code in that same
sandbox, so it is not an escalation.

The HTTP proxy and SOCKS5 share one port. The proxy decides which protocol a
connection uses from its first byte (`0x05` means SOCKS5).

**SSH tool detection** never consults `PATH`.
- macOS: `/usr/bin/nc`.
- Linux, looking only in `/usr/bin` and then `/bin`: `nc.openbsd`, then `ncat`,
  then `nc` whose symlink target is `nc.openbsd` or `ncat`.
- A plain `nc` file is probed with `nc -h`, and only if it is at one of those
  fixed paths, root-owned, and not group/world-writable, as is every directory
  above it.
- Nothing else is executed.

## Policy

**internet**
- Refused special-purpose blocks:
  - unspecified, "this network", loopback, RFC 1918, CGNAT `100.64/10`, link-local
  - IETF protocol assignments, documentation, benchmarking, deprecated 6to4 relay
  - multicast, broadcast, `240/4`
  - `::1`, `::/96`-compatible, `fc00::/7`, `fe80::/10`, `fec0::/10`, `ff00::/8`
  - Teredo and `2001::/23`, `100::/64`, NAT64 local-use, SRv6 SIDs, everything
    outside `2000::/3`
  - zoned addresses
- Mapped, NAT64 and 6to4 addresses are judged by the IPv4 address they embed.
- **The host's own networks are refused**, even when an address is globally
  routable. This covers every interface address and every directly attached
  subnet, from the interface prefix (IPv6 at least /64), so a public IPv4 on the
  host or an IPv6 GUA neighbour is refused. The interface table is read at most
  every 2 s, and the policy is checked again right before each dial.
- `localhost` and `*.localhost` are refused without a DNS lookup.

**lan**
- Only the approved literal `address:port` pairs. Addresses are compared in
  canonical form: lower-case compressed IPv6, IPv4-mapped compared as IPv4, and
  the zone kept.
- Approvable addresses are private (RFC 1918), link-local (`169.254/16`, or
  `fe80::/10` with a `%zone`) and ULA. Loopback, CGNAT, public addresses, host
  names and the host's own interface addresses are rejected at `openGrant`.
- A host name in a request passes only if it resolves to an approved address,
  and only that address is dialed.

**Both modes**
- **DNS rebinding.** Each connection resolves once and the proxy dials the
  admitted IP literals.
- **DNS budget.** At most `maxConcurrentDnsLookups` lookups run across the whole
  manager. A lookup keeps its slot until it really ends, even after the
  connection's DNS timeout. Over the limit, new connections fail at once
  (`503` / SOCKS `0x01`, reason `dns_overloaded`).
- **One request per forward connection.**
  - The request head and its framed body (Content-Length or chunked, tracked to
    the last chunk and trailers) go upstream. Later client bytes, such as
    pipelined requests, are dropped.
  - The first final response is framed (Content-Length, chunked, or until the
    origin closes), relayed with `Connection: close`, and then the connection
    ends.
  - Ambiguous request framing gets `400`: CL + TE, duplicate CL, a coding other
    than `chunked`, or an invalid CL.
  - `Connection`-listed tokens never remove `Content-Length`,
    `Transfer-Encoding` or `Host`.
  - `101 Switching Protocols` switches both directions to raw.
- Forward requests are rewritten to origin form. `Proxy-Authorization`,
  `Proxy-Connection`, hop-by-hop headers and URL userinfo are dropped, and `Host`
  is set from the URI. The proxy does not follow redirects; a client that
  follows one opens a new connection, which is admitted again.
- Refusals are answered in the client's protocol:
  - HTTP gets `403/400/431/502/503/504/505` with `X-Chili-Egress-Reason`.
  - SOCKS5 gets reply `0x02` (policy), `0x04` (DNS), `0x05` (refused), `0x06`
    (timeout), `0x07` (BIND / UDP ASSOCIATE), `0x08` (address type), or `0x01`
    (busy).

## Limits (`DEFAULT_EGRESS_PROXY_LIMITS`)

| Limit | Default | When exceeded |
|---|---|---|
| `maxConnectionsPerGrant` | 128 | the new socket is closed on accept, nothing is read or dialed, and the record says `connection_limit` |
| `handshakeTimeoutMs` | 10 s | silent or SOCKS clients are closed; a partial HTTP head gets `408` |
| `dnsTimeoutMs` | 5 s | `504` / SOCKS `0x04`; the lookup keeps its slot until it ends |
| `maxConcurrentDnsLookups` | 32 per manager | `503` / SOCKS `0x01` at once |
| `connectTimeoutMs` | 10 s per address | the next admitted address is tried; at most `maxConnectAttempts` (4) |
| `idleTimeoutMs` | 300 s | a tunnel with no bytes in either direction is closed (`closeReason: idle_timeout`) |
| `maxHeaderBytes` | 32 KiB | `431`; this also caps bytes buffered before the tunnel opens |

## Diagnostics

`EgressConnectionRecord` holds:
- `leaseId` and `connectionId`
- `protocol`
- `target` (host and port only)
- `address` (the dialed IP)
- `decision`, `reason`, and `closeReason` (including `response_complete` and
  `protocol_error`)
- rejected answers with their range (`local-network`, `not-approved`, …)
- byte counts and timing

The record never holds paths, queries, headers or bodies. A client-supplied host
that looks like a URL is reduced to its host part, then to printable ASCII. This
also applies when the port is invalid.

## Limitations

- **Clients that ignore proxy settings stay offline.** A program that opens raw
  sockets, ignores `*_PROXY`, or uses UDP/QUIC/mDNS cannot get out under these
  grants. The sandbox only allows the proxy port, so this fails safe. The
  enforcement is in the sandbox backends, not here.
- The proxy handles TCP only: no UDP, no SOCKS5 BIND/UDP ASSOCIATE, no
  `git://`, and no inbound connections. It does not chain to an upstream
  corporate proxy.
- Bun's `node:net` ignores `allowHalfOpen` on accepted sockets. A client that
  half-closes and then waits for the reply loses the tunnel.
- `GIT_SSH_COMMAND` takes precedence over the user's `core.sshCommand` and any
  inherited `GIT_SSH_COMMAND`.
- The proxy listens on IPv4 loopback only.

## Tests

- `address-policy.test.ts`: classification, admission, DNS budget, sanitizing.
- `local-networks.test.ts`: interface subnets, plus this machine's real
  interfaces.
- `env.test.ts`: env, quoting through two real shell layers, and tool detection
  with the real root-ownership check.
- `manager.test.ts`, `review-regressions.test.ts`, `lan-mode.test.ts`: real
  sockets. Simulated public or LAN destinations map to local origins; every
  other dial lands on a trap whose connection count must stay 0.
- `clients.test.ts`: real `curl` and `ssh` through the injected env.

No test leaves `127.0.0.1`.
