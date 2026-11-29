import { describe, expect, it, vi } from "vitest";
import { LOCKET_UUIDS } from "@/domain/locket/uuids";
import {
  type BleDevice,
  type BleFailure,
  type BleManagerPort,
  BlePlxLocketLink,
  type BlePlxDeps,
  fromBase64,
  toBase64,
} from "@/infrastructure/ble/blePlxLocketLink";

const enc = (value: string) => toBase64(new TextEncoder().encode(value));
const PROOF = enc("a".repeat(64)); // what the radio sends: base64 of the 64 hex characters
const PROOF_TEXT = "a".repeat(64);

class FakeManager implements BleManagerPort {
  stateNow = "PoweredOn";
  enableCalls = 0;
  connected = new Set<string>();
  mtu = 185;
  connectFailures: Array<BleFailure | Error> = [];
  connectCalls = 0;
  cancelCalls = 0;
  scanArgs: { services: string[] | null; options: unknown } | null = null;
  scanListener: ((error: BleFailure | null, device: BleDevice | null) => void) | null = null;
  scanStopped = 0;
  reads = new Map<string, Array<() => Promise<string>>>();
  written: Array<{ via: "response" | "no-response"; command: string }> = [];
  quickAllowed = true;
  dropListeners: Array<{ id: string; listener: (error: BleFailure | null, device: unknown) => void; removed: boolean }> = [];
  monitors: Array<{ characteristic: string; listener: (e: BleFailure | null, c: { value?: string | null } | null) => void; removed: boolean }> = [];
  log: string[] = [];

  async state() {
    return this.stateNow;
  }
  async enable() {
    this.enableCalls += 1;
    this.stateNow = "PoweredOn";
  }
  startDeviceScan(
    services: string[] | null,
    options: unknown,
    listener: (error: BleFailure | null, device: BleDevice | null) => void,
  ) {
    this.scanArgs = { services, options };
    this.scanListener = listener;
    return Promise.resolve();
  }
  async stopDeviceScan() {
    this.scanStopped += 1;
  }
  async isDeviceConnected(id: string) {
    return this.connected.has(id);
  }
  async connectToDevice(id: string): Promise<BleDevice> {
    this.connectCalls += 1;
    const failure = this.connectFailures.shift();
    if (failure) throw failure;
    this.connected.add(id);
    return { id, mtu: this.mtu };
  }
  async requestMTUForDevice(id: string): Promise<BleDevice> {
    return { id, mtu: this.mtu };
  }
  async discoverAllServicesAndCharacteristicsForDevice(id: string) {
    this.log.push(`discover ${id}`);
  }
  async cancelDeviceConnection(id: string) {
    this.cancelCalls += 1;
    this.connected.delete(id);
  }
  onDeviceDisconnected(id: string, listener: (error: BleFailure | null, device: unknown) => void) {
    const entry = { id, listener, removed: false };
    this.dropListeners.push(entry);
    return {
      remove: () => {
        entry.removed = true;
      },
    };
  }
  /** The link goes away (the radio, or Android while it pairs). */
  drop(id: string) {
    this.connected.delete(id);
    for (const entry of this.dropListeners) if (!entry.removed && entry.id === id) entry.listener(null, {});
  }
  async characteristicsForDevice() {
    return [{ uuid: LOCKET_UUIDS.control.toUpperCase(), isWritableWithoutResponse: this.quickAllowed }];
  }
  async readCharacteristicForDevice(_id: string, _service: string, characteristic: string) {
    const next = this.reads.get(characteristic)?.shift();
    if (!next) throw new Error(`nothing queued for ${characteristic}`);
    return { value: await next() };
  }
  async writeCharacteristicWithResponseForDevice(_id: string, _s: string, _c: string, base64: string) {
    this.written.push({ via: "response", command: new TextDecoder().decode(fromBase64(base64)) });
  }
  async writeCharacteristicWithoutResponseForDevice(_id: string, _s: string, _c: string, base64: string) {
    this.written.push({ via: "no-response", command: new TextDecoder().decode(fromBase64(base64)) });
  }
  monitorCharacteristicForDevice(
    _id: string,
    _service: string,
    characteristic: string,
    listener: (e: BleFailure | null, c: { value?: string | null } | null) => void,
  ) {
    const entry = { characteristic, listener, removed: false };
    this.monitors.push(entry);
    return {
      remove: () => {
        entry.removed = true;
      },
    };
  }
  queueRead(characteristic: string, ...answers: Array<string | Error | (() => Promise<string>)>) {
    const list = this.reads.get(characteristic) ?? [];
    for (const answer of answers) {
      list.push(
        typeof answer === "function"
          ? answer
          : async () => {
              if (answer instanceof Error) throw answer;
              return answer;
            },
      );
    }
    this.reads.set(characteristic, list);
  }
}

function setup(overrides: Partial<BlePlxDeps> = {}, manager = new FakeManager()) {
  const link = new BlePlxLocketLink({
    manager,
    permissionProblem: async () => null,
    sleep: async () => undefined,
    bondRetryMs: 0,
    ...overrides,
  });
  return { link, manager };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("BlePlxLocketLink: finding lockets", () => {
  it("lists only ASK- devices, once per name, and scans without a service filter on Android", async () => {
    const { link, manager } = setup();
    const found: string[] = [];
    link.scan((locket) => found.push(`${locket.id}=${locket.name}`));
    await flush();
    expect(manager.scanArgs?.services).toBeNull();
    const hear = (device: Partial<BleDevice> & { id: string }) => manager.scanListener?.(null, { mtu: 23, ...device });
    hear({ id: "aa", name: null });
    hear({ id: "bb", name: "Headphones" });
    hear({ id: "aa", name: "ASK-ABC123", rssi: -50 });
    hear({ id: "aa", name: "ASK-ABC123", rssi: -48 });
    hear({ id: "cc", name: null, localName: "ASK-XYZ789" });
    expect(found).toEqual(["aa=ASK-ABC123", "cc=ASK-XYZ789"]);
  });

  it("scans for the locket's service on iPhone", async () => {
    const { link, manager } = setup({ scanServices: [LOCKET_UUIDS.service] });
    link.scan(() => undefined);
    await flush();
    expect(manager.scanArgs?.services).toEqual([LOCKET_UUIDS.service]);
  });

  it("says what is missing instead of scanning when a permission is refused", async () => {
    const { link, manager } = setup({ permissionProblem: async () => "ASK needs the Nearby devices permission." });
    const errors: string[] = [];
    link.scan(() => undefined, (message) => errors.push(message));
    await flush();
    expect(errors).toEqual(["ASK needs the Nearby devices permission."]);
    expect(manager.scanListener).toBeNull();
  });

  it("asks Android to turn Bluetooth on, and says so when it stays off", async () => {
    const asked = setup({ canAskToTurnOn: true });
    asked.manager.stateNow = "PoweredOff";
    asked.link.scan(() => undefined);
    await flush();
    expect(asked.manager.enableCalls).toBe(1);
    expect(asked.manager.scanListener).not.toBeNull();

    const off = setup();
    off.manager.stateNow = "PoweredOff";
    const errors: string[] = [];
    off.link.scan(() => undefined, (message) => errors.push(message));
    await flush();
    expect(errors).toEqual(["Turn Bluetooth on, then try again."]);
  });

  it("explains a scan that fails because Android's Location switch is off", async () => {
    const { link, manager } = setup();
    const errors: string[] = [];
    link.scan(() => undefined, (message) => errors.push(message));
    await flush();
    manager.scanListener?.({ message: "Location services are disabled", errorCode: 601 }, null);
    expect(errors[0]).toMatch(/Turn on Location/);
  });

  it("stops scanning, and stops reporting, when the caller stops", async () => {
    const { link, manager } = setup();
    const found: string[] = [];
    const stop = link.scan((locket) => found.push(locket.name));
    await flush();
    stop();
    manager.scanListener?.(null, { id: "aa", name: "ASK-LATE00", mtu: 23 });
    expect(found).toEqual([]);
    expect(manager.scanStopped).toBeGreaterThan(0);
  });
});

describe("BlePlxLocketLink: connecting", () => {
  it("connects, finds the services and reads", async () => {
    const { link, manager } = setup();
    await link.connect("aa");
    expect(manager.log).toContain("discover aa");
    manager.queueRead(LOCKET_UUIDS.info, enc("ASK-ABC123|1.4"));
    expect(await link.readInfo()).toBe("ASK-ABC123|1.4");
  });

  it("tries again when Android's first connection attempt fails", async () => {
    const { link, manager } = setup();
    manager.connectFailures.push(new Error("GATT error 133"));
    await link.connect("aa");
    expect(manager.connectCalls).toBe(2);
    expect(manager.cancelCalls).toBe(1);
  });

  it("gives up after three tries with a message the person can act on", async () => {
    const { link, manager } = setup();
    manager.connectFailures.push(new Error("one"), new Error("two"), new Error("three"));
    await expect(link.connect("aa")).rejects.toThrow(/Could not connect to the locket \(three\)\. Keep it next to the phone/);
    expect(manager.connectCalls).toBe(3);
  });

  it("refuses a phone whose packets are too small, without retrying", async () => {
    const { link, manager } = setup();
    manager.mtu = 23;
    await expect(link.connect("aa")).rejects.toThrow(/packets are too small/);
    expect(manager.connectCalls).toBe(1);
  });

  it("uses a connection the phone already has, and still finds the services", async () => {
    const { link, manager } = setup();
    manager.connected.add("aa");
    await link.connect("aa");
    expect(manager.connectCalls).toBe(0);
    expect(manager.log).toContain("discover aa");
  });

  it("does not connect while Bluetooth is off", async () => {
    const { link, manager } = setup();
    manager.stateNow = "PoweredOff";
    await expect(link.connect("aa")).rejects.toThrow(/Turn Bluetooth on/);
    expect(manager.connectCalls).toBe(0);
  });

  it("reports a lost connection to listeners, but not one it ended itself", async () => {
    const { link, manager } = setup();
    await link.connect("aa");
    const heard = vi.fn();
    link.onDisconnected(heard);
    manager.drop("aa");
    expect(heard).toHaveBeenCalledTimes(1);

    await link.connect("aa");
    await link.disconnect();
    manager.drop("aa");
    expect(heard).toHaveBeenCalledTimes(1);
    expect(manager.cancelCalls).toBeGreaterThan(0);
  });
});

describe("BlePlxLocketLink: pairing", () => {
  it("pairs when the first protected read fails, reconnecting after the system dropped the link", async () => {
    const { link, manager } = setup();
    await link.connect("aa");
    const lost = vi.fn();
    link.onDisconnected(lost);
    manager.queueRead(LOCKET_UUIDS.bondProof, async () => {
      manager.drop("aa"); // Android pairs, and the link goes away under the read
      throw new Error("Authentication is insufficient");
    }, PROOF, PROOF);
    await link.bond();
    expect(manager.connectCalls).toBe(2);
    expect(lost).not.toHaveBeenCalled(); // that drop was the pairing, not a lost locket
    expect(await link.readProof()).toBe(PROOF_TEXT);

    manager.drop("aa"); // afterwards a drop is a real one
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("retries the read when the link stayed up", async () => {
    const { link, manager } = setup();
    await link.connect("aa");
    manager.queueRead(LOCKET_UUIDS.bondProof, new Error("busy"), PROOF);
    await link.bond();
    expect(manager.connectCalls).toBe(1);
  });

  it("fails after three reads in a row fail (a wrong code or a cancelled box)", async () => {
    const { link, manager } = setup();
    await link.connect("aa");
    manager.queueRead(LOCKET_UUIDS.bondProof, new Error("no 1"), new Error("no 2"), new Error("no 3"));
    await expect(link.bond()).rejects.toThrow("no 3");
  });

  it("gives up on a read the radio never answers, and carries on with the next one", async () => {
    vi.useFakeTimers();
    try {
      const { link, manager } = setup();
      const connecting = link.connect("aa");
      await vi.advanceTimersByTimeAsync(10);
      await connecting;
      manager.queueRead(LOCKET_UUIDS.info, () => new Promise<string>(() => undefined));
      const stuck = link.readInfo();
      const outcome = expect(stuck).rejects.toThrow(/did not answer/);
      await vi.advanceTimersByTimeAsync(15_001);
      await outcome;
      manager.queueRead(LOCKET_UUIDS.info, enc("after"));
      expect(await link.readInfo()).toBe("after");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("BlePlxLocketLink: commands and notifications", () => {
  it("writes confirmations without waiting for a reply when the locket allows it, and everything else with one", async () => {
    const { link, manager } = setup();
    await link.connect("aa");
    await link.send("ACK SESSION000000001 64", { quick: true });
    await link.send("START");
    expect(manager.written).toEqual([
      { via: "no-response", command: "ACK SESSION000000001 64" },
      { via: "response", command: "START" },
    ]);
  });

  it("falls back to a reply for a locket flashed before quick writes existed", async () => {
    const { link, manager } = setup();
    manager.quickAllowed = false;
    await link.connect("aa");
    await link.send("ACK SESSION000000001 64", { quick: true });
    expect(manager.written).toEqual([{ via: "response", command: "ACK SESSION000000001 64" }]);
  });

  it("hands status text and audio frames to listeners until they stop", async () => {
    const { link, manager } = setup();
    await link.connect("aa");
    const statuses: string[] = [];
    const frames: number[][] = [];
    const stopStatus = link.onStatus((text) => statuses.push(text));
    link.onAudio((frame) => frames.push([...frame]));
    const status = manager.monitors.find((m) => m.characteristic === LOCKET_UUIDS.status);
    const audio = manager.monitors.find((m) => m.characteristic === LOCKET_UUIDS.audio);
    status?.listener(null, { value: enc("RECORDING") });
    audio?.listener(null, { value: toBase64(new Uint8Array([1, 2, 3])) });
    status?.listener({ message: "dropped" }, null);
    expect(statuses).toEqual(["RECORDING"]);
    expect(frames).toEqual([[1, 2, 3]]);
    stopStatus();
    expect(status?.removed).toBe(true);
  });

  it("refuses to talk while not connected", async () => {
    const { link } = setup();
    await expect(link.send("START")).rejects.toThrow("Not connected to a locket.");
    expect(() => link.onStatus(() => undefined)).toThrow("Not connected to a locket.");
  });
});
