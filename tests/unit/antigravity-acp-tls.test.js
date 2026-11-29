// Captures the ClientHello the transport actually sends and compares it with the
// ACP capture. Skipped where wreq-js (BoringSSL) is unavailable, because the
// fallback speaks Node/OpenSSL and cannot match by design.
import net from "node:net";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { antigravityDirectFetch, resetAntigravityTransports } from "../../open-sse/providers/antigravityClient.js";

const captured = JSON.parse(readFileSync(new URL("../fixtures/antigravity-acp/captured.json", import.meta.url), "utf8"));

let wreqAvailable = false;
try {
  await import("wreq-js");
  wreqAvailable = true;
} catch {
  wreqAvailable = false;
}

function parseHello(buf) {
  if (buf[0] !== 0x16 || buf[5] !== 0x01) return null;
  let p = 5 + 4;
  p += 2;
  p += 32;
  const sessionIdLen = buf[p];
  p += 1 + sessionIdLen;
  const suiteLen = buf.readUInt16BE(p);
  p += 2;
  const ciphers = [];
  for (let i = 0; i < suiteLen; i += 2) ciphers.push(buf.readUInt16BE(p + i));
  p += suiteLen;
  const compLen = buf[p];
  p += 1 + compLen;
  const extLen = buf.readUInt16BE(p);
  p += 2;
  const extOrder = [];
  const exts = {};
  const end = p + extLen;
  while (p + 4 <= end) {
    const type = buf.readUInt16BE(p);
    const len = buf.readUInt16BE(p + 2);
    exts[type] = buf.subarray(p + 4, p + 4 + len);
    extOrder.push(type);
    p += 4 + len;
  }
  const list16 = (ext) => {
    if (!ext) return [];
    const out = [];
    const n = ext.readUInt16BE(0);
    for (let i = 0; i < n; i += 2) out.push(ext.readUInt16BE(2 + i));
    return out;
  };
  const alpn = [];
  if (exts[16]) {
    const ext = exts[16];
    let i = 2;
    while (i < ext.length) {
      const len = ext.readUInt8(i);
      alpn.push(ext.toString("utf8", i + 1, i + 1 + len));
      i += 1 + len;
    }
  }
  const versions = [];
  if (exts[43]) {
    const ext = exts[43];
    const n = ext.readUInt8(0);
    for (let i = 0; i < n; i += 2) versions.push(ext.readUInt16BE(1 + i));
  }
  return {
    recordVersion: "0x" + buf.readUInt16BE(1).toString(16),
    legacyVersion: "0x" + buf.readUInt16BE(9).toString(16),
    sessionIdLen,
    keyShareLen: exts[51] ? exts[51].length : 0,
    ciphers,
    curves: list16(exts[10]),
    sigalgs: list16(exts[13]),
    extensionOrder: extOrder,
    alpn,
    versions,
  };
}

async function captureHello(url) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.once("data", (chunk) => {
        resolve({ hello: parseHello(chunk), bytes: chunk.length });
        socket.destroy();
        server.close();
      });
      socket.on("error", () => {});
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", async () => {
      const port = server.address().port;
      try {
        await antigravityDirectFetch("https://127.0.0.1:" + port + "/hello", {
          method: "POST",
          headers: { Authorization: "Bearer tok" },
          body: "{}",
          timeoutMs: 3000,
        });
      } catch {
        // The capture listener closes before a handshake can complete.
      }
    });
    setTimeout(() => { try { server.close(); } catch {} reject(new Error("no ClientHello captured")); }, 8000).unref?.();
  });
}

afterEach(() => resetAntigravityTransports());

describe("Antigravity ACP TLS ClientHello", () => {
  it.skipIf(!wreqAvailable)("matches the captured BoringSSL structure", async () => {
    const { hello } = await captureHello();
    expect(hello).not.toBeNull();
    const expected = captured.clientHello;
    expect(hello.recordVersion).toBe(expected.recordVersion);
    expect(hello.legacyVersion).toBe(expected.legacyVersion);
    expect(hello.sessionIdLen).toBe(expected.sessionIdLen);
    expect(hello.keyShareLen).toBe(expected.keyShareLen);
    expect(hello.ciphers).toEqual(expected.ciphers);
    expect(hello.curves).toEqual(expected.curves);
    expect(hello.sigalgs).toEqual(expected.sigalgs);
    expect(hello.alpn).toEqual(expected.alpn);
    // SNI (0) only appears when the connection target is a hostname.
    const expectedExt = hello.extensionOrder[0] === 0 ? expected.extensionOrder : expected.extensionOrder.filter((ext) => ext !== 0);
    expect(hello.extensionOrder).toEqual(expectedExt);
    // No GREASE anywhere.
    const grease = (v) => (v & 0x0f0f) === 0x0a0a;
    expect(hello.ciphers.some(grease)).toBe(false);
    expect(hello.extensionOrder.some(grease)).toBe(false);
    expect(hello.curves.some(grease)).toBe(false);
  });

  it.skipIf(wreqAvailable)("documents the degraded fallback", () => {
    expect(wreqAvailable).toBe(false);
  });
});
