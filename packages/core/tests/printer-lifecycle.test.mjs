import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { BambuPrinter } from "../dist/printer.js";

test("stopping a printer tolerates errors from the retired MQTT client", async () => {
  const printer = new BambuPrinter({ id: "test", host: "127.0.0.1" });
  const client = new EventEmitter();
  let force;
  let staleMessage = false;
  client.on("message", () => { staleMessage = true; });
  client.end = (value) => {
    force = value;
    setImmediate(() => client.emit("error", new Error("connack timeout")));
  };
  printer.client = client;
  printer.stop();
  await new Promise((resolve) => setImmediate(resolve));
  client.emit("message");
  assert.equal(force, true);
  assert.equal(staleMessage, false);
  assert.equal(printer.isConnected, false);
  assert.equal(printer.connectionInfo.state, "idle");
});
