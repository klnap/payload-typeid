import { expect, test } from "bun:test";
import {
  awaitRegistry,
  classifyNpmFailure,
  NotReadyError,
  PermanentRegistryError,
  unwrapNpmValue,
} from "../scripts/await-registry.mjs";

test("unwraps npm 12 single-value arrays and preserves multiple values", () => {
  expect(unwrapNpmValue(["0.3.11"])).toBe("0.3.11");
  expect(unwrapNpmValue(["first", "second"])).toEqual(["first", "second"]);
  expect(unwrapNpmValue("0.3.11")).toBe("0.3.11");
});

test("classifies unavailable versions as transient and missing npm as permanent", () => {
  expect(
    classifyNpmFailure({ stderr: "E404 No match found" }, "version", "pkg@1.0.0"),
  ).toBeInstanceOf(NotReadyError);
  expect(classifyNpmFailure({ code: "ENOENT" }, "version", "pkg@1.0.0")).toBeInstanceOf(
    PermanentRegistryError,
  );
  expect(
    classifyNpmFailure({ stderr: "E401 Unauthorized" }, "version", "pkg@1.0.0"),
  ).toBeInstanceOf(PermanentRegistryError);
});

test("retries transient registry lag and checks the exact version and attestations", async () => {
  let now = 0;
  let versionCalls = 0;
  let attestationCalls = 0;

  await awaitRegistry({
    name: "@example/package",
    version: "1.2.3",
    deadlineMs: 1_000,
    requestTimeoutMs: 300,
    pollMs: 100,
    now: () => now,
    sleep: async (duration) => {
      now += duration;
    },
    log: () => {},
    probeVersionFn: async (spec) => {
      expect(spec).toBe("@example/package@1.2.3");
      versionCalls += 1;
      if (versionCalls === 1) throw new NotReadyError("version is not served yet");
      return "1.2.3";
    },
    probeAttestationsFn: async (spec) => {
      expect(spec).toBe("@example/package@1.2.3");
      attestationCalls += 1;
      return 1;
    },
  });

  expect(versionCalls).toBe(2);
  expect(attestationCalls).toBe(1);
});

test("fails at the deadline without publishing or retrying indefinitely", async () => {
  let now = 0;
  let attempts = 0;

  await expect(
    awaitRegistry({
      name: "@example/package",
      version: "1.2.3",
      deadlineMs: 2_500,
      requestTimeoutMs: 1_000,
      pollMs: 1_000,
      now: () => now,
      sleep: async (duration) => {
        now += duration;
      },
      log: () => {},
      probeVersionFn: async () => {
        attempts += 1;
        throw new NotReadyError("version is not served yet");
      },
      probeAttestationsFn: async () => {
        throw new Error("attestation probe should not run before the version is available");
      },
    }),
  ).rejects.toThrow("within 3s");
  expect(attempts).toBe(3);
});
