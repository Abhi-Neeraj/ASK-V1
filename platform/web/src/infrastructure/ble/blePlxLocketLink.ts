// The phone's Bluetooth link to the locket (react-native-ble-plx), written against a small "manager" interface so it
// can be tested on a computer with a fake one. The real manager and the permission check are wired in
// getLocketLink.native.ts; nothing here imports React Native.
//
// It does what the website's link does (webBluetoothLink.ts), step for step, so the phone and the website behave the
// same way:
// - One Bluetooth operation at a time, each with a time limit (operationQueue.ts).
// - Pairing: reading BOND_PROOF makes the phone's system pair. Android often drops the link while it does, or fails
//   the first read, so the read is retried after reconnecting if the link went away (bondWithRetry).
// - Connecting is retried (Android's "GATT error 133" is usually gone a moment later), and the packet size is checked.
// - Confirmations and resend requests are written without waiting for a reply when the locket allows it.
//
// NOT RUN against a real locket where this was written: tested with a fake manager only.
import { HEADER_LEN } from "@/domain/device/framing";
import { BLOCK_BYTES } from "@/domain/locket/adpcm";
import type { FoundLocket, LocketLink } from "@/domain/locket/link";
import { LOCKET_UUIDS, REQUESTED_MTU } from "@/domain/locket/uuids";
import { BOND_RETRY_DELAY_MS, bondWithRetry, OperationQueue, SLOW_OPERATION_TIMEOUT_MS } from "@/infrastructure/ble/operationQueue";

/** The parts of react-native-ble-plx's BleManager, Device and Characteristic that this link uses. */
export type BleDevice = {
  id: string;
  name?: string | null;
  localName?: string | null;
  rssi?: number | null;
  mtu: number;
};
export type BleFailure = { message?: string; errorCode?: number };
export type BleSubscription = { remove(): void };
export type BleManagerPort = {
  state(): Promise<string>;
  enable?(): Promise<unknown>;
  startDeviceScan(
    serviceUuids: string[] | null,
    options: { allowDuplicates?: boolean; scanMode?: number } | null,
    listener: (error: BleFailure | null, device: BleDevice | null) => void,
  ): Promise<void> | void;
  stopDeviceScan(): Promise<void>;
  isDeviceConnected(id: string): Promise<boolean>;
  connectToDevice(id: string, options: { requestMTU?: number; timeout?: number }): Promise<BleDevice>;
  requestMTUForDevice(id: string, mtu: number): Promise<BleDevice>;
  discoverAllServicesAndCharacteristicsForDevice(id: string): Promise<unknown>;
  cancelDeviceConnection(id: string): Promise<unknown>;
  onDeviceDisconnected(id: string, listener: (error: BleFailure | null, device: unknown) => void): BleSubscription;
  characteristicsForDevice(id: string, service: string): Promise<Array<{ uuid: string; isWritableWithoutResponse?: boolean }>>;
  readCharacteristicForDevice(id: string, service: string, characteristic: string): Promise<{ value?: string | null }>;
  writeCharacteristicWithResponseForDevice(id: string, service: string, characteristic: string, base64: string): Promise<unknown>;
  writeCharacteristicWithoutResponseForDevice(id: string, service: string, characteristic: string, base64: string): Promise<unknown>;
  monitorCharacteristicForDevice(
    id: string,
    service: string,
    characteristic: string,
    listener: (error: BleFailure | null, characteristic: { value?: string | null } | null) => void,
  ): BleSubscription;
};

export type BlePlxDeps = {
  manager: BleManagerPort;
  /** Asks for the permissions scanning needs. A sentence for the person when one is missing, otherwise null. */
  permissionProblem: () => Promise<string | null>;
  /** Services to scan for. Android scans without one (the locket's name is checked instead); iOS needs it to scan at all in the background. */
  scanServices?: string[] | null;
  /** Android can ask the person to turn Bluetooth on from inside the app. */
  canAskToTurnOn?: boolean;
  sleep?: (ms: number) => Promise<void>;
  bondRetryMs?: number;
};

/** One AUDIO frame (header + block) per notification, plus the 3 bytes the link itself uses. */
const MIN_MTU = HEADER_LEN + BLOCK_BYTES + 3;
const NAME_PREFIX = "ASK-";
const SCAN_LOW_LATENCY = 2;
const CONNECT_TIMEOUT_MS = 15_000;
const CONNECT_ATTEMPTS = 3;
const CONNECT_RETRY_MS = 800;
/** Android needs a moment after a scan stops before a connection is reliable. */
const AFTER_SCAN_MS = 300;
const BOND_ATTEMPTS = 3;

const BLUETOOTH_OFF = "Turn Bluetooth on, then try again.";
const NO_PERMISSION = "ASK needs permission to use Bluetooth. Allow it in the phone's settings.";
const SCAN_FAILED = "Scanning for lockets failed. Turn Bluetooth off and on, then try again.";
const LOCATION_OFF =
  "Turn on Location in the phone's quick settings: Android needs it on to find Bluetooth devices (ASK does not read your location).";
const LOCATION_OFF_CODE = 601;

class TooSmallPackets extends Error {}

export const fromBase64 = (value: string | null | undefined): Uint8Array => {
  if (!value) return new Uint8Array(0);
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
};

export const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const sameUuid = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const reason = (error: unknown): string => (error instanceof Error ? error.message : (error as BleFailure | null)?.message ?? "");

export class BlePlxLocketLink implements LocketLink {
  private readonly manager: BleManagerPort;
  private readonly queue = new OperationQueue();
  private readonly listeners = new Set<() => void>();
  private deviceId: string | null = null;
  private dropWatch: BleSubscription | null = null;
  private monitors: BleSubscription[] = [];
  private quickWrites: boolean | null = null;
  /** True while the system pairs: the link drops and comes back then, and that is not a lost locket. */
  private pairing = false;

  constructor(private readonly deps: BlePlxDeps) {
    this.manager = deps.manager;
  }

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));
  }

  private requireDevice(): string {
    if (!this.deviceId) throw new Error("Not connected to a locket.");
    return this.deviceId;
  }

  /** Why Bluetooth cannot be used right now (a sentence for the person), or null when it can. */
  private async problem(): Promise<string | null> {
    const missing = await this.deps.permissionProblem();
    if (missing) return missing;
    let state = await this.manager.state();
    if (state === "PoweredOff" && this.deps.canAskToTurnOn && this.manager.enable) {
      await this.manager.enable().catch(() => undefined);
      state = await this.manager.state();
    }
    if (state === "PoweredOn") return null;
    if (state === "Unauthorized") return NO_PERMISSION;
    if (state === "Unsupported") return "This phone has no Bluetooth Low Energy.";
    return BLUETOOTH_OFF;
  }

  scan(onFound: (locket: FoundLocket) => void, onError?: (message: string) => void): () => void {
    let stopped = false;
    const seen = new Set<string>();
    void this.problem()
      .then(async (problem) => {
        if (stopped) return;
        if (problem) {
          onError?.(problem);
          return;
        }
        await this.manager.startDeviceScan(
          this.deps.scanServices ?? null,
          // Duplicates on: the name often arrives in a second advertisement, and each new name is reported once below.
          { allowDuplicates: true, scanMode: SCAN_LOW_LATENCY },
          (error, device) => {
            if (stopped) return;
            if (error) {
              onError?.(error.errorCode === LOCATION_OFF_CODE ? LOCATION_OFF : error.message || SCAN_FAILED);
              return;
            }
            const name = device?.name ?? device?.localName ?? "";
            if (!device || !name.startsWith(NAME_PREFIX)) return;
            const key = `${device.id}|${name}`;
            if (seen.has(key)) return;
            seen.add(key);
            onFound({ id: device.id, name, rssi: device.rssi ?? 0 });
          },
        );
      })
      .catch((error: unknown) => {
        if (!stopped) onError?.(reason(error) || SCAN_FAILED);
      });
    return () => {
      stopped = true;
      this.manager.stopDeviceScan().catch(() => undefined);
    };
  }

  async connect(id: string): Promise<void> {
    const problem = await this.problem();
    if (problem) throw new Error(problem);
    await this.manager.stopDeviceScan().catch(() => undefined);
    await this.sleep(AFTER_SCAN_MS);
    await this.queue.run(() => this.open(id), SLOW_OPERATION_TIMEOUT_MS);
  }

  /** Connects (up to three tries), makes the packets big enough, finds the locket's services, and starts watching for a drop. */
  private async open(id: string): Promise<void> {
    this.dropWatch?.remove();
    this.dropWatch = null;
    let lastError: unknown;
    for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await this.manager.cancelDeviceConnection(id).catch(() => undefined);
        await this.sleep(CONNECT_RETRY_MS);
      }
      try {
        if (!(await this.manager.isDeviceConnected(id))) await this.connectWithBigPackets(id);
        await this.manager.discoverAllServicesAndCharacteristicsForDevice(id);
        this.deviceId = id;
        this.quickWrites = null;
        this.dropWatch = this.manager.onDeviceDisconnected(id, () => this.dropped());
        return;
      } catch (error) {
        if (error instanceof TooSmallPackets) {
          await this.manager.cancelDeviceConnection(id).catch(() => undefined);
          throw error;
        }
        lastError = error;
      }
    }
    await this.manager.cancelDeviceConnection(id).catch(() => undefined);
    const why = reason(lastError);
    throw new Error(
      `Could not connect to the locket${why ? ` (${why})` : ""}. Keep it next to the phone, turn it off and on, and try again.`,
    );
  }

  private async connectWithBigPackets(id: string): Promise<void> {
    let device = await this.manager.connectToDevice(id, { requestMTU: REQUESTED_MTU, timeout: CONNECT_TIMEOUT_MS });
    if (device.mtu < MIN_MTU) device = await this.manager.requestMTUForDevice(id, REQUESTED_MTU).catch(() => device);
    if (device.mtu < MIN_MTU) throw new TooSmallPackets(`This phone's Bluetooth packets are too small for the locket (${device.mtu} bytes).`);
  }

  private dropped(): void {
    if (this.pairing) return;
    this.listeners.forEach((listener) => listener());
  }

  async disconnect(): Promise<void> {
    this.dropWatch?.remove();
    this.dropWatch = null;
    this.monitors.forEach((m) => m.remove());
    this.monitors = [];
    const id = this.deviceId;
    this.deviceId = null;
    this.quickWrites = null;
    if (id) await this.manager.cancelDeviceConnection(id).catch(() => undefined);
  }

  onDisconnected(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private read(characteristic: string, timeoutMs?: number): Promise<Uint8Array> {
    return this.queue.run(async () => {
      const result = await this.manager.readCharacteristicForDevice(this.requireDevice(), LOCKET_UUIDS.service, characteristic);
      return fromBase64(result.value);
    }, timeoutMs);
  }

  async readInfo(): Promise<string> {
    return text(await this.read(LOCKET_UUIDS.info));
  }

  async readNonce(): Promise<Uint8Array> {
    return this.read(LOCKET_UUIDS.pairNonce);
  }

  async bond(): Promise<void> {
    // Reading an encrypted characteristic makes the phone's operating system pair (it may show a box, or pair with
    // no code). Android often drops the link or fails the first read while it does: wait, reconnect if the link
    // went away, and read again. Two failures in a row mean a wrong code, a cancelled box or a stale pairing.
    this.pairing = true;
    try {
      await bondWithRetry({
        attempt: () => this.readProof(),
        recover: () => this.restoreLink(),
        attempts: BOND_ATTEMPTS,
        delayMs: this.deps.bondRetryMs ?? BOND_RETRY_DELAY_MS,
      });
    } finally {
      this.pairing = false;
    }
  }

  private async restoreLink(): Promise<void> {
    const id = this.requireDevice();
    if (await this.manager.isDeviceConnected(id).catch(() => false)) return;
    await this.queue.run(() => this.open(id), SLOW_OPERATION_TIMEOUT_MS);
  }

  async readProof(): Promise<string> {
    return text(await this.read(LOCKET_UUIDS.bondProof, SLOW_OPERATION_TIMEOUT_MS)).trim();
  }

  /** Whether the locket's CONTROL characteristic takes writes without a reply (a locket flashed before 2026-11-22 does not). */
  private async allowsQuickWrites(): Promise<boolean> {
    if (this.quickWrites === null) {
      const list = await this.manager.characteristicsForDevice(this.requireDevice(), LOCKET_UUIDS.service);
      const control = list.find((c) => sameUuid(c.uuid, LOCKET_UUIDS.control));
      this.quickWrites = Boolean(control?.isWritableWithoutResponse);
    }
    return this.quickWrites;
  }

  async send(command: string, options: { quick?: boolean } = {}): Promise<void> {
    const value = toBase64(new TextEncoder().encode(command));
    await this.queue.run(async () => {
      const device = this.requireDevice();
      // A confirmation or a resend request is not answered by the locket: send it without waiting for a reply.
      if (options.quick && (await this.allowsQuickWrites())) {
        await this.manager.writeCharacteristicWithoutResponseForDevice(device, LOCKET_UUIDS.service, LOCKET_UUIDS.control, value);
        return;
      }
      await this.manager.writeCharacteristicWithResponseForDevice(device, LOCKET_UUIDS.service, LOCKET_UUIDS.control, value);
    });
  }

  private monitor(characteristic: string, listener: (bytes: Uint8Array) => void): () => void {
    const subscription = this.manager.monitorCharacteristicForDevice(
      this.requireDevice(),
      LOCKET_UUIDS.service,
      characteristic,
      (error, value) => {
        // Errors here mean the link dropped; onDisconnected reports that.
        if (!error && value?.value) listener(fromBase64(value.value));
      },
    );
    this.monitors.push(subscription);
    return () => {
      subscription.remove();
      this.monitors = this.monitors.filter((m) => m !== subscription);
    };
  }

  onStatus(listener: (text: string) => void): () => void {
    return this.monitor(LOCKET_UUIDS.status, (bytes) => listener(text(bytes)));
  }

  onAudio(listener: (frame: Uint8Array) => void): () => void {
    return this.monitor(LOCKET_UUIDS.audio, listener);
  }
}
