import crypto from "node:crypto";
import net from "node:net";

const MAX_FRAME_BYTES = 32 * 1024 * 1024;

function maskedTextFrame(message) {
  const payload = Buffer.from(message);
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.from(payload);
  for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index % 4];
  return Buffer.concat([header, mask, masked]);
}

function readTextFrame(buffer) {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const wideLength = buffer.readBigUInt64BE(2);
    if (wideLength > BigInt(MAX_FRAME_BYTES)) throw new Error("Primary Layntra bridge response is too large.");
    length = Number(wideLength);
    offset = 10;
  }
  if (length > MAX_FRAME_BYTES) throw new Error("Primary Layntra bridge response is too large.");
  if (buffer.length < offset + length) return null;
  return {
    opcode,
    payload: buffer.subarray(offset, offset + length),
    rest: buffer.subarray(offset + length)
  };
}

export function callPrimaryBridge(command, args = {}, {
  host = "127.0.0.1",
  port = 3846,
  timeoutMs = 30_000
} = {}) {
  if (host !== "127.0.0.1") throw new Error("Layntra relay only permits the loopback bridge.");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Invalid Layntra relay port.");

  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const websocketKey = crypto.randomBytes(16).toString("base64");
    const socket = net.createConnection({ host, port });
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    let settled = false;
    const timeout = setTimeout(() => finish(new Error("Timed out waiting for the primary Layntra bridge.")), timeoutMs);

    function finish(error, data) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      error ? reject(error) : resolve(data);
    }

    socket.on("connect", () => {
      socket.write(
        `GET /relay HTTP/1.1\r\nHost: ${host}:${port}\r\nUpgrade: websocket\r\n` +
        `Connection: Upgrade\r\nSec-WebSocket-Key: ${websocketKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    socket.on("data", (chunk) => {
      try {
        buffer = Buffer.concat([buffer, chunk]);
        if (!upgraded) {
          const boundary = buffer.indexOf("\r\n\r\n");
          if (boundary < 0) return;
          const responseHead = buffer.subarray(0, boundary).toString("utf8");
          if (!/^HTTP\/1\.1 101\b/m.test(responseHead)) {
            finish(new Error("The process on the Layntra port is not a compatible local bridge."));
            return;
          }
          upgraded = true;
          buffer = buffer.subarray(boundary + 4);
          socket.write(maskedTextFrame(JSON.stringify({ type: "controller-command", requestId, command, args })));
        }
        const frame = readTextFrame(buffer);
        if (!frame) return;
        buffer = frame.rest;
        if (frame.opcode !== 0x1) return;
        const message = JSON.parse(frame.payload.toString("utf8"));
        if (message.requestId !== requestId) return;
        if (!message.ok) {
          finish(new Error(message.error || "Primary Layntra bridge rejected the request."));
          return;
        }
        finish(null, message.data);
      } catch (error) {
        finish(error);
      }
    });
    socket.on("error", (error) => finish(error));
    socket.on("close", () => {
      if (!settled) finish(new Error("Primary Layntra bridge closed the relay connection."));
    });
  });
}
