import { formatIpAddress } from "./address-policy.js";
import type { EgressTarget } from "./admission.js";

/** SOCKS5 (RFC 1928) handshake parsing. Only CONNECT with "no authentication" is supported. */

export const SOCKS5_VERSION = 0x05;

export const Socks5Reply = {
  succeeded: 0x00,
  generalFailure: 0x01,
  notAllowedByRuleset: 0x02,
  networkUnreachable: 0x03,
  hostUnreachable: 0x04,
  connectionRefused: 0x05,
  ttlExpired: 0x06,
  commandNotSupported: 0x07,
  addressTypeNotSupported: 0x08,
} as const;

export type Socks5ReplyCode = (typeof Socks5Reply)[keyof typeof Socks5Reply];

export const Socks5Command = { connect: 0x01, bind: 0x02, udpAssociate: 0x03 } as const;

const METHOD_NO_AUTH = 0x00;
const METHOD_NONE_ACCEPTABLE = 0xff;
const ATYP_IPV4 = 0x01;
const ATYP_DOMAIN = 0x03;
const ATYP_IPV6 = 0x04;

export type Socks5GreetingParse =
  | { kind: "incomplete" }
  | { kind: "invalid" }
  | { kind: "ok"; consumed: number; noAuthOffered: boolean };

export function parseSocks5Greeting(buffer: Buffer): Socks5GreetingParse {
  if (buffer.length < 2) return { kind: "incomplete" };
  if (buffer[0] !== SOCKS5_VERSION) return { kind: "invalid" };
  const count = buffer[1] ?? 0;
  if (count === 0) return { kind: "invalid" };
  if (buffer.length < 2 + count) return { kind: "incomplete" };
  const methods = buffer.subarray(2, 2 + count);
  return { kind: "ok", consumed: 2 + count, noAuthOffered: methods.includes(METHOD_NO_AUTH) };
}

export function socks5MethodSelection(accepted: boolean): Buffer {
  return Buffer.from([SOCKS5_VERSION, accepted ? METHOD_NO_AUTH : METHOD_NONE_ACCEPTABLE]);
}

export type Socks5RequestParse =
  | { kind: "incomplete" }
  | { kind: "invalid"; reply: Socks5ReplyCode }
  | { kind: "ok"; consumed: number; command: number; target: EgressTarget; addressType: "ipv4" | "domain" | "ipv6" };

export function parseSocks5Request(buffer: Buffer): Socks5RequestParse {
  if (buffer.length < 4) return { kind: "incomplete" };
  if (buffer[0] !== SOCKS5_VERSION || buffer[2] !== 0x00) return { kind: "invalid", reply: Socks5Reply.generalFailure };
  const command = buffer[1] ?? 0;
  const addressType = buffer[3];
  let offset = 4;
  let host: string;
  let kind: "ipv4" | "domain" | "ipv6";
  if (addressType === ATYP_IPV4) {
    if (buffer.length < offset + 4 + 2) return { kind: "incomplete" };
    host = formatIpAddress({ family: 4, bytes: buffer.subarray(offset, offset + 4) });
    offset += 4;
    kind = "ipv4";
  } else if (addressType === ATYP_IPV6) {
    if (buffer.length < offset + 16 + 2) return { kind: "incomplete" };
    host = formatIpAddress({ family: 6, bytes: buffer.subarray(offset, offset + 16) });
    offset += 16;
    kind = "ipv6";
  } else if (addressType === ATYP_DOMAIN) {
    if (buffer.length < offset + 1) return { kind: "incomplete" };
    const length = buffer[offset] ?? 0;
    if (length === 0) return { kind: "invalid", reply: Socks5Reply.hostUnreachable };
    if (buffer.length < offset + 1 + length + 2) return { kind: "incomplete" };
    host = buffer.toString("latin1", offset + 1, offset + 1 + length);
    offset += 1 + length;
    kind = "domain";
  } else {
    return { kind: "invalid", reply: Socks5Reply.addressTypeNotSupported };
  }
  const port = buffer.readUInt16BE(offset);
  offset += 2;
  return { kind: "ok", consumed: offset, command, target: { host, port }, addressType: kind };
}

/** Reply with an all-zero IPv4 bound address; clients do not need BND.ADDR for CONNECT. */
export function socks5Reply(code: Socks5ReplyCode): Buffer {
  return Buffer.from([SOCKS5_VERSION, code, 0x00, ATYP_IPV4, 0, 0, 0, 0, 0, 0]);
}
