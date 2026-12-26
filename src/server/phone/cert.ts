// A self-signed HTTPS certificate for the phone gateway, made with node:crypto alone.
// The phone has to accept it once; the traffic is then encrypted on the Wi-Fi.
import crypto from "node:crypto";

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
};
const seq = (...parts: Buffer[]) => tlv(0x30, ...parts);
const set = (...parts: Buffer[]) => tlv(0x31, ...parts);
const octets = (b: Buffer) => tlv(0x04, b);
const bits = (b: Buffer, unused = 0) => tlv(0x03, Buffer.from([unused]), b);
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, "utf8"));
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
function int(b: Buffer): Buffer {
  return tlv(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
}
function oid(s: string): Buffer {
  const [a, b, ...rest] = s.split(".").map(Number);
  const out = [40 * a + b];
  for (const n of rest) {
    const chunk = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}
function time(d: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, "0");
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(s, "ascii"));
}
const ext = (id: string, critical: boolean, value: Buffer) => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));

/** pin: SHA-256 of the public key (base64url). It stays the same when the certificate is renewed, so the phone app keeps trusting it. */
export type Certificate = { key: string; cert: string; hosts: string[]; expires: string; fingerprint: string; pin: string };

export function publicKeyPin(cert: string): string {
  const spki = new crypto.X509Certificate(cert).publicKey.export({ type: "spki", format: "der" });
  return crypto.createHash("sha256").update(spki).digest("base64url");
}

/** Valid for 397 days, the most Apple accepts. `hosts` are the IP addresses and names the phone may use. */
/** keyPem: reuse this private key (on renewal), so the public key the phone app pinned does not change. */
export function makeCertificate(hosts: string[], now = new Date(), keyPem?: string): Certificate {
  const privateKey = keyPem ? crypto.createPrivateKey(keyPem) : crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
  const publicKey = crypto.createPublicKey(privateKey);
  const ecdsaSha256 = seq(oid("1.2.840.10045.4.3.2"));
  const name = seq(set(seq(oid("2.5.4.3"), utf8("OpenDot-local on this computer"))));
  const notBefore = new Date(now.getTime() - 60 * 60 * 1000);
  const notAfter = new Date(now.getTime() + 397 * 24 * 60 * 60 * 1000);
  const altNames = seq(
    ...hosts.map((h) => {
      const ip = h.split(".");
      if (ip.length === 4 && ip.every((p) => /^\d{1,3}$/.test(p))) return tlv(0x87, Buffer.from(ip.map(Number)));
      return tlv(0x82, Buffer.from(h, "ascii"));
    }),
  );
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) || 1; // positive, and no leading zero byte (strict parsers reject one)
  const tbs = seq(
    tlv(0xa0, int(Buffer.from([2]))),
    int(serial),
    ecdsaSha256,
    name,
    seq(time(notBefore), time(notAfter)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    tlv(
      0xa3,
      seq(
        ext("2.5.29.19", true, seq()), // not a certificate authority
        ext("2.5.29.15", true, bits(Buffer.from([0x80]), 7)), // digital signature
        ext("2.5.29.37", false, seq(oid("1.3.6.1.5.5.7.3.1"))), // TLS server
        ext("2.5.29.17", false, altNames),
      ),
    ),
  );
  const signature = crypto.sign("sha256", tbs, { key: privateKey, dsaEncoding: "der" });
  const der = seq(tbs, ecdsaSha256, bits(signature));
  const cert = `-----BEGIN CERTIFICATE-----\n${der.toString("base64").replace(/(.{64})/g, "$1\n").trimEnd()}\n-----END CERTIFICATE-----\n`;
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    cert,
    hosts,
    expires: notAfter.toISOString(),
    fingerprint: new crypto.X509Certificate(cert).fingerprint256,
    pin: publicKeyPin(cert),
  };
}
