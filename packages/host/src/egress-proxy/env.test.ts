import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyEgressProxyEnv,
  detectSshProxyTool,
  egressProxyEnv,
  isRootOwnedExecutable,
  normalizeNoProxy,
  shellQuote,
  stripInheritedProxyEnv,
} from "./env.js";

const NC = { kind: "openbsd-nc", path: "/usr/bin/nc" } as const;

describe("egressProxyEnv", () => {
  test("points HTTP(S) at the HTTP proxy, ALL_PROXY at socks5h, empties NO_PROXY, and routes SSH via nc", () => {
    const result = egressProxyEnv(41234, { sshTool: NC });
    expect(result.env).toEqual({
      HTTP_PROXY: "http://127.0.0.1:41234",
      http_proxy: "http://127.0.0.1:41234",
      HTTPS_PROXY: "http://127.0.0.1:41234",
      https_proxy: "http://127.0.0.1:41234",
      ALL_PROXY: "socks5h://127.0.0.1:41234",
      all_proxy: "socks5h://127.0.0.1:41234",
      NO_PROXY: "",
      no_proxy: "",
      NODE_USE_ENV_PROXY: "1",
      GIT_SSH_COMMAND: "ssh -o 'ProxyCommand=/usr/bin/nc -X 5 -x 127.0.0.1:41234 %h %p'",
    });
    expect(result.ssh).toEqual({ status: "proxied", tool: NC, proxyCommand: "/usr/bin/nc -X 5 -x 127.0.0.1:41234 %h %p" });
    expect(result.grants.map((grant) => grant.kind)).toEqual(["internet", "internet"]);
    expect(result.grants[0]?.label).toContain("127.0.0.1:41234");
    expect(result.grants[0]?.label).toContain("不读取代理环境变量的程序仍无法联网");
  });

  test("ncat form, IPv6 proxy host, and NO_PROXY for separately approved targets", () => {
    const result = egressProxyEnv(5000, {
      host: "0:0:0:0:0:0:0:1",
      noProxy: ["localhost", " 127.0.0.1 ", "", "[::1]:3000"],
      sshTool: { kind: "ncat", path: "/usr/bin/ncat" },
    });
    expect(result.env.HTTPS_PROXY).toBe("http://[::1]:5000");
    expect(result.env.ALL_PROXY).toBe("socks5h://[::1]:5000");
    expect(result.env.NO_PROXY).toBe("localhost,127.0.0.1,[::1]:3000");
    expect(result.ssh.status === "proxied" && result.ssh.proxyCommand)
      .toBe("/usr/bin/ncat --proxy-type socks5 --proxy '[::1]:5000' --proxy-dns remote %h %p");
    expect(result.env.GIT_SSH_COMMAND)
      .toBe("ssh -o 'ProxyCommand=/usr/bin/ncat --proxy-type socks5 --proxy '\\''[::1]:5000'\\'' --proxy-dns remote %h %p'");
  });

  test("the proxy host must be an IP literal and the tool path absolute and plain", () => {
    for (const host of ["localhost", "proxy.example", "127.0.0.1;touch /tmp/x", "$(id)", "fe80::1%en0"]) {
      expect(() => egressProxyEnv(5000, { host, sshTool: null }), host).toThrow(RangeError);
    }
    for (const path of ["nc", "./nc", "/usr/bin/nc;id", "/usr/bin/n c", "/tmp/$(id)", "/usr/bin/../../tmp/nc", "/usr/bin/nc'"]) {
      expect(() => egressProxyEnv(5000, { sshTool: { kind: "openbsd-nc", path } }), path).toThrow(RangeError);
    }
  });

  test("GIT_SSH_COMMAND survives two shell layers unchanged", async () => {
    const { env } = egressProxyEnv(41234, { sshTool: NC });
    // Layer 1: sh parses GIT_SSH_COMMAND; print the argv ssh would receive.
    const argv = await shArgv(`set -- ${env.GIT_SSH_COMMAND}; for a in "$@"; do printf '%s\\n' "$a"; done`);
    expect(argv).toEqual(["ssh", "-o", "ProxyCommand=/usr/bin/nc -X 5 -x 127.0.0.1:41234 %h %p"]);
    // Layer 2: ssh hands the ProxyCommand (after %h/%p expansion) to a shell.
    const proxyArgv = await shArgv(`set -- ${argv[2]!.slice("ProxyCommand=".length).replace("%h", "git.example").replace("%p", "22")}; for a in "$@"; do printf '%s\\n' "$a"; done`);
    expect(proxyArgv).toEqual(["/usr/bin/nc", "-X", "5", "-x", "127.0.0.1:41234", "git.example", "22"]);
  });

  test("without a SOCKS5 netcat, GIT_SSH_COMMAND is not injected and the grant says so", () => {
    const result = egressProxyEnv(5000, { sshTool: null });
    expect(result.env.GIT_SSH_COMMAND).toBeUndefined();
    expect(result.ssh.status).toBe("unavailable");
    expect(result.grants[1]?.label).toContain("SSH 未接入代理");
  });

  test("LAN scope labels say exactly what is reachable", () => {
    const result = egressProxyEnv(5000, { sshTool: null, scope: { internet: false, lanTargets: ["192.168.1.20:8080"] } });
    expect(result.grants.map((grant) => grant.kind)).toEqual(["lan", "lan"]);
    expect(result.grants[0]?.label).toBe("仅认代理的客户端（HTTP/HTTPS/SOCKS5）可连接 192.168.1.20:8080；UDP、mDNS 和入站不可用");
    const both = egressProxyEnv(5000, { sshTool: null, scope: { internet: true, lanTargets: ["10.0.0.5:22"] } });
    expect(both.grants.map((grant) => grant.kind)).toEqual(["internet", "lan", "internet"]);
  });

  test("rejects invalid ports and NO_PROXY entries", () => {
    expect(() => egressProxyEnv(0)).toThrow(RangeError);
    expect(() => egressProxyEnv(70_000)).toThrow(RangeError);
    for (const entry of ["a,b", "x y", "evil\"", "$(id)", "a\nb"]) expect(() => normalizeNoProxy([entry]), entry).toThrow(RangeError);
    expect(() => normalizeNoProxy("localhost")).toThrow(TypeError);
    expect(() => normalizeNoProxy([42])).toThrow(TypeError);
    expect(normalizeNoProxy([".corp.example", "10.0.0.0/8", "*"])).toEqual([".corp.example", "10.0.0.0/8", "*"]);
  });

  test("applyEgressProxyEnv drops inherited proxies (any case) and overlays the grant", () => {
    const egress = egressProxyEnv(6000, { sshTool: NC });
    const merged = applyEgressProxyEnv({
      PATH: "/usr/bin",
      HOME: "/home/u",
      Http_Proxy: "http://corp:8080",
      npm_config_https_proxy: "http://corp:8080",
      YARN_HTTPS_PROXY: "http://corp:8080",
      GIT_SSH_COMMAND: "ssh -i ~/.ssh/old",
      NO_PROXY: "*",
      UNSET: undefined,
    }, egress);
    expect(merged.PATH).toBe("/usr/bin");
    expect(merged.HOME).toBe("/home/u");
    expect(merged.Http_Proxy).toBeUndefined();
    expect(merged.npm_config_https_proxy).toBeUndefined();
    expect(merged.YARN_HTTPS_PROXY).toBeUndefined();
    expect("UNSET" in merged).toBe(false);
    expect(merged.NO_PROXY).toBe("");
    expect(merged.GIT_SSH_COMMAND).toContain("127.0.0.1:6000");
    expect(stripInheritedProxyEnv({ ALL_PROXY: "socks5://x", KEEP: "1" })).toEqual({ KEEP: "1" });
  });

  test("shellQuote", () => {
    expect(shellQuote("/usr/bin/nc")).toBe("/usr/bin/nc");
    expect(shellQuote("[::1]:5")).toBe("'[::1]:5'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });
});

describe("detectSshProxyTool", () => {
  const trusted = (paths: string[]) => (path: string) => paths.includes(path);
  const noHelp = () => {
    throw new Error("must not execute");
  };

  test("macOS uses /usr/bin/nc only if it is trusted", () => {
    expect(detectSshProxyTool({ platform: "darwin", isTrustedExecutable: trusted(["/usr/bin/nc"]), helpText: noHelp })).toEqual(NC);
    expect(detectSshProxyTool({ platform: "darwin", isTrustedExecutable: trusted([]), helpText: noHelp })).toBeNull();
  });

  test("Linux searches only /usr/bin and /bin, never PATH", () => {
    const asked: string[] = [];
    const isTrustedExecutable = (path: string) => {
      asked.push(path);
      return false;
    };
    expect(detectSshProxyTool({ platform: "linux", isTrustedExecutable, helpText: noHelp })).toBeNull();
    expect(new Set(asked.map((path) => path.slice(0, path.lastIndexOf("/"))))).toEqual(new Set(["/usr/bin", "/bin"]));
  });

  test("Linux prefers nc.openbsd, then ncat, then nc by its symlink target, without executing anything", () => {
    expect(detectSshProxyTool({ platform: "linux", isTrustedExecutable: trusted(["/bin/nc.openbsd", "/usr/bin/ncat", "/usr/bin/nc"]), helpText: noHelp }))
      .toEqual({ kind: "openbsd-nc", path: "/bin/nc.openbsd" });
    expect(detectSshProxyTool({ platform: "linux", isTrustedExecutable: trusted(["/usr/bin/ncat", "/usr/bin/nc"]), helpText: noHelp }))
      .toEqual({ kind: "ncat", path: "/usr/bin/ncat" });
    expect(detectSshProxyTool({
      platform: "linux",
      isTrustedExecutable: trusted(["/usr/bin/nc"]),
      realpath: () => "/usr/bin/nc.openbsd",
      helpText: noHelp,
    })).toEqual({ kind: "openbsd-nc", path: "/usr/bin/nc" });
    expect(detectSshProxyTool({
      platform: "linux",
      isTrustedExecutable: trusted(["/usr/bin/nc"]),
      realpath: () => "/usr/bin/ncat",
      helpText: noHelp,
    })).toEqual({ kind: "ncat", path: "/usr/bin/nc" });
    for (const target of ["/bin/busybox", "/bin/nc.traditional", "/usr/bin/netcat"]) {
      expect(detectSshProxyTool({ platform: "linux", isTrustedExecutable: trusted(["/usr/bin/nc"]), realpath: () => target, helpText: noHelp }), target).toBeNull();
    }
  });

  test("a plain trusted nc file is probed by help text, and only that fixed path is run", () => {
    const ran: string[] = [];
    const tool = detectSshProxyTool({
      platform: "linux",
      isTrustedExecutable: trusted(["/usr/bin/nc"]),
      realpath: (path) => path,
      helpText: (path) => {
        ran.push(path);
        return "usage: nc [-46CDdFhklNnrStUuvZz] [-X proxy_protocol] [-x proxy_address[:port]]";
      },
    });
    expect(tool).toEqual({ kind: "openbsd-nc", path: "/usr/bin/nc" });
    expect(ran).toEqual(["/usr/bin/nc"]);
  });

  test("Windows has no fixed safe path", () => {
    expect(detectSshProxyTool({ platform: "win32", isTrustedExecutable: () => true, helpText: noHelp })).toBeNull();
  });

  const realDarwin = process.platform === "darwin" ? test : test.skip;
  realDarwin("this macOS machine's /usr/bin/nc passes the real trust check", () => {
    expect(detectSshProxyTool()).toEqual(NC);
  });

  test("the real trust check rejects user-owned files and links planted in user-writable directories", () => {
    const dir = mkdtempSync(join(tmpdir(), "chili-egress-nc-"));
    try {
      const fake = join(dir, "nc");
      writeFileSync(fake, "#!/bin/sh\necho '-X proxy_protocol'\n");
      chmodSync(fake, 0o755);
      expect(isRootOwnedExecutable(fake)).toBe(false);
      const link = join(dir, "nc-link");
      symlinkSync("/bin/sh", link);
      expect(isRootOwnedExecutable(link)).toBe(false);
      expect(isRootOwnedExecutable(join(dir, "missing"))).toBe(false);
      expect(isRootOwnedExecutable(dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(isRootOwnedExecutable("/bin/sh")).toBe(true);
  });
});

async function shArgv(script: string): Promise<string[]> {
  const proc = Bun.spawn(["/bin/sh", "-c", script], { stdout: "pipe", env: { PATH: "/usr/bin:/bin" } });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  return text.split("\n").filter((line) => line.length > 0);
}
