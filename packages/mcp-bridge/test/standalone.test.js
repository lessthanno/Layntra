import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const bridgeDir = path.resolve(import.meta.dirname, "..");

function nextJsonLine(stream, child, label) {
  return new Promise((resolve, reject) => {
    let output = "";
    let stderr = "";
    const timeout = setTimeout(() => reject(new Error(
      `${label} timed out; exit=${child.exitCode}; stderr=${stderr}`
    )), 3_000);
    const onStdout = (chunk) => {
      output += chunk;
      const line = output.split("\n").find(Boolean);
      if (!line) return;
      clearTimeout(timeout);
      child.stdout.off("data", onStdout);
      child.stderr.off("data", onStderr);
      resolve(JSON.parse(line));
    };
    const onStderr = (chunk) => { stderr += chunk; };
    stream.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) return;
      clearTimeout(timeout);
      reject(new Error(`${label} exited with ${code}; stderr=${stderr}`));
    }, { once: true });
  });
}

test("bridge starts and answers MCP initialize without installed packages", async (t) => {
  const isolatedDir = await mkdtemp(path.join(tmpdir(), "layntra-bridge-"));
  const serverPath = path.join(isolatedDir, "server.mjs");
  await cp(path.join(bridgeDir, "server.js"), serverPath);
  await cp(path.join(bridgeDir, "figma-auto-launch.js"), path.join(isolatedDir, "figma-auto-launch.js"));
  await cp(path.join(bridgeDir, "relay-client.js"), path.join(isolatedDir, "relay-client.js"));

  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, LAYNTRA_PORT: "0", LAYNTRA_AUTO_LAUNCH: "0" },
    stdio: ["pipe", "pipe", "pipe"]
  });
  t.after(async () => {
    child.kill();
    await rm(isolatedDir, { recursive: true, force: true });
  });

  const response = await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => reject(new Error(`Timed out. stderr: ${stderr}`)), 3_000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const line = stdout.split("\n").find(Boolean);
      if (!line) return;
      clearTimeout(timeout);
      resolve(JSON.parse(line));
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code !== 0) {
        clearTimeout(timeout);
        reject(new Error(`Bridge exited with ${code}. stderr: ${stderr}`));
      }
    });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } }
    })}\n`);
  });

  assert.equal(response.id, 1);
  assert.equal(response.result.serverInfo.name, "layntra");
  assert.equal(response.result.serverInfo.version, "0.1.1");
  assert.ok(response.result.capabilities.tools);
});

test("bridge advertises bounded generic design tools", async (t) => {
  const child = spawn(process.execPath, [path.join(bridgeDir, "server.js")], {
    env: { ...process.env, LAYNTRA_PORT: "0", LAYNTRA_AUTO_LAUNCH: "0" },
    stdio: ["pipe", "pipe", "pipe"]
  });
  t.after(() => child.kill());

  const response = await new Promise((resolve, reject) => {
    let stdout = "";
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for tools/list")), 3_000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const line = stdout.split("\n").find(Boolean);
      if (!line) return;
      clearTimeout(timeout);
      resolve(JSON.parse(line));
    });
    child.on("error", reject);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  });

  const names = response.result.tools.map((tool) => tool.name);
  assert.deepEqual(["get_status", "get_document", "get_selection", "create_nodes", "update_nodes", "undo_last"].filter((name) => !names.includes(name)), []);
  const createNodes = response.result.tools.find((tool) => tool.name === "create_nodes");
  assert.equal(createNodes.inputSchema.properties.nodes.maxItems, 100);
  assert.ok(createNodes.inputSchema.properties.expectedContext);
  assert.ok(createNodes.inputSchema.required.includes("expectedContext"));
  const updateNodes = response.result.tools.find((tool) => tool.name === "update_nodes");
  assert.ok(updateNodes.inputSchema.properties.expectedContext);
  assert.ok(updateNodes.inputSchema.required.includes("expectedContext"));
  const undoLast = response.result.tools.find((tool) => tool.name === "undo_last");
  assert.ok(undoLast.inputSchema.properties.expectedContext);
});

test("multiple MCP clients share one loopback bridge", async (t) => {
  const primary = spawn(process.execPath, [path.join(bridgeDir, "server.js")], {
    env: { ...process.env, LAYNTRA_PORT: "0", LAYNTRA_AUTO_LAUNCH: "0" },
    stdio: ["pipe", "pipe", "pipe"]
  });
  t.after(() => primary.kill());

  const port = await new Promise((resolve, reject) => {
    let stderr = "";
    const timeout = setTimeout(() => reject(new Error(`Primary startup timed out: ${stderr}`)), 3_000);
    primary.stderr.on("data", (chunk) => {
      stderr += chunk;
      const match = stderr.match(/127\.0\.0\.1:(\d+)/);
      if (!match) return;
      clearTimeout(timeout);
      resolve(Number(match[1]));
    });
    primary.on("error", reject);
  });

  const secondary = spawn(process.execPath, [path.join(bridgeDir, "server.js")], {
    env: { ...process.env, LAYNTRA_PORT: String(port), LAYNTRA_AUTO_LAUNCH: "0" },
    stdio: ["pipe", "pipe", "pipe"]
  });
  t.after(() => secondary.kill());

  let responsePromise = nextJsonLine(secondary.stdout, secondary, "secondary initialize");
  secondary.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 20,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "second-client", version: "1.0.0" } }
  })}\n`);
  let response = await responsePromise;
  assert.equal(response.id, 20);
  assert.equal(response.result.serverInfo.name, "layntra");

  responsePromise = nextJsonLine(secondary.stdout, secondary, "secondary get_status");
  secondary.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 21,
    method: "tools/call",
    params: { name: "get_status", arguments: {} }
  })}\n`);
  response = await responsePromise;
  const status = JSON.parse(response.result.content[0].text);
  assert.equal(status.bridge, "ready");
  assert.equal(status.transport, "local_loopback");
  assert.equal(status.endpoint, `127.0.0.1:${port}`);
  assert.equal(status.figmaPlugin, "not_connected");
});

test("status explains how to connect when Figma is not open", async (t) => {
  const child = spawn(process.execPath, [path.join(bridgeDir, "bootstrap.js")], {
    env: { ...process.env, LAYNTRA_PORT: "0", LAYNTRA_AUTO_LAUNCH: "0", LAYNTRA_AUTO_UPDATE: "0" },
    stdio: ["pipe", "pipe", "pipe"]
  });
  t.after(() => child.kill());

  const response = await new Promise((resolve, reject) => {
    let stdout = "";
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for get_status")), 3_000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const line = stdout.split("\n").find(Boolean);
      if (!line) return;
      clearTimeout(timeout);
      resolve(JSON.parse(line));
    });
    child.on("error", reject);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_status", arguments: {} }
    })}\n`);
  });

  const status = JSON.parse(response.result.content[0].text);
  assert.equal(status.bridge, "ready");
  assert.equal(status.transport, "local_loopback");
  assert.match(status.endpoint, /^127\.0\.0\.1:\d+$/);
  assert.equal(status.transportPolicy, "local_only");
  assert.equal(status.fallback, "none");
  assert.equal(status.autoLaunch.state, "disabled");
  assert.equal(status.automaticUpdate.state, "disabled");
  assert.equal(status.figmaPlugin, "not_connected");
  assert.match(status.nextStep, /Layntra for Figma/);
});
