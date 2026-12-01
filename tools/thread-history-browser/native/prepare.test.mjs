import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);

test("prepare links the exact Expo patch declared by the native proof", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-proof-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = JSON.parse(
    await readFile(new URL("./package.json", import.meta.url)),
  );
  const expoVersion = manifest.dependencies.expo;
  const store = join(root, "node_modules/.pnpm");
  const app = join(root, "proof");
  const script = join(app, "prepare.mjs");
  const options = { env: { ...process.env, SDK_CHECKOUT: root } };
  await mkdir(app);
  await writeFile(join(app, "package.json"), JSON.stringify(manifest));
  await copyFile(new URL("./prepare.mjs", import.meta.url), script);
  for (const name of ["react", "react-native"]) {
    const pkg = join(root, "examples/v2/react-native/demo/node_modules", name);
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, "package.json"), JSON.stringify({ name }));
  }
  for (const name of ["react-native", "core"])
    await mkdir(join(root, "packages", name), { recursive: true });
  await mkdir(join(store, `expo@${expoVersion}0_peer/node_modules/expo`), {
    recursive: true,
  });

  await assert.rejects(run(process.execPath, [script], options), (error) => {
    assert.ok(error.stderr.includes(`Expo ${expoVersion}`));
    return true;
  });

  const expected = join(store, `expo@${expoVersion}_peer/node_modules/expo`);
  await mkdir(expected, { recursive: true });
  await run(process.execPath, [script], options);
  assert.equal(
    await realpath(join(app, "node_modules/expo")),
    await realpath(expected),
  );
});
