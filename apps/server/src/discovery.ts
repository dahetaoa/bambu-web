import * as dgram from "node:dgram";
import * as os from "node:os";
import { isIPv4 } from "node:net";
import { MODEL_ID_TO_NAME, inferModelFromSerial, type PrinterConfig } from "@bambu-web/core";

const GROUP = "239.255.255.250";
const PORTS = [1990, 2021];
const DEVICE_TYPE = "urn:bambulab-com:device:3dprinter:1";

export interface DiscoveredPrinter {
  host: string;
  serialNumber: string;
  name?: string;
  model?: string;
}

export interface LanInterface {
  name: string;
  address: string;
  netmask: string;
}

export function lanInterfaces(selection: string[] = [], networks = os.networkInterfaces()): LanInterface[] {
  return Object.entries(networks).flatMap(([name, addresses]) =>
    (addresses ?? []).filter((a) => a.family === "IPv4" && !a.internal &&
      (selection.length ? selection.includes(name) || selection.includes(a.address) :
        !/^(docker|veth|br-|virbr|tailscale|tun|wg)/.test(name)))
      .map((a) => ({ name, address: a.address, netmask: a.netmask })),
  );
}

export function isOnLan(host: string, interfaces: LanInterface[]): boolean {
  if (!isIPv4(host)) return false;
  const ip = host.split(".").map(Number);
  return interfaces.some((iface) => {
    const local = iface.address.split(".").map(Number);
    const mask = iface.netmask.split(".").map(Number);
    return ip.every((n, i) => (n & mask[i]) === (local[i] & mask[i]));
  });
}

/** Accept printer advertisements/replies, never our own M-SEARCH requests. */
export function parseAdvertisement(message: string, host: string): DiscoveredPrinter | null {
  if (!isIPv4(host) || message.length > 8192) return null;
  const lines = message.split(/\r?\n/);
  if (!/^(NOTIFY \* HTTP\/1\.1|HTTP\/1\.1 200(?: OK)?)$/i.test(lines[0])) return null;
  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const i = line.indexOf(":");
    if (i > 0) headers.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
  }
  if ((headers.get("nt") ?? headers.get("st")) !== DEVICE_TYPE || headers.get("nts") === "ssdp:byebye") return null;
  const serialNumber = (headers.get("usn") ?? "").replace(/^uuid:/i, "").split("::")[0];
  if (!/^[A-Za-z0-9]{8,32}$/.test(serialNumber)) return null;
  // Use the datagram source, not an arbitrary address supplied in Location.
  const modelId = headers.get("devmodel.bambu.com") ?? "";
  return {
    host, serialNumber,
    name: headers.get("devname.bambu.com")?.slice(0, 100),
    model: MODEL_ID_TO_NAME[modelId] ?? inferModelFromSerial(serialNumber),
  };
}

/** Preserve the identity, name, credentials and history of an existing device. */
export function discoveredConfig(printers: PrinterConfig[], device: DiscoveredPrinter): PrinterConfig | null {
  const existing = printers.find((p) => p.serialNumber === device.serialNumber);
  if (existing) return existing.host === device.host ? null : { ...existing, host: device.host };
  const template = printers.find((p) => p.accessCode);
  if (!template) return null;
  let id = `discovered-${device.serialNumber.toLowerCase()}`;
  while (printers.some((p) => p.id === id)) id += "-new";
  return {
    id, name: device.name || `Bambu ${device.model ?? "Printer"} ${device.serialNumber.slice(-4)}`,
    host: device.host, serialNumber: device.serialNumber,
    model: device.model, accessCode: template.accessCode,
  };
}

export class PrinterDiscovery {
  private sockets: dgram.Socket[] = [];
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private scanning = false;
  private interfaces: LanInterface[] = [];
  private state = {
    enabled: false, intervalMs: 60_000, scans: 0,
    lastScanAt: null as string | null, lastFoundAt: null as string | null,
    lastError: null as string | null,
  };

  constructor(private options: {
    enabled: boolean;
    intervalMs: number;
    interfaces: string[];
    onPrinter: (device: DiscoveredPrinter) => void;
  }) {
    this.state.intervalMs = options.intervalMs;
  }

  get status() {
    return { ...this.state, interfaces: this.interfaces.map((i) => i.address) };
  }

  async start() {
    if (!this.options.enabled || !this.stopped) return;
    this.stopped = false;
    this.state.enabled = true;
    this.interfaces = lanInterfaces(this.options.interfaces);
    if (!this.interfaces.length) {
      this.state.lastError = "未找到用于发现打印机的局域网网卡，请检查 BAMBU_DISCOVERY_INTERFACES";
      return;
    }
    for (const port of PORTS) {
      if (this.stopped) return;
      const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
      this.sockets.push(socket);
      socket.on("error", (error) => { this.state.lastError = error.message; });
      socket.on("message", (buffer, remote) => {
        if (this.stopped || !isOnLan(remote.address, this.interfaces)) return;
        const device = parseAdvertisement(buffer.toString("utf8"), remote.address);
        if (!device) return;
        this.state.lastFoundAt = new Date().toISOString();
        try { this.options.onPrinter(device); }
        catch (error) { this.state.lastError = `保存发现的打印机失败：${(error as Error).message}`; }
      });
      const bound = await new Promise<boolean>((resolve) => {
        const failed = () => resolve(false);
        socket.once("error", failed);
        socket.bind(port, "0.0.0.0", () => { socket.off("error", failed); resolve(true); });
      });
      if (!bound) {
        this.sockets = this.sockets.filter((s) => s !== socket);
        try { socket.close(); } catch { /* not bound */ }
        continue;
      }
      if (this.stopped) return;
      socket.setMulticastTTL(1);
      socket.setMulticastLoopback(false);
      for (const iface of this.interfaces) {
        try { socket.addMembership(GROUP, iface.address); }
        catch (error) { this.state.lastError = (error as Error).message; }
      }
    }
    if (this.stopped) return;
    await this.scan();
    if (this.stopped) return;
    this.timer = setInterval(() => void this.scan(), this.options.intervalMs);
    this.timer.unref();
  }

  async scan() {
    if (this.stopped || this.scanning) return;
    this.scanning = true;
    this.state.lastScanAt = new Date().toISOString();
    this.state.scans++;
    try {
      for (const socket of this.sockets) {
        for (const iface of this.interfaces) {
          if (this.stopped) return;
          socket.setMulticastInterface(iface.address);
          for (const port of PORTS) {
            const message = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${GROUP}:${port}\r\nMAN: "ssdp:discover"\r\nMX: 3\r\nST: ${DEVICE_TYPE}\r\n\r\n`);
            await new Promise<void>((resolve, reject) => {
              socket.send(message, port, GROUP, (error) => error ? reject(error) : resolve());
            });
          }
        }
      }
    } catch (error) {
      if (!this.stopped) this.state.lastError = (error as Error).message;
    } finally {
      this.scanning = false;
    }
  }

  stop() {
    this.stopped = true;
    this.state.enabled = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const socket of this.sockets) {
      try { socket.close(); } catch { /* already closed */ }
    }
    this.sockets = [];
  }
}
