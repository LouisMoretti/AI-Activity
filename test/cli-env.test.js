// The environment real CLIs get in the smoke tests (test/real-cli-smoke.mjs).
// Run by npm test, so it holds on every platform without the CLIs installed.
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempHome } from "./helpers.js";
import { asksFolderTrust, runtimeEnv, trustedProjects } from "./cli-env.mjs";

test("real CLI child environment excludes inherited provider settings", () => {
  assert.deepEqual(runtimeEnv({
    PATH: "/test/bin", ANTHROPIC_AUTH_TOKEN: "private", GOOGLE_API_KEY: "private",
    AWS_ACCESS_KEY_ID: "private", OPENAI_BASE_URL: "https://example.invalid",
  }), { PATH: "/test/bin" });
});

test("Claude Code's folder trust is recorded under the resolved path", (t) => {
  const home = tempHome("ai-activity-trust-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const real = path.join(home, "real");
  const link = path.join(home, "link");
  fs.mkdirSync(path.join(real, "work"), { recursive: true });
  fs.symlinkSync(real, link, "junction"); // a plain directory link outside Windows
  const projects = trustedProjects(path.join(link, "work"));
  assert.deepEqual(projects[fs.realpathSync.native(path.join(real, "work"))], { hasTrustDialogAccepted: true });
});

test("Claude Code's folder trust dialog is recognized in both wordings", () => {
  // As 2.1.353 printed it on macOS and Windows (issue #356).
  assert.ok(asksFolderTrust("\x1b[2G\x1b[38;2;255;193;7m\x1b[1mTrust\x1b[8Gthis\x1b[13Gfolder?\x1b[22m\x1b[39m\r\n"));
  assert.ok(asksFolderTrust("\x1b[2GQuick\x1b[8Gsafety\x1b[15Gcheck:\x1b[22Gis this a project you created or one you trust?"));
  assert.ok(!asksFolderTrust("\x1b[2GDo you want to use this API key?\x1b[4GNo (recommended)"));
});
