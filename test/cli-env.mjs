import fs from "node:fs";

// Real CLIs run in an isolated home. Pass only OS/runtime settings from the
// caller so a manual smoke cannot inherit provider credentials or endpoints.
const RUNTIME_ENV = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "PROGRAMDATA", "PSMODULEPATH",
  "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "LANG", "LC_ALL",
  "LC_CTYPE", "TERM", "COLORTERM", "SHELL", "USER", "USERNAME", "CI",
  "GITHUB_ACTIONS", "TZ",
]);
export const runtimeEnv = (source = process.env) => Object.fromEntries(Object.entries(source)
  .filter(([name]) => RUNTIME_ENV.has(name.toUpperCase())));

// Claude Code looks a folder's trust up by its resolved path: on macOS the
// temporary folder is under /var, a link to /private/var, so trust recorded
// under the path as given is not found and the CLI asks. On Windows both
// separators are recorded.
export function trustedProjects(dir) {
  const real = fs.realpathSync.native(dir);
  return Object.fromEntries([dir, real, ...(process.platform === "win32" ? [real.replaceAll("\\", "/")] : [])]
    .map((key) => [key, { hasTrustDialogAccepted: true }]));
}

// Whether Claude Code's terminal output shows its folder trust dialog: "Quick
// safety check: … one you trust?", reworded "Trust this folder?" by 2.1.353.
// The terminal moves the cursor between words instead of printing spaces.
export function asksFolderTrust(output) {
  const text = output.replace(/\x1b\[[0-9;?<>=]*[A-Za-z]/g, " ").replace(/\s+/g, " ");
  return /Quick safety check|Trust this folder\?/.test(text);
}
