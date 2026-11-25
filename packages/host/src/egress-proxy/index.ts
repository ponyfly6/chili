export {
  classifyAddress,
  formatIpAddress,
  isPublicAddress,
  parseIpLiteral,
  type AddressClassification,
  type AddressRange,
  type ParsedIpAddress,
} from "./address-policy.js";
export {
  admitEgressTarget,
  normalizeTargetHost,
  systemResolver,
  type AdmittedAddress,
  type EgressAddressPredicate,
  type EgressAdmission,
  type EgressDenyReason,
  type EgressResolver,
  type EgressTarget,
  type RejectedAddress,
} from "./admission.js";
export {
  DEFAULT_EGRESS_PROXY_LIMITS,
  type EgressCloseReason,
  type EgressConnectionRecord,
  type EgressFailure,
  type EgressProtocol,
  type EgressProxyLimits,
  type EgressRefusal,
} from "./connection.js";
export {
  directConnector,
  EgressConnectError,
  type EgressConnectFailure,
  type EgressUpstreamConnectRequest,
  type EgressUpstreamConnector,
} from "./connector.js";
export {
  applyEgressProxyEnv,
  detectSshProxyTool,
  egressProxyEnv,
  stripInheritedProxyEnv,
  type DetectSshProxyToolOptions,
  type EgressProxyEnvironment,
  type EgressProxyEnvOptions,
  type EgressSshRoute,
  type SshProxyTool,
} from "./env.js";
export {
  createEgressProxyManager,
  EgressProxyError,
  type EgressProxyGrant,
  type EgressProxyGrantInfo,
  type EgressProxyManager,
  type EgressProxyManagerOptions,
  type OpenEgressGrantRequest,
} from "./manager.js";
