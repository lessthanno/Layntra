import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

import { createFigmaAutoLauncher } from "./figma-auto-launch.js";
import { callPrimaryBridge } from "./relay-client.js";

const HOST = "127.0.0.1";
const PORT = Number(process.env.LAYNTRA_PORT || process.env.AI_POSTER_PORT || 3846);
const clients = new Set();
const pending = new Map();
const pluginEvents = new EventEmitter();
const autoLauncher = createFigmaAutoLauncher();
const updateStatus = (() => {
  try {
    return JSON.parse(process.env.LAYNTRA_UPDATE_STATUS || '{"state":"not_checked"}');
  } catch {
    return { state: "invalid_status" };
  }
})();
let bridgeRole = "starting";
let settleBridgeReady;
const bridgeReady = new Promise((resolve) => { settleBridgeReady = resolve; });

function activePluginOrNull() {
  return [...clients].find((socket) => socket.isFigmaPlugin && !socket.destroyed) || null;
}

function waitForPlugin(timeoutMs = 3_000) {
  if (activePluginOrNull()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onConnected = () => {
      clearTimeout(timeout);
      resolve(true);
    };
    const timeout = setTimeout(() => {
      pluginEvents.off("connected", onConnected);
      resolve(false);
    }, timeoutMs);
    pluginEvents.once("connected", onConnected);
  });
}

async function ensurePlugin() {
  if (activePluginOrNull()) return true;
  const launch = await autoLauncher.request();
  if (!["launching", "requested", "connected"].includes(launch.state)) return false;
  return waitForPlugin();
}

function sendFrame(socket, payload) {
  const body = Buffer.from(payload);
  let header;
  if (body.length < 126) {
    header = Buffer.from([0x81, body.length]);
  } else if (body.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  socket.write(Buffer.concat([header, body]));
}

function parseFrames(state, chunk, onMessage, onControl) {
  state.buffer = Buffer.concat([state.buffer, chunk]);
  while (state.buffer.length >= 2) {
    const first = state.buffer[0];
    const masked = Boolean(state.buffer[1] & 0x80);
    let length = state.buffer[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (state.buffer.length < 4) return;
      length = state.buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (state.buffer.length < 10) return;
      length = Number(state.buffer.readBigUInt64BE(2));
      offset = 10;
    }
    const maskLength = masked ? 4 : 0;
    if (!Number.isSafeInteger(length) || state.buffer.length < offset + maskLength + length) return;
    const mask = masked ? state.buffer.subarray(offset, offset + 4) : null;
    const payload = Buffer.from(state.buffer.subarray(offset + maskLength, offset + maskLength + length));
    state.buffer = state.buffer.subarray(offset + maskLength + length);
    if (mask) for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
    const opcode = first & 0x0f;
    if (opcode === 0x8 || opcode === 0x9 || opcode === 0xa) {
      onControl(opcode, payload);
      if (opcode === 0x8) return;
      continue;
    }
    if (opcode === 0x1) onMessage(payload.toString("utf8"));
  }
}

function activePlugin() {
  const client = activePluginOrNull();
  if (!client) throw new Error("Layntra for Figma is not connected. Automatic launch did not complete; hosted Figma MCP fallback is disabled.");
  return client;
}

function callPlugin(command, args = {}) {
  const requestId = crypto.randomUUID();
  const client = activePlugin();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error("Timed out waiting for Layntra for Figma. Hosted Figma MCP fallback is disabled."));
    }, 30_000);
    pending.set(requestId, { resolve, reject, timeout, client });
    sendFrame(client, JSON.stringify({ type: "command", requestId, command, args }));
  });
}

function handleBridgeMessage(socket, raw) {
  try {
    const message = JSON.parse(raw);
    if (message.type === "hello" && message.client === "layntra-figma") {
      socket.isFigmaPlugin = true;
      autoLauncher.markConnected();
      pluginEvents.emit("connected");
      return;
    }
    if (message.type === "connection-preference" && message.enabled === false) {
      socket.connectionDisabled = true;
      autoLauncher.suppress();
      return;
    }
    if (message.type === "controller-command") {
      Promise.resolve()
        .then(() => callPlugin(message.command, message.args))
        .then((data) => sendFrame(socket, JSON.stringify({ requestId: message.requestId, ok: true, data })))
        .catch((error) => sendFrame(socket, JSON.stringify({ requestId: message.requestId, ok: false, error: error.message })));
      return;
    }
    if (message.type !== "mcp-result" || !pending.has(message.requestId)) return;
    const request = pending.get(message.requestId);
    clearTimeout(request.timeout);
    pending.delete(message.requestId);
    message.ok ? request.resolve(message.data) : request.reject(new Error(message.data?.error || "Figma plugin failed"));
  } catch (error) {
    console.error("Invalid bridge message", error);
  }
}

const httpServer = createServer((_request, response) => {
  response.writeHead(404).end();
});
httpServer.on("upgrade", (request, socket) => {
  const key = request.headers["sec-websocket-key"];
  if (request.headers.upgrade?.toLowerCase() !== "websocket" || typeof key !== "string") {
    socket.destroy();
    return;
  }
  const accept = crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const state = { buffer: Buffer.alloc(0) };
  clients.add(socket);
  const removeClient = () => {
    if (socket.cleanedUp) return;
    socket.cleanedUp = true;
    const wasPlugin = socket.isFigmaPlugin;
    const wasDisabled = socket.connectionDisabled;
    clients.delete(socket);
    for (const [requestId, request] of pending) {
      if (request.client !== socket) continue;
      clearTimeout(request.timeout);
      pending.delete(requestId);
      request.reject(new Error("Layntra for Figma disconnected. Hosted Figma MCP fallback is disabled."));
    }
    if (wasPlugin && !activePluginOrNull()) {
      if (wasDisabled) {
        autoLauncher.suppress();
      } else {
        autoLauncher.markDisconnected();
        const retry = setTimeout(() => { void ensurePlugin(); }, 750);
        retry.unref?.();
      }
    }
  };
  socket.on("data", (chunk) => parseFrames(
    state,
    chunk,
    (message) => handleBridgeMessage(socket, message),
    (opcode, payload) => {
      if (opcode === 0x8) {
        removeClient();
        socket.end();
      } else if (opcode === 0x9 && payload.length <= 125) {
        socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
      }
    }
  ));
  socket.on("close", removeClient);
  socket.on("error", removeClient);
});
httpServer.on("error", (error) => {
  if (error.code === "EADDRINUSE" && PORT !== 0) {
    bridgeRole = "relay";
    console.error(`Layntra bridge relay ready. Primary WebSocket: ws://${HOST}:${PORT}`);
    settleBridgeReady();
    return;
  }
  console.error(`Layntra bridge failed: ${error.message}`);
  process.exitCode = 1;
  settleBridgeReady();
});
httpServer.listen(PORT, HOST, () => {
  bridgeRole = "primary";
  console.error(`Layntra bridge ready. WebSocket: ws://${HOST}:${httpServer.address().port}`);
  settleBridgeReady();
  const startup = setTimeout(() => { void ensurePlugin(); }, 500);
  startup.unref?.();
});

function endpoint() {
  return `${HOST}:${bridgeRole === "primary" ? httpServer.address().port : PORT}`;
}

const expectedContextSchema = {
  type: "object",
  properties: {
    pageId: { type: "string" },
    selectionIds: { type: "array", items: { type: "string" }, maxItems: 100 }
  },
  required: ["pageId", "selectionIds"]
};

const tools = [
  {
    name: "get_status",
    description: "Check whether the local bridge and Figma Desktop plugin are ready. Call this first when setup is uncertain.",
    inputSchema: { type: "object", properties: {} }
  },
  { name: "get_document", description: "Inspect a bounded tree of nodes on the current Figma page.", inputSchema: { type: "object", properties: {} } },
  { name: "get_selection", description: "Inspect the currently selected Figma nodes, including bounded descendants.", inputSchema: { type: "object", properties: {} } },
  {
    name: "create_nodes",
    description: "Create up to 100 editable FRAME, RECTANGLE, or TEXT nodes in the current Figma page.",
    inputSchema: {
      type: "object",
      properties: {
        expectedContext: expectedContextSchema,
        nodes: {
          type: "array", minItems: 1, maxItems: 100,
          items: {
            type: "object",
            required: ["type"],
            properties: {
              type: { type: "string", enum: ["FRAME", "RECTANGLE", "TEXT"] },
              parentId: { type: "string" }, name: { type: "string" },
              x: { type: "number" }, y: { type: "number" },
              width: { type: "number", exclusiveMinimum: 0 }, height: { type: "number", exclusiveMinimum: 0 },
              fill: { type: "string", pattern: "^#?[0-9A-Fa-f]{6}$" }, opacity: { type: "number", minimum: 0, maximum: 1 },
              cornerRadius: { type: "number", minimum: 0 }, text: { type: "string" },
              fontSize: { type: "number", exclusiveMinimum: 0 }, color: { type: "string", pattern: "^#?[0-9A-Fa-f]{6}$" }
            }
          }
        }
      },
      required: ["expectedContext", "nodes"]
    }
  },
  {
    name: "update_nodes",
    description: "Update common properties of up to 100 existing Figma nodes by ID. This tool does not delete nodes.",
    inputSchema: {
      type: "object",
      properties: {
        expectedContext: expectedContextSchema,
        updates: {
          type: "array", minItems: 1, maxItems: 100,
          items: {
            type: "object", required: ["id"],
            properties: {
              id: { type: "string" }, name: { type: "string" }, visible: { type: "boolean" },
              x: { type: "number" }, y: { type: "number" },
              width: { type: "number", exclusiveMinimum: 0 }, height: { type: "number", exclusiveMinimum: 0 },
              fill: { type: "string", pattern: "^#?[0-9A-Fa-f]{6}$" }, opacity: { type: "number", minimum: 0, maximum: 1 },
              text: { type: "string" }
            }
          }
        }
      },
      required: ["expectedContext", "updates"]
    }
  },
  {
    name: "undo_last",
    description: "Undo the latest committed Figma action when the current page and selection still match the post-apply context.",
    inputSchema: {
      type: "object",
      properties: { expectedContext: expectedContextSchema },
      required: ["expectedContext"]
    }
  },
  { name: "list_templates", description: "List editable AI event templates on the current Figma page.", inputSchema: { type: "object", properties: {} } },
  { name: "replace_guest_photo", description: "Replace every PHOTO / Replace speaker portrait frame with one local image.", inputSchema: { type: "object", properties: { imagePath: { type: "string", description: "Absolute path to a PNG, JPG, or WebP guest photo." } }, required: ["imagePath"] } },
  { name: "set_event_details", description: "Update named speaker, date, and time text layers in the active Figma page.", inputSchema: { type: "object", properties: { guestName: { type: "string" }, date: { type: "string" }, time: { type: "string" }, dateTime: { type: "string" } } } },
  { name: "create_waic_template", description: "Create an editable 1080×1920 WAIC/AI community event poster template.", inputSchema: { type: "object", properties: {} } },
  { name: "create_crossborder_template", description: "Transform TEMPLATE 05 into an editable 1080×1440 cross-border founders event poster.", inputSchema: { type: "object", properties: { imagePath: { type: "string", description: "Optional absolute path to a transparent guest PNG." } } } },
  { name: "place_guest_asset", description: "Place a transparent guest PNG as a reusable image asset card.", inputSchema: { type: "object", properties: { imagePath: { type: "string", description: "Absolute path to a transparent PNG." } }, required: ["imagePath"] } },
  { name: "redesign_crossborder_cohosts", description: "Redesign the CROSS-BORDER TALK poster for two co-hosts.", inputSchema: { type: "object", properties: { siaImagePath: { type: "string" }, vickyImagePath: { type: "string" } }, required: ["siaImagePath", "vickyImagePath"] } },
  { name: "redesign_crossborder_preserve_copy", description: "Redesign CROSS-BORDER TALK while retaining the supplied source-poster copy.", inputSchema: { type: "object", properties: { siaImagePath: { type: "string" }, vickyImagePath: { type: "string" } }, required: ["siaImagePath", "vickyImagePath"] } }
];

async function toolCall(name, args = {}) {
  if (!tools.some((tool) => tool.name === name)) throw new Error(`Unknown tool: ${name}`);
  await bridgeReady;
  if (bridgeRole === "relay") {
    if (name === "get_status") {
      const transport = {
        bridge: "ready",
        bridgeRole: "relay",
        transport: "local_loopback",
        endpoint: endpoint(),
        transportPolicy: "local_only",
        fallback: "none",
        autoLaunch: { state: "managed_by_primary", fallback: "none" },
        automaticUpdate: updateStatus
      };
      try {
        return {
          ...transport,
          figmaPlugin: "connected",
          ...await callPrimaryBridge("get_context", {}, { host: HOST, port: PORT, timeoutMs: 3_500 })
        };
      } catch (error) {
        if (!/not connected|Automatic launch did not complete|Timed out waiting for the primary/i.test(error.message)) throw error;
        return {
          ...transport,
          figmaPlugin: "not_connected",
          nextStep: "Resolve the primary bridge's local auto-launch state for Layntra for Figma. Hosted Figma MCP fallback is disabled."
        };
      }
    }
    return callPrimaryBridge(name, args, { host: HOST, port: PORT });
  }
  if (name === "get_status") {
    await ensurePlugin();
    const pluginConnected = Boolean(activePluginOrNull());
    const transport = {
      bridge: "ready",
      transport: "local_loopback",
      endpoint: endpoint(),
      transportPolicy: "local_only",
      fallback: "none",
      autoLaunch: autoLauncher.status(),
      automaticUpdate: updateStatus
    };
    if (!pluginConnected) return {
      ...transport,
      figmaPlugin: "not_connected",
      nextStep: "Resolve the reported local auto-launch state for Layntra for Figma. Hosted Figma MCP fallback is disabled."
    };
    return {
      ...transport,
      figmaPlugin: "connected",
      ...await callPlugin("get_context", {})
    };
  }
  if (!activePluginOrNull()) await ensurePlugin();
  if (name === "create_nodes" && (!Array.isArray(args.nodes) || args.nodes.length < 1 || args.nodes.length > 100)) {
    throw new Error("create_nodes requires 1–100 node specifications.");
  }
  if (name === "update_nodes" && (!Array.isArray(args.updates) || args.updates.length < 1 || args.updates.length > 100)) {
    throw new Error("update_nodes requires 1–100 updates.");
  }
  if (["replace_guest_photo", "place_guest_asset", "create_crossborder_template"].includes(name) && args.imagePath) {
    args = { ...args, imageBase64: (await readFile(args.imagePath)).toString("base64") };
    delete args.imagePath;
  }
  if (["redesign_crossborder_cohosts", "redesign_crossborder_preserve_copy"].includes(name)) {
    args = {
      siaBase64: (await readFile(args.siaImagePath)).toString("base64"),
      vickyBase64: (await readFile(args.vickyImagePath)).toString("base64")
    };
  }
  return callPlugin(name, args);
}

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

let stdinBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", async (chunk) => {
  stdinBuffer += chunk;
  const lines = stdinBuffer.split("\n");
  stdinBuffer = lines.pop();
  for (const line of lines.filter(Boolean)) {
    let request;
    try {
      request = JSON.parse(line);
      if (request.method === "initialize") {
        await bridgeReady;
        reply(request.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "layntra", version: "0.1.1" } });
      } else if (request.method === "tools/list") {
        reply(request.id, { tools });
      } else if (request.method === "tools/call") {
        const data = await toolCall(request.params.name, request.params.arguments);
        reply(request.id, { content: [{ type: "text", text: JSON.stringify(data) }] });
      }
    } catch (error) {
      reply(request?.id ?? null, { content: [{ type: "text", text: error.message }], isError: true });
    }
  }
});
