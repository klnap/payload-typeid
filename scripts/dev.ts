import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const app = resolve(root, "example/payload");
const pgPort = Number(process.env.TYPEID_POSTGRES_PORT ?? 55436);
const appPort = Number(process.env.TYPEID_PORT ?? 4300);
if (!process.versions.bun) throw new Error("Run the playground with Bun: `bun run dev`.");
for (const [label, port] of [
  ["TYPEID_POSTGRES_PORT", pgPort],
  ["TYPEID_PORT", appPort],
] as const) {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${label} must be an integer from 1 through 65535.`);
  }
}
if (pgPort === appPort) throw new Error("PostgreSQL and Payload ports must differ.");
if (!process.env.BUN_INSTALL)
  console.warn("BUN_INSTALL is not set; continuing with the available Bun executable.");
async function portAvailable(port: number, label: string) {
  await new Promise<void>((ok, fail) => {
    const server = net.createServer();
    server.once("error", () =>
      fail(
        new Error(
          `${label} port ${port} is already in use. Set ${label === "Payload" ? "TYPEID_PORT" : "TYPEID_POSTGRES_PORT"} to a free fixed port.`,
        ),
      ),
    );
    server.listen(port, "127.0.0.1", () => server.close(() => ok()));
  });
}
await portAvailable(pgPort, "PostgreSQL");
await portAvailable(appPort, "Payload");
const envPath = resolve(app, ".env");
let env = "";
try {
  env = await readFile(envPath, "utf8");
} catch {
  env = await readFile(resolve(app, ".env.example"), "utf8");
  env = env
    .replace("replace-with-a-local-secret", randomBytes(32).toString("hex"))
    .replace("replace-with-a-local-password", randomBytes(18).toString("base64url"));
}
env = env
  .replace(
    /^DATABASE_URL=.*$/m,
    `DATABASE_URL=postgres://payload_typeid_dev:local_typeid_only@127.0.0.1:${pgPort}/payload_typeid_dev`,
  )
  .replace(
    /^PAYLOAD_PUBLIC_SERVER_URL=.*$/m,
    `PAYLOAD_PUBLIC_SERVER_URL=http://127.0.0.1:${appPort}`,
  )
  .replace(/^TYPEID_PORT=.*$/m, `TYPEID_PORT=${appPort}`);
if (/PAYLOAD_SECRET=(generate-locally|replace-with-a-local-secret)/.test(env))
  env = env.replace(/^PAYLOAD_SECRET=.*$/m, `PAYLOAD_SECRET=${randomBytes(32).toString("hex")}`);
if (/PLAYGROUND_ADMIN_PASSWORD=(generate-locally|replace-with-a-local-password)/.test(env))
  env = env.replace(
    /^PLAYGROUND_ADMIN_PASSWORD=.*$/m,
    `PLAYGROUND_ADMIN_PASSWORD=${randomBytes(18).toString("base64url")}`,
  );
await writeFile(envPath, env, { mode: 0o600 });
await chmod(envPath, 0o600);
await mkdir(resolve(app, "data/email-outbox"), { recursive: true });
try {
  await access(resolve(app, "node_modules/.bin/next"));
} catch {
  throw new Error("Dependencies are missing. Run `bun install` from the package root first.");
}
const localEnv = Object.fromEntries(
  env
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith("#") && line.includes("="))
    .map((line) => {
      const i = line.indexOf("=");
      return [line.slice(0, i), line.slice(i + 1)];
    }),
);
const run = (cmd: string, args: string[], cwd = root, extra: Record<string, string> = {}) =>
  new Promise<void>((ok, fail) => {
    const child = spawn(cmd, args, {
      cwd,
      env: {
        ...process.env,
        ...localEnv,
        ...extra,
        TYPEID_POSTGRES_PORT: String(pgPort),
        TYPEID_PORT: String(appPort),
      },
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    child.once("error", fail);
    child.once("close", (code) =>
      code === 0 ? ok() : fail(new Error(`${cmd} ${args.join(" ")} exited ${code}`)),
    );
  });
await run("docker", ["compose", "-f", "example/compose.yaml", "up", "-d", "--wait"]);
await run("bun", ["run", "dev:package", "--", "--once"]);
await run("bun", ["run", "importmap"], app);
await run("bun", ["run", "types"], app);
if ((process.env.TYPEID_STRATEGY ?? localEnv.TYPEID_STRATEGY) === "secondary") {
  await run("bun", ["run", "prepare:secondary"], app, {
    PAYLOAD_DB_PUSH: "true",
    PAYLOAD_FORCE_DRIZZLE_PUSH: "true",
    TYPEID_SECONDARY_PREPARE: "true",
  });
}
const children: ChildProcess[] = [];
function start(cmd: string, args: string[], cwd: string) {
  const child = spawn(cmd, args, {
    cwd,
    env: {
      ...process.env,
      ...localEnv,
      TYPEID_POSTGRES_PORT: String(pgPort),
      TYPEID_PORT: String(appPort),
    },
    stdio: "inherit",
    detached: process.platform !== "win32",
    shell: process.platform === "win32",
  });
  children.push(child);
  child.once("error", (error) => {
    console.error(error);
    shutdown(1);
  });
  child.once("close", (code) => {
    if (!stopping) shutdown(code ?? 1);
  });
}
let stopping = false;
function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (!child.pid) continue;
    try {
      if (process.platform === "win32") child.kill("SIGTERM");
      else process.kill(-child.pid, "SIGTERM");
    } catch {}
  }
  setTimeout(() => process.exit(code), 800).unref();
}
process.on("SIGINT", () => shutdown());
process.on("SIGTERM", () => shutdown());
start("bun", ["run", "dev:package"], root);
start("bun", ["run", "dev"], app);
for (let i = 0; i < 60; i++) {
  try {
    const response = await fetch(`http://127.0.0.1:${appPort}/admin`);
    if (response.ok) break;
  } catch {}
  if (i === 59) {
    shutdown(1);
    throw new Error("Payload did not become ready. Review the preceding startup output.");
  }
  await new Promise((r) => setTimeout(r, 1000));
}
console.log(
  `\nPayload Admin: http://127.0.0.1:${appPort}/admin\nTypeID inspection: http://127.0.0.1:${appPort}/\nPostgreSQL: 127.0.0.1:${pgPort} (persistent volume; stop separately with bun run db:down)\nLogin email: admin@example.test`,
);
