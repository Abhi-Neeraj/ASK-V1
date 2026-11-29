// What the phone must allow before ASK can find and talk to a locket.
//   Android 12 and newer: "Nearby devices" (BLUETOOTH_SCAN and BLUETOOTH_CONNECT). The app declares that it never
//     uses scanning to find the phone's position (app.json: neverForLocation), so location is not asked for.
//   Android 11 and older: Android itself ties Bluetooth scanning to the Location permission (ASK does not read it).
//   iPhone: the system asks by itself the first time Bluetooth is used.
import { PermissionsAndroid, Platform, type Permission } from "react-native";

const NEARBY_DEVICES = "ASK needs the Nearby devices permission to find your locket. Allow it when asked.";
const NEARBY_BLOCKED =
  "ASK was told not to ask for Nearby devices again. Open Settings, Apps, ASK, Permissions, and allow Nearby devices.";
const LOCATION = "Android needs the Location permission to find Bluetooth devices (ASK does not read your location). Allow it when asked.";
const LOCATION_BLOCKED =
  "ASK was told not to ask for Location again. Open Settings, Apps, ASK, Permissions, and allow Location (Android needs it to find Bluetooth devices).";

/** A sentence for the person when a permission is missing, otherwise null. */
export async function permissionProblem(): Promise<string | null> {
  if (Platform.OS !== "android") return null;
  const level = typeof Platform.Version === "number" ? Platform.Version : Number(Platform.Version);
  const nearby = level >= 31;
  const wanted: Permission[] = nearby
    ? [PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN, PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT]
    : [PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION];
  const answers = await PermissionsAndroid.requestMultiple(wanted);
  const results = wanted.map((permission) => answers[permission]);
  if (results.every((result) => result === PermissionsAndroid.RESULTS.GRANTED)) return null;
  const blocked = results.some((result) => result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN);
  if (nearby) return blocked ? NEARBY_BLOCKED : NEARBY_DEVICES;
  return blocked ? LOCATION_BLOCKED : LOCATION;
}
