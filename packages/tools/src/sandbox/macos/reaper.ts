/**
 * Process-tree reclamation inside the Seatbelt sandbox (design §5.2, §8.2).
 *
 * Process groups and sessions are not an identity: a descendant can `setsid()`
 * and is reparented to launchd once its parent exits. The sandbox instance is:
 * every descendant inherits it, it cannot be left or re-entered, and separate
 * `sandbox-exec` launches never share one. Under `(allow signal (target
 * same-sandbox))`, `kill(-1, SIGKILL)` from inside therefore reaches exactly
 * this launch's processes, whatever their group, session or parent
 * (measured in reaper.test.ts).
 *
 * The launcher below is the sandbox's first process:
 * - it runs the command in the foreground, so signal dispositions and stdin
 *   are untouched (bash would ignore SIGINT/SIGQUIT for an async job);
 * - a watcher holds the read end of a pipe whose only writer is the launcher.
 *   EOF means the launcher has exited, so its status is already final; the
 *   watcher then sends `kill -KILL -1`. TERM/HUP (guardian stop, Host loss
 *   via the guardian, or the guardian's post-exit group signal) sweep at once;
 * - the command receives its environment through argv and `env -i`, so the
 *   launcher's own bash never reads BASH_ENV or imported functions;
 * - descriptors other than 0-2 are closed, and a host file on 0-2 is refused
 *   (an inherited writable descriptor bypasses Seatbelt).
 *
 * Residual: a descendant can SIGKILL the launcher and watcher first (they are
 * same-sandbox). Process-group cleanup by the guardian still applies, but a
 * deliberate setsid escapee then survives. Closing that needs a dedicated,
 * signed helper whose `process-path` alone may signal same-sandbox processes.
 */
export const SEATBELT_REAPER_NAME = "chili-seatbelt-reaper";

export const SEATBELT_REAPER_SCRIPT = String.raw`count=$1
shift
entries=()
index=0
while [ "$index" -lt "$count" ]; do
  entries[$index]=$1
  shift
  index=$((index + 1))
done
for fd in 0 1 2; do
  if [ -f "/dev/fd/$fd" ] || [ -d "/dev/fd/$fd" ]; then
    echo "chili-seatbelt: refusing to run with a host file on descriptor $fd" >&2
    exit 126
  fi
done
fd=3
while [ "$fd" -lt 256 ]; do
  eval "exec $fd>&-"
  fd=$((fd + 1))
done
exec 3> >(
  trap 'kill -KILL -1' TERM HUP
  exec >/dev/null 2>&1
  /bin/cat <&0 >/dev/null &
  wait $!
  kill -KILL -1
)
# Drop bash's own process-substitution descriptors so only fd 3 holds the pipe.
fd=4
while [ "$fd" -lt 256 ]; do
  eval "exec $fd>&-"
  fd=$((fd + 1))
done
/usr/bin/env -i "${"$"}{entries[@]}" "$@" 3>&-
status=$?
if [ "$status" -gt 128 ] && [ "$status" -lt 160 ]; then
  case $((status - 128)) in
    17|18|19|21|22) ;;
    *) kill -s "$((status - 128))" "$$" 2>/dev/null ;;
  esac
fi
exit "$status"
`;

/** Arguments after `sandbox-exec … --`: the launcher, its environment, then the command. */
export function reaperArguments(env: Readonly<Record<string, string>>, argv: readonly string[]): string[] {
  if (argv.length === 0) throw new Error("Sandbox launch needs a command.");
  // `env` would treat a leading NAME=VALUE word as an assignment.
  if (argv[0]!.includes("=")) throw new Error(`Command name cannot contain "=": ${argv[0]}`);
  const entries = Object.entries(env).map(([key, value]) => {
    if (!key || key.includes("=") || key.includes("\0") || value.includes("\0")) throw new Error(`Invalid environment entry: ${key}`);
    return `${key}=${value}`;
  });
  return ["/bin/bash", "--noprofile", "--norc", "-c", SEATBELT_REAPER_SCRIPT, SEATBELT_REAPER_NAME, String(entries.length), ...entries, ...argv];
}
