#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = join(root, "tests", "fixtures", "native-migrations");
const args = process.argv.slice(2);
const valueFor = (name) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const archiveArg = valueFor("--archive");
const expectedSHA512 = valueFor("--sha512");
const outputArg = valueFor("--output");
const payloadVersion = valueFor("--payload-version");
if (args.includes("--help") || !archiveArg || !expectedSHA512 || !outputArg || !payloadVersion) {
  console.log(
    "Usage: node scripts/prepare-native-migration-consumer.mjs --archive <package.tgz> --sha512 <128-hex-digits> --output <new-directory> --payload-version 3.1.1|3.94.2",
  );
  process.exit(args.includes("--help") ? 0 : 2);
}
if (!/^[a-f\d]{128}$/i.test(expectedSHA512)) {
  throw new TypeError("--sha512 must be the archive's 128-character SHA-512 hex digest");
}
if (payloadVersion !== "3.1.1" && payloadVersion !== "3.94.2") {
  throw new TypeError("--payload-version must be 3.1.1 or 3.94.2");
}

const archive = resolve(archiveArg);
const output = resolve(outputArg);
if (!(await stat(archive)).isFile()) throw new TypeError(`Archive is not a file: ${archive}`);
const archiveSHA512 = createHash("sha512")
  .update(await readFile(archive))
  .digest("hex");
if (archiveSHA512.toLowerCase() !== expectedSHA512.toLowerCase()) {
  throw new TypeError(
    `Archive SHA-512 mismatch: expected ${expectedSHA512.toLowerCase()}, found ${archiveSHA512}`,
  );
}
const outputExists = await stat(output).then(
  () => true,
  () => false,
);
if (outputExists) throw new TypeError(`Refusing to overwrite existing fixture: ${output}`);
const packageMetadata = JSON.parse(
  execFileSync("tar", ["-xOzf", archive, "package/package.json"], { encoding: "utf8" }),
);
if (packageMetadata.name !== "@klnap/payload-typeid" || packageMetadata.version !== "0.3.11") {
  throw new TypeError(
    `Expected @klnap/payload-typeid@0.3.11; found ${packageMetadata.name}@${packageMetadata.version}`,
  );
}

await mkdir(dirname(output), { recursive: true });
await mkdir(output, { recursive: false });
try {
  await copyFile(join(fixture, "payload.config.ts"), join(output, "payload.config.ts"));
  await copyFile(join(fixture, "verify.mjs"), join(output, "verify.mjs"));
  await copyFile(
    join(fixture, "run-native-migrations.sh"),
    join(output, "run-native-migrations.sh"),
  );
  await mkdir(join(output, "migrations"), { recursive: true });
  const manifest = {
    name: "payload-typeid-native-migration-acceptance",
    private: true,
    type: "module",
    engines: { node: ">=22.14.0" },
    scripts: {
      "migration:create": "payload migrate:create",
      migrate: "payload migrate",
      verify: "bun verify.mjs",
    },
    dependencies: {
      "@klnap/payload-typeid": `file:${archive}`,
      "@payloadcms/db-postgres": payloadVersion,
      payload: payloadVersion,
    },
    devDependencies: {
      tsx: "4.19.2",
      typescript: "5.8.3",
    },
  };
  await writeFile(join(output, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
} catch (error) {
  await rm(output, { recursive: true, force: true });
  throw error;
}

console.log(`Prepared isolated native-migration consumer at ${output}`);
console.log(`Verified archive SHA-512: ${archiveSHA512}`);
console.log(`Matched Payload and PostgreSQL adapter versions: ${payloadVersion}`);
console.log(
  "The fixture contains only its config, catalog/runtime verifier, and an empty migrations directory.",
);
console.log(
  "No database, credentials, local environment file, node_modules, or generated migration was copied.",
);
