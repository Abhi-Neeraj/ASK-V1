// Phone build: the locket over Bluetooth Low Energy with react-native-ble-plx. Needs a development or EAS build
// (Expo Go has no Bluetooth). The link's behaviour lives in blePlxLocketLink.ts (shared steps with the website's link,
// tested with a fake manager); this file only connects it to the real Bluetooth manager and the phone's permissions.
import { Platform } from "react-native";
import { BleManager } from "react-native-ble-plx";
import type { LocketLink } from "@/domain/locket/link";
import { LOCKET_UUIDS } from "@/domain/locket/uuids";
import { BlePlxLocketLink } from "@/infrastructure/ble/blePlxLocketLink";
import { permissionProblem } from "@/infrastructure/ble/blePermissions.native";

let shared: LocketLink | null = null;

export function getLocketLink(): LocketLink | null {
  shared ??= new BlePlxLocketLink({
    manager: new BleManager(),
    permissionProblem,
    // iOS must scan for the service to find anything in the background; Android checks the locket's name instead.
    scanServices: Platform.OS === "ios" ? [LOCKET_UUIDS.service] : null,
    canAskToTurnOn: Platform.OS === "android",
  });
  return shared;
}
