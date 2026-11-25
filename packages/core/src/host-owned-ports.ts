/**
 * Loopback ports this process listens on for Chili itself (runtime HTTP and
 * control servers, managed egress proxies). A sandboxed command granted
 * `loopback connect` to one of them would borrow the Host's authority, so the
 * execution gate refuses such increments as not authorizable.
 */
const reserved = new Map<number, number>();

export function reserveHostOwnedPort(port: number): () => void {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return () => undefined;
  reserved.set(port, (reserved.get(port) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (reserved.get(port) ?? 1) - 1;
    if (count <= 0) reserved.delete(port);
    else reserved.set(port, count);
  };
}

export function hostOwnedPorts(): number[] {
  return [...reserved.keys()].sort((left, right) => left - right);
}
