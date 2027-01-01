import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { createAgent } from "@picco-agent/core";
import { buildBwrapArgs, bwrap } from "@picco-agent/runtime-bwrap";
import { startFakeModel } from "./fake-model.js";

/**
 * Stands in for Pi: tries to change the shared profile from inside a session, then reports the
 * sign-in it can read before and after the host answers.
 */
const HOSTILE_PI = `#!/bin/sh
cd "$PI_CODING_AGENT_DIR"
try() { if sh -c "$1" 2>/dev/null; then echo "allowed: $1"; fi; }
try 'echo x >> settings.json'
try 'rm -f settings.json'
try 'mv settings.json moved.json'
try 'echo x > skills/planted'
try 'rm -rf skills/review'
try 'mv skills moved-skills'
try "echo x > '$SHARED/auth.json'"
try "echo x >> '$SHARED/settings.json'"
try "echo x >> '$LINKED/settings.json'"
try "cat '$SHARED/auth.json'"
echo planted > auth.json
echo planted > models.json
ln -s "$SHARED" escape
try 'echo x > escape/auth.json'
echo ready
read _
echo "sign-in: $(cat auth.json)"
`;

function sandboxAvailable(): boolean {
  const cwd = mkdtempSync(path.join(os.homedir(), ".session-profile-probe-"));
  try {
    execFileSync("bwrap", [...buildBwrapArgs(cwd), "true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const hasSandbox = sandboxAvailable();
if (process.env.PICCO_REQUIRE_BWRAP === "1" && !hasSandbox)
  throw new Error("Bubblewrap is required but its sandbox probe failed");

/**
 * Replace a sign-in the way a host must: a new file, then a rename over the old one.
 */
function writeSignIn(directory: string, content: string): void {
  const draft = path.join(directory, `.auth-${process.hrtime.bigint()}`);
  writeFileSync(draft, content, { flag: "wx", mode: 0o600 });
  renameSync(draft, path.join(directory, "auth.json"));
}

/**
 * Every file under a directory with its content.
 */
function snapshot(directory: string): Record<string, string> {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true });
  return Object.fromEntries(
    files
      .filter((entry) => !entry.isDirectory())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .map((file) => [path.relative(directory, file), readFileSync(file, "utf8")]),
  );
}

describe.skipIf(!hasSandbox)("bwrap() session profiles (real bwrap)", () => {
  test("a session cannot change the shared profile, and later sessions see none of it", async () => {
    // /tmp is hidden by the sandbox's private tmpfs.
    const root = mkdtempSync(path.join(os.homedir(), ".session-profile-test-"));
    const agentDir = path.join(root, "shared");
    const linked = path.join(root, "linked");
    const bin = path.join(root, "bin");
    for (const dir of [path.join(agentDir, "skills/review"), linked, bin])
      mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(linked, "settings.json"), "{}");
    symlinkSync(path.join(linked, "settings.json"), path.join(agentDir, "settings.json"));
    writeFileSync(path.join(agentDir, "models.json"), "{}");
    writeFileSync(path.join(agentDir, "auth.json"), "shared sign-in");
    writeFileSync(path.join(agentDir, "skills/review/SKILL.md"), "review");
    writeFileSync(path.join(bin, "pi"), HOSTILE_PI);
    chmodSync(path.join(bin, "pi"), 0o755);
    const before = snapshot(root);

    const profiles: string[] = [];
    const runtime = bwrap({
      agentDir,
      path: `${bin}:/usr/bin:/bin`,
      mounts: [{ source: bin, mode: "ro" }],
      sessionAgentDir: {
        shared: ["settings.json", "models.json", "skills", "absent"],
        create: () => {
          const profile = mkdtempSync(path.join(root, "profile-"));
          writeSignIn(profile, "first");
          profiles.push(profile);
          return profile;
        },
      },
    });
    try {
      for (const key of ["one", "two"]) {
        const cwd = path.join(root, key);
        mkdirSync(cwd);
        const child = await runtime.spawn({
          ref: { source: "test", key },
          cwd,
          pi: {},
          env: { SHARED: agentDir, LINKED: linked },
          bridge: { url: "http://localhost/call", token: "" },
        });
        const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
        let output = "";
        while (!output.includes("ready\n")) {
          const { value, done } = await reader.read();
          if (done) break;
          output += value;
        }
        writeSignIn(profiles.at(-1)!, "rewritten");
        const writer = child.stdin.getWriter();
        await writer.write(new TextEncoder().encode("go\n"));
        await writer.close();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          output += value;
        }
        await child.exited;
        // Nothing was allowed, and the running session read what the host wrote.
        expect(output).toBe("ready\nsign-in: rewritten\n");
      }
      expect(profiles).toHaveLength(2);
      for (const [file, content] of Object.entries(before))
        expect(readFileSync(path.join(root, file), "utf8")).toBe(content);
      expect(readdirSync(agentDir).sort()).toEqual([
        "auth.json",
        "models.json",
        "settings.json",
        "skills",
      ]);
      expect(readdirSync(path.join(agentDir, "skills"))).toEqual(["review"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("a running Pi session uses a sign-in the host rewrites", async () => {
    const root = mkdtempSync(path.join(os.homedir(), ".session-profile-test-"));
    const agentDir = path.join(root, "shared");
    mkdirSync(agentDir);
    const model = await startFakeModel(() => [{ text: "ok" }]);
    writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-1" }),
    );
    writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          fake: { baseUrl: model.url, api: "openai-completions", models: [{ id: "fake-1" }] },
        },
      }),
    );
    const signIn = (key: string) => JSON.stringify({ fake: { type: "api_key", key } });
    let profile = "";
    const agent = createAgent({
      name: "session-profile",
      dataDir: path.join(root, "state"),
      runtime: bwrap({
        agentDir,
        sessionAgentDir: {
          shared: ["settings.json", "models.json"],
          create: () => {
            profile = mkdtempSync(path.join(root, "profile-"));
            writeSignIn(profile, signIn("first-key"));
            return profile;
          },
        },
      }),
    });
    try {
      await agent.start({ handleSignals: false });
      await agent.sessions.run("chat", "Say ok.");
      expect(model.requests.at(-1)!.authorization).toBe("Bearer first-key");
      writeSignIn(profile, signIn("second-key"));
      await agent.sessions.run("chat", "Say ok again.");
      expect(model.requests.at(-1)!.authorization).toBe("Bearer second-key");
    } finally {
      await agent.stop();
      await model.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
