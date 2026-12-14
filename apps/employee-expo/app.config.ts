import type { ConfigContext, ExpoConfig } from "expo/config";

export default ({ config }: ConfigContext): ExpoConfig => {
  const profile = process.env.EAS_BUILD_PROFILE;
  const appEnv = process.env.APP_ENV;
  const isTesting =
    appEnv === "preview" ||
    appEnv === "development" ||
    profile === "preview" ||
    profile === "development";

  return {
    ...config,
    name: isTesting ? "G2C Construction (Dev)" : (config.name ?? "G2C Construction"),
    slug: config.slug ?? "g2c-construction",
    scheme: isTesting ? "g2cconstructiondev" : "g2cconstruction",
    ios: {
      ...config.ios,
      bundleIdentifier: isTesting ? "com.go2clients.construction.dev" : "com.go2clients.construction",
    },
    android: {
      ...config.android,
      package: isTesting ? "com.go2clients.construction.dev" : "com.go2clients.construction",
    },
  };
};
