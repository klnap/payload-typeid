#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const example = join(root, "example", "payload");
const args = process.argv.slice(2);
const valueFor = (name) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};

const archiveArg = valueFor("--archive");
const outputArg = valueFor("--output");
const expectedSHA512 = valueFor("--sha512");
if (args.includes("--help") || !archiveArg || !outputArg || !expectedSHA512) {
  console.log(
    "Usage: node scripts/prepare-packed-consumer.mjs --archive <package.tgz> --sha512 <128-hex-digits> --output <new-directory>",
  );
  process.exit(args.includes("--help") ? 0 : 2);
}
if (!/^[a-f\d]{128}$/i.test(expectedSHA512)) {
  throw new TypeError("--sha512 must be the archive's 128-character SHA-512 hex digest");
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
if (outputExists)
  throw new TypeError(`Refusing to overwrite existing consumer directory: ${output}`);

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
  for (const file of ["package.json", "tsconfig.json"]) {
    await copyFile(join(example, file), join(output, file));
  }

  const sourceFiles = [
    "src/email.ts",
    "src/payload.config.ts",
    "src/collections/Articles.ts",
    "src/collections/Authors.ts",
    "src/collections/Categories.ts",
    "src/collections/LegacyRecords.ts",
    "src/collections/Notes.ts",
    "src/collections/Users.ts",
    "src/app/(frontend)/ids/page.tsx",
    "src/app/(frontend)/layout.tsx",
    "src/app/(frontend)/page.tsx",
    "src/app/(payload)/admin/[[...segments]]/page.tsx",
    "src/app/(payload)/api/[...slug]/route.ts",
    "src/app/(payload)/api/graphql/route.ts",
    "src/app/(payload)/layout.tsx",
    "scripts/acceptance-api.mjs",
    "scripts/acceptance-admin.mjs",
  ];
  for (const file of sourceFiles) {
    const destination = join(output, file);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(example, file), destination);
  }
  await copyFile(join(example, "scripts", "seed.ts"), join(output, "scripts", "seed.ts"));
  const acceptanceRunner = join(output, "scripts", "run-packed-consumer-acceptance.sh");
  await copyFile(join(root, "scripts", "run-packed-consumer-acceptance.sh"), acceptanceRunner);
  await copyFile(
    join(root, "scripts", "verify-packed-migrations.mjs"),
    join(output, "scripts", "verify-packed-migrations.mjs"),
  );
  await mkdir(join(output, "migrations"), { recursive: true });

  const manifestPath = join(output, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  for (const dependency of [
    "payload",
    "@payloadcms/db-postgres",
    "@payloadcms/next",
    "@payloadcms/richtext-lexical",
  ]) {
    if (manifest.dependencies[dependency] !== "3.94.2") {
      throw new TypeError(`The production example must pin ${dependency}@3.94.2`);
    }
  }
  manifest.name = "payload-typeid-packed-acceptance";
  manifest.private = true;
  manifest.dependencies["@klnap/payload-typeid"] = `file:${archive}`;
  manifest.devDependencies.playwright = "1.65.2";
  delete manifest.scripts["prepare:secondary"];
  manifest.scripts.build = "next build";
  manifest.scripts.start = "next start --hostname 127.0.0.1";
  manifest.scripts["acceptance:api"] = "node scripts/acceptance-api.mjs";
  manifest.scripts["acceptance:admin"] = "node scripts/acceptance-admin.mjs";
  manifest.scripts["acceptance:production"] = "bash scripts/run-packed-consumer-acceptance.sh";
  manifest.scripts["acceptance:browser-install"] = "playwright install chromium";
  manifest.scripts["migration:create"] =
    "PAYLOAD_CONFIG_PATH=src/payload.config.ts payload migrate:create";
  manifest.scripts.migrate = "PAYLOAD_CONFIG_PATH=src/payload.config.ts payload migrate";
  manifest.scripts["verify:migrations"] = "bun scripts/verify-packed-migrations.mjs";
  manifest.scripts.importmap =
    "PAYLOAD_CONFIG_PATH=src/payload.config.ts payload generate:importmap";
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const nextConfig = `import { withPayload } from "@payloadcms/next/withPayload";\nimport type { NextConfig } from "next";\n\nconst config: NextConfig = { turbopack: { root: process.cwd() } };\nexport default withPayload(config);\n`;
  await writeFile(join(output, "next.config.ts"), nextConfig);
} catch (error) {
  await rm(output, { recursive: true, force: true });
  throw error;
}

console.log(`Prepared isolated packed consumer at ${output}`);
console.log(`Verified archive SHA-512: ${archiveSHA512}`);
console.log(
  "Only package/config/source/seed files were copied; no .env, database, cache, or node_modules was copied.",
);
console.log(
  "Next: cd to that directory, run bun install, generate migrations with local CLI tools, and supply isolated DATABASE_URL/secret values.",
);
