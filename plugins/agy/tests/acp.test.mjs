import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";

import { AcpConnection } from "../scripts/lib/acp.mjs";

function pair() {
  const toClient = new PassThrough();
  const toAgent = new PassThrough();
  const conn = new AcpConnection(toClient, toAgent);
  const sent = [];
  toAgent.on("data", (chunk) => sent.push(...chunk.toString().split("\n").filter(Boolean).map((l) => JSON.parse(l))));
  const agentSays = (m) => toClient.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  return { conn, sent, agentSays, toClient };
}

const tick = () => new Promise((r) => setImmediate(r));

test("requests resolve with their response, errors reject", async () => {
  const { conn, sent, agentSays } = pair();
  const ok = conn.request("initialize", { protocolVersion: 1 });
  const bad = conn.request("session/new", {});
  await tick();
  assert.deepEqual(sent.map((m) => [m.id, m.method]), [[1, "initialize"], [2, "session/new"]]);
  agentSays({ id: 2, error: { code: -32000, message: "nope" } });
  agentSays({ id: 1, result: { protocolVersion: 1 } });
  assert.deepEqual(await ok, { protocolVersion: 1 });
  await assert.rejects(bad, /session\/new: nope/);
});

test("agent requests get the handler's answer; notifications reach their handler", async () => {
  const { conn, sent, agentSays } = pair();
  const seen = [];
  conn.onNotification((method, params) => seen.push([method, params.n]));
  conn.onRequest(async (method) => {
    if (method === "boom") {
      throw new Error("handler failed");
    }
    return { outcome: { outcome: "selected", optionId: "allow" } };
  });
  agentSays({ method: "session/update", params: { n: 1 } });
  agentSays({ id: 7, method: "session/request_permission", params: {} });
  agentSays({ id: 8, method: "boom", params: {} });
  agentSays({ garbage: true });
  await tick();
  await tick();
  assert.deepEqual(seen, [["session/update", 1]]);
  assert.deepEqual(sent.find((m) => m.id === 7).result, { outcome: { outcome: "selected", optionId: "allow" } });
  assert.match(sent.find((m) => m.id === 8).error.message, /handler failed/);
});

test("closing rejects what is pending and refuses new requests", async () => {
  const { conn, toClient } = pair();
  const pending = conn.request("session/prompt", {});
  toClient.end();
  await assert.rejects(pending, /closed the connection/);
  await assert.rejects(conn.request("x", {}), /connection closed/);
  assert.equal(conn.closed, true);
});

test("JSON that is not a message (null, a number, a list) is garbage, not a crash", async () => {
  const { conn, toClient } = pair();
  const garbage = [];
  conn.on("garbage", (line) => garbage.push(line));
  for (const line of ["null", "42", "[1,2]", "\"text\""]) {
    toClient.write(`${line}\n`);
  }
  await tick();
  assert.deepEqual(garbage, ["null", "42", "[1,2]", "\"text\""]);
});
