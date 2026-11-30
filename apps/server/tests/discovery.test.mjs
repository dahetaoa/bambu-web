import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { PrinterDiscovery, parseAdvertisement, discoveredConfig, isOnLan, lanInterfaces } from "../dist/discovery.js";
import { savePrinters } from "../dist/config.js";
import { PrinterManager } from "../dist/printer-manager.js";
import { BambuPrinter } from "@bambu-web/core";

const serial = "01P00C000000001";
const announcement = (sn = serial, start = "NOTIFY * HTTP/1.1") =>
  `${start}\r\nNT: urn:bambulab-com:device:3dprinter:1\r\nUSN: ${sn}\r\nLocation: 203.0.113.8\r\nDevModel.bambu.com: C12\r\nDevName.bambu.com: My P1S\r\n\r\n`;
const original = { id: "p1s", serialNumber: serial, name: "Custom name", model: "P1S", host: "192.168.1.53", accessCode: "test-only" };

test("parse Bambu advertisements and replies; ignore searches, malformed and unrelated traffic", () => {
  const expected = { host: "192.168.1.80", serialNumber: serial, name: "My P1S", model: "P1S" };
  assert.deepEqual(parseAdvertisement(announcement(), expected.host), expected);
  assert.deepEqual(parseAdvertisement(announcement(serial, "HTTP/1.1 200 OK").replace("NT:", "ST:"), expected.host), expected);
  assert.equal(parseAdvertisement(announcement(serial, "M-SEARCH * HTTP/1.1"), expected.host), null);
  assert.equal(parseAdvertisement(announcement().replace("3dprinter:1", "other:1"), expected.host), null);
  assert.equal(parseAdvertisement(announcement(""), expected.host), null);
  assert.equal(parseAdvertisement(announcement() + "NTS: ssdp:byebye\r\n", expected.host), null);
  assert.equal(parseAdvertisement(announcement(), "invalid"), null);
});

test("IP changes preserve credentials and identity; repeated advertisements are idempotent", () => {
  const device = parseAdvertisement(announcement(), "192.168.1.80");
  const changed = discoveredConfig([original], device);
  assert.deepEqual(changed, { ...original, host: device.host });
  assert.equal(original.host, "192.168.1.53");
  assert.equal(discoveredConfig([changed], device), null);
});

test("new serial creates a separate device using saved credentials, including when IP is reused", () => {
  const device = parseAdvertisement(announcement("03900000000001"), original.host);
  const added = discoveredConfig([original], device);
  assert.notEqual(added.id, original.id);
  assert.equal(added.serialNumber, device.serialNumber);
  assert.equal(added.accessCode, original.accessCode);
  assert.equal(added.name, device.name);
  assert.equal(discoveredConfig([original, added], device), null);
  assert.equal(discoveredConfig([], device), null);
});

test("only selected LAN subnets are accepted; automatic interface selection excludes Docker", () => {
  const addr = (address) => ({ address, family: "IPv4", internal: false, netmask: "255.255.255.0" });
  const networks = { eth0: [addr("192.168.1.4")], docker0: [addr("172.17.0.1")], lo: [{ ...addr("127.0.0.1"), internal: true }] };
  assert.deepEqual(lanInterfaces([], networks).map((i) => i.address), ["192.168.1.4"]);
  const selected = lanInterfaces(["192.168.1.4"], networks);
  assert.equal(isOnLan("192.168.1.80", selected), true);
  assert.equal(isOnLan("192.168.2.80", selected), false);
  assert.equal(isOnLan("203.0.113.8", selected), false);
});

test("discovered printer configuration survives reload without exposing the access code in file permissions", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "bambu-discovery-"));
  try {
    const cfg = { dataDir, printers: [original] };
    const changed = discoveredConfig(cfg.printers, parseAdvertisement(announcement(), "192.168.1.80"));
    savePrinters(cfg, [changed]);
    const saved = JSON.parse(readFileSync(join(dataDir, "printers.json"), "utf8"));
    assert.deepEqual(saved.printers, [changed]);
    assert.equal(statSync(join(dataDir, "printers.json")).mode & 0o777, 0o600);
    assert.equal(discoveredConfig(saved.printers, parseAdvertisement(announcement(), changed.host)), null);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("manager replaces connections on IP change, saves new devices and broadcasts only real changes", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "bambu-manager-"));
  const start = BambuPrinter.prototype.start;
  const stop = BambuPrinter.prototype.stop;
  const starts = [];
  const stops = [];
  const events = [];
  let manager;
  BambuPrinter.prototype.start = function () { starts.push(this.config.host); };
  BambuPrinter.prototype.stop = function () { stops.push(this.config.host); };
  try {
    const cfg = { dataDir, printers: [original], mock: false };
    manager = new PrinterManager(cfg, { addEvent: (...args) => events.push(args) });
    const previous = manager.get(original.id);
    let broadcasts = 0;
    manager.on("printers", () => broadcasts++);
    const moved = parseAdvertisement(announcement(), "192.168.1.80");
    manager.discover(moved);
    assert.deepEqual(starts, [original.host, moved.host]);
    assert.deepEqual(stops, [original.host]);
    assert.notEqual(manager.get(original.id).camera, previous.camera);
    assert.notEqual(manager.get(original.id).ftp, previous.ftp);
    assert.equal(manager.list()[0].host, moved.host);
    manager.discover(moved);
    assert.equal(broadcasts, 1);
    manager.discover(parseAdvertisement(announcement("03900000000001"), "192.168.1.81"));
    assert.equal(manager.list().length, 2);
    assert.equal(broadcasts, 2);
    assert.equal(cfg.printers[1].accessCode, original.accessCode);
    assert.equal(JSON.parse(readFileSync(join(dataDir, "printers.json"))).printers.length, 2);
    assert.equal(JSON.stringify(events).includes(original.accessCode), false);
  } finally {
    manager?.stopAll();
    BambuPrinter.prototype.start = start;
    BambuPrinter.prototype.stop = stop;
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("UDP discovery receives a printer advertisement, repeats scans and closes cleanly", async () => {
  const interfaces = lanInterfaces();
  assert.ok(interfaces.length, "test environment must have a network interface");
  const address = interfaces[0].address;
  const found = [];
  const discovery = new PrinterDiscovery({ enabled: true, intervalMs: 50, interfaces: [address], onPrinter: (device) => found.push(device) });
  const sender = createSocket("udp4");
  try {
    await discovery.start();
    assert.equal(discovery.status.lastError, null);
    assert.equal(discovery.status.scans, 1);
    sender.bind(0, address);
    await once(sender, "listening");
    await new Promise((resolve, reject) => sender.send(announcement(), 1990, address, (error) => error ? reject(error) : resolve()));
    for (let i = 0; i < 40 && (!found.length || discovery.status.scans < 2); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(found.length, 1);
    assert.equal(found[0].host, address);
    assert.equal(found[0].serialNumber, serial);
    assert.ok(discovery.status.lastFoundAt);
    assert.ok(discovery.status.scans >= 2);
    discovery.stop();
    const scans = discovery.status.scans;
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(discovery.status.scans, scans);
    assert.equal(discovery.status.enabled, false);
  } finally {
    discovery.stop();
    sender.close();
  }
});
