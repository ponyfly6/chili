import { describe, expect, test } from "bun:test";
import { applyEgressProxyEnv, detectSshProxyTool, egressProxyEnv, stripInheritedProxyEnv } from "./env.js";

describe("egressProxyEnv", () => {
  test("points HTTP(S) at the HTTP proxy, ALL_PROXY at socks5h, empties NO_PROXY, and routes SSH via nc", () => {
    const result = egressProxyEnv(41234, { sshTool: { kind: "openbsd-nc", path: "/usr/bin/nc" } });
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
      GIT_SSH_COMMAND: "ssh -o ProxyCommand='/usr/bin/nc -X 5 -x 127.0.0.1:41234 %h %p'",
    });
    expect(result.ssh).toEqual({
      status: "proxied",
      tool: { kind: "openbsd-nc", path: "/usr/bin/nc" },
      proxyCommand: "/usr/bin/nc -X 5 -x 127.0.0.1:41234 %h %p",
    });
    expect(result.grants.map((grant) => grant.kind)).toEqual(["internet", "internet"]);
    expect(result.grants[0]?.label).toContain("127.0.0.1:41234");
    expect(result.grants[0]?.label).toContain("不读取代理环境变量的程序仍无法联网");
  });

  test("ncat form, custom in-sandbox host, and NO_PROXY for separately approved targets", () => {
    const result = egressProxyEnv(5000, {
      host: "::1",
      noProxy: ["localhost", " 127.0.0.1 ", ""],
      sshTool: { kind: "ncat", path: "/usr/bin/ncat" },
    });
    expect(result.env.HTTPS_PROXY).toBe("http://[::1]:5000");
    expect(result.env.ALL_PROXY).toBe("socks5h://[::1]:5000");
    expect(result.env.NO_PROXY).toBe("localhost,127.0.0.1");
    expect(result.env.no_proxy).toBe("localhost,127.0.0.1");
    expect(result.env.GIT_SSH_COMMAND).toBe("ssh -o ProxyCommand='/usr/bin/ncat --proxy-type socks5 --proxy [::1]:5000 --proxy-dns remote %h %p'");
  });

  test("without a SOCKS-capable netcat, GIT_SSH_COMMAND is not injected and the grant says so", () => {
    const result = egressProxyEnv(5000, { sshTool: null });
    expect(result.env.GIT_SSH_COMMAND).toBeUndefined();
    expect(result.ssh.status).toBe("unavailable");
    expect(result.grants[1]?.label).toContain("SSH 未接入代理");
  });

  test("rejects invalid ports", () => {
    expect(() => egressProxyEnv(0)).toThrow(RangeError);
    expect(() => egressProxyEnv(70_000)).toThrow(RangeError);
  });

  test("applyEgressProxyEnv drops inherited proxies (any case) and overlays the grant", () => {
    const egress = egressProxyEnv(6000, { sshTool: { kind: "openbsd-nc", path: "/usr/bin/nc" } });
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
});

describe("detectSshProxyTool", () => {
  const fakeFs = (executables: string[]) => (path: string) => executables.includes(path);

  test("macOS uses /usr/bin/nc", () => {
    expect(detectSshProxyTool({ platform: "darwin", pathEnv: "/opt/bin", isExecutable: fakeFs(["/usr/bin/nc"]) }))
      .toEqual({ kind: "openbsd-nc", path: "/usr/bin/nc" });
    expect(detectSshProxyTool({ platform: "darwin", pathEnv: "/opt/bin", isExecutable: fakeFs([]) })).toBeNull();
  });

  test("Linux prefers nc.openbsd, then ncat, then an OpenBSD-flavoured nc", () => {
    const pathEnv = "/usr/local/bin:/usr/bin:/bin";
    expect(detectSshProxyTool({ platform: "linux", pathEnv, isExecutable: fakeFs(["/bin/nc.openbsd", "/usr/bin/ncat", "/usr/bin/nc"]) }))
      .toEqual({ kind: "openbsd-nc", path: "/bin/nc.openbsd" });
    expect(detectSshProxyTool({ platform: "linux", pathEnv, isExecutable: fakeFs(["/usr/bin/ncat", "/usr/bin/nc"]), helpText: () => "" }))
      .toEqual({ kind: "ncat", path: "/usr/bin/ncat" });
    expect(detectSshProxyTool({
      platform: "linux",
      pathEnv,
      isExecutable: fakeFs(["/usr/bin/nc"]),
      realpath: () => "/usr/bin/nc",
      helpText: () => "usage: nc [-46CDdFhklNnrStUuvZz] [-I length] [-X proxy_protocol] [-x proxy_address[:port]]",
    })).toEqual({ kind: "openbsd-nc", path: "/usr/bin/nc" });
    expect(detectSshProxyTool({
      platform: "linux",
      pathEnv,
      isExecutable: fakeFs(["/usr/bin/nc"]),
      realpath: () => "/etc/alternatives/nc.openbsd",
      helpText: () => "",
    })).toEqual({ kind: "openbsd-nc", path: "/usr/bin/nc" });
  });

  test("Linux with only GNU/busybox netcat has no SSH route", () => {
    expect(detectSshProxyTool({
      platform: "linux",
      pathEnv: "/usr/bin:/bin",
      isExecutable: fakeFs(["/bin/nc"]),
      realpath: () => "/bin/busybox",
      helpText: () => "BusyBox v1.36 usage: nc [OPTIONS] HOST PORT",
    })).toBeNull();
  });

  test("Windows looks for ncat.exe and falls back to the PATH name for paths with spaces", () => {
    expect(detectSshProxyTool({
      platform: "win32",
      pathEnv: "C:\\Program Files (x86)\\Nmap;C:\\Windows",
      isExecutable: fakeFs(["C:\\Program Files (x86)\\Nmap\\ncat.exe"]),
    })).toEqual({ kind: "ncat", path: "ncat" });
  });

  const realDarwin = process.platform === "darwin" ? test : test.skip;
  realDarwin("this macOS machine has a SOCKS5-capable nc", () => {
    expect(detectSshProxyTool()).toEqual({ kind: "openbsd-nc", path: "/usr/bin/nc" });
  });
});
