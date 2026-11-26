/**
 * Lightweight entry for processes that only register Chili-owned ports (for
 * example the desktop main process). Importing the package root would bundle
 * the whole Host, including the code-mode WebAssembly runtime.
 */
export { CHILI_DEFAULT_RUNTIME_PORT, foreignHostOwnedPorts, holdHostOwnedPorts, hostOwnedPorts, releaseHostPortHolds, reserveHostOwnedPort } from "@chili/core/host-owned-ports";
