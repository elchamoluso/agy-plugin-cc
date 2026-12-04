#!/usr/bin/env node
// agy-broker — the background process of one delegated job (see lib/broker.mjs).
// Started by `agy-companion exec` and `continue --job`; never run it by hand.
// Usage: node agy-broker.mjs <job folder>

import path from "node:path";
import process from "node:process";

import { runBroker } from "./lib/broker.mjs";
import { appendEvent, loadJob, saveJob } from "./lib/jobs.mjs";

const dir = process.argv[2];
if (!dir || !path.isAbsolute(dir)) {
  process.stderr.write("usage: agy-broker.mjs <absolute job folder>\n");
  process.exit(2);
}

try {
  const job = await runBroker(dir);
  process.exit(job.status === "failed" ? 1 : 0);
} catch (error) {
  process.stderr.write(`${error?.stack ?? error}\n`);
  try {
    const job = loadJob(dir);
    saveJob({ ...job, status: "failed", error: `broker crashed: ${error?.message ?? error}`, endedAt: new Date().toISOString() });
    appendEvent(dir, { type: "broker", action: "crash", error: String(error?.message ?? error) });
  } catch {
    // nothing else to do
  }
  process.exit(1);
}
