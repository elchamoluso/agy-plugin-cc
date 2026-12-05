// Minimal Agent Client Protocol (ACP) connection: newline-delimited JSON-RPC 2.0 over a
// pair of streams. `agy acp` speaks it on stdio. Only what the broker needs: requests in
// both directions, notifications, and a clean failure when the agent goes away.

import { EventEmitter } from "node:events";
import readline from "node:readline";

export class AcpError extends Error {
  constructor(message, rpc) {
    super(message);
    this.name = "AcpError";
    this.rpc = rpc ?? null;
  }
}

export class AcpConnection extends EventEmitter {
  #output;
  #nextId = 1;
  #pending = new Map();
  #requestHandler = null;
  #notificationHandler = null;
  #closed = false;

  // input: the agent's stdout (Readable). output: the agent's stdin (Writable).
  constructor(input, output) {
    super();
    this.#output = output;
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    lines.on("line", (line) => this.#onLine(line));
    lines.on("close", () => this.close(new AcpError("the agent closed the connection")));
    output.on?.("error", (error) => this.close(new AcpError(`cannot write to the agent: ${error.message}`)));
  }

  get closed() {
    return this.#closed;
  }

  onRequest(handler) {
    this.#requestHandler = handler;
  }

  onNotification(handler) {
    this.#notificationHandler = handler;
  }

  request(method, params) {
    if (this.#closed) {
      return Promise.reject(new AcpError(`connection closed before ${method}`));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, method });
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method, params) {
    if (!this.#closed) {
      this.#send({ jsonrpc: "2.0", method, params });
    }
  }

  close(reason = new AcpError("connection closed")) {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const { reject } of this.#pending.values()) {
      reject(reason);
    }
    this.#pending.clear();
    this.emit("close", reason);
  }

  #send(message) {
    this.emit("message", { direction: "out", message });
    try {
      this.#output.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.close(new AcpError(`cannot write to the agent: ${error.message}`));
    }
  }

  #onLine(line) {
    if (!line.trim()) {
      return;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.emit("garbage", line);
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.emit("garbage", line); // valid JSON, but not a message (null, a number, a list)
      return;
    }
    this.emit("message", { direction: "in", message });

    // A response to one of our requests.
    if (message.id !== undefined && message.method === undefined) {
      const waiter = this.#pending.get(message.id);
      if (!waiter) {
        return;
      }
      this.#pending.delete(message.id);
      if (message.error) {
        waiter.reject(new AcpError(`${waiter.method}: ${message.error.message ?? "error"}`, message.error));
      } else {
        waiter.resolve(message.result ?? null);
      }
      return;
    }

    if (typeof message.method !== "string") {
      this.emit("garbage", line);
      return;
    }

    // A request from the agent: it waits for our answer.
    if (message.id !== undefined) {
      this.#answer(message);
      return;
    }

    // A notification.
    try {
      this.#notificationHandler?.(message.method, message.params ?? {});
    } catch (error) {
      this.emit("handler-error", error);
    }
  }

  async #answer(message) {
    if (!this.#requestHandler) {
      this.#send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `not supported: ${message.method}` } });
      return;
    }
    try {
      const result = await this.#requestHandler(message.method, message.params ?? {});
      if (!this.#closed) {
        this.#send({ jsonrpc: "2.0", id: message.id, result: result ?? null });
      }
    } catch (error) {
      if (!this.#closed) {
        const code = Number.isInteger(error?.code) ? error.code : -32603;
        this.#send({ jsonrpc: "2.0", id: message.id, error: { code, message: error?.message ?? String(error) } });
      }
    }
  }
}
