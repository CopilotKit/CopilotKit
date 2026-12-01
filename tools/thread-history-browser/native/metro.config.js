const { getDefaultConfig } = require("expo/metro-config");
const path = require("node:path");
const config = getDefaultConfig(__dirname);
const repo = path.resolve(process.env.SDK_CHECKOUT);
config.watchFolders = [
  ...["react-core", "react-native", "core", "shared"].map((n) =>
    path.join(repo, "packages", n),
  ),
  path.join(repo, "node_modules"),
];
config.resolver.nodeModulesPaths = [
  path.join(__dirname, "node_modules"),
  path.join(repo, "node_modules"),
];
config.resolver.resolveRequest = (ctx, name, platform) => {
  if (name.startsWith("node:")) return { type: "empty" };
  const singleton = /^(react-native|react|react-dom)(\/|$)/.test(name);
  return ctx.resolveRequest(
    singleton
      ? { ...ctx, originModulePath: path.join(__dirname, "index.js") }
      : ctx,
    name,
    platform,
  );
};
module.exports = config;
