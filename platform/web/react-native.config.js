// The Android and iOS builds must not link onnxruntime-react-native: it is only used by the old on-device voice
// engine (a lazy import that no screen reaches), and its Android build script does not run on Gradle 9
// ("Could not get unknown property 'VersionNumber'"). The package stays installed for the JavaScript import.
module.exports = {
  dependencies: {
    "onnxruntime-react-native": {
      platforms: { android: null, ios: null },
    },
  },
};
