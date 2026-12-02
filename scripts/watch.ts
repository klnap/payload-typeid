import { spawn } from "node:child_process";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { resolve, relative, dirname } from "node:path";
import { watch } from "node:fs";

const root = resolve(import.meta.dir, "..");
const source = resolve(root, "src");
const stage = resolve(root, ".dist-development");
const out = resolve(root, "dist");
let running = false;
let pending = false;
let closed = false;
const bun = process.execPath;

async function copyTree(from: string, to: string) {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const src = resolve(from, entry.name),
      dst = resolve(to, entry.name);
    if (entry.isDirectory()) await copyTree(src, dst);
    else if (entry.isFile()) {
      await mkdir(dirname(dst), { recursive: true });
      const temp = `${dst}.tmp-${process.pid}`;
      await cp(src, temp);
      await (await import("node:fs/promises")).rename(temp, dst);
    }
  }
}
async function files(dir: string, base = dir): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) result.push(...(await files(path, base)));
    else result.push(relative(base, path));
  }
  return result;
}
async function build() {
  if (running) {
    pending = true;
    return;
  }
  running = true;
  do {
    pending = false;
    await rm(stage, { recursive: true, force: true });
    const child = spawn(bun, ["run", "tsc", "-p", "tsconfig.build.json", "--outDir", stage], {
      cwd: root,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    const code = await new Promise<number>((resolveCode) =>
      child.on("close", (value) => resolveCode(value ?? 1)),
    );
    if (code === 0) {
      const next = new Set(await files(stage));
      for (const old of await files(out).catch(() => []))
        if (!next.has(old)) await rm(resolve(out, old), { force: true });
      await copyTree(stage, out);
      console.log(`[typeid] development build updated (${next.size} files)`);
    } else console.error("[typeid] development build failed; last usable dist remains in place");
    await rm(stage, { recursive: true, force: true });
  } while (pending && !closed);
  running = false;
}

await build();
if (process.argv.includes("--once")) process.exit(0);
const watcher = watch(source, { recursive: true }, () => {
  pending = true;
  void build();
});
console.log("[typeid] watching src/**/*.ts");
function stop() {
  closed = true;
  watcher.close();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
