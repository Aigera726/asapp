// WatermelonDB native code does not build with AGP 9 (Expo SDK 58).
// Without it the app uses the LokiJS file store, same as in Expo Go
// (see src/database/index.native.ts).
module.exports = {
  dependencies: {
    '@nozbe/watermelondb': {
      platforms: { android: null, ios: null },
    },
  },
};
