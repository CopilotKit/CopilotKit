import { lstat, mkdir, readdir, realpath, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(process.env.SDK_CHECKOUT ?? resolve(here, "../../.."));
const demo = createRequire(
  resolve(root, "examples/v2/react-native/demo/package.json"),
);
const store = resolve(root, "node_modules/.pnpm");
const expoVersion = createRequire(import.meta.url)("./package.json")
  .dependencies.expo;
const expoKey = `expo@${expoVersion}`;
const expo = (await readdir(store)).find(
  (name) => name === expoKey || name.startsWith(`${expoKey}_`),
);
if (!expo)
  throw new Error(
    `Install the SDK workspace dependencies, including Expo ${expoVersion}.`,
  );
const packages = {
  expo: resolve(store, expo, "node_modules/expo"),
  react: dirname(demo.resolve("react/package.json")),
  "react-native": dirname(demo.resolve("react-native/package.json")),
  "@copilotkit/react-native": resolve(root, "packages/react-native"),
  "@copilotkit/core": resolve(root, "packages/core"),
};
for (const [name, src] of Object.entries(packages)) {
  const target = resolve(here, "node_modules", name);
  await mkdir(dirname(target), { recursive: true });
  if (await lstat(target).catch(() => undefined)) {
    if ((await realpath(target)) !== (await realpath(src)))
      throw new Error("Existing dependency differs: " + name);
  } else await symlink(await realpath(src), target, "dir");
}
