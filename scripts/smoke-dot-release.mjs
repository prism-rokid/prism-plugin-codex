// Offline startup check: no desktop lease, native window, credentials or Hub
// state is consulted. Run on Windows CI for actual Windows runtime coverage.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (!process.argv[2]) throw new Error("usage: node scripts/smoke-dot-release.mjs <staged-dot-directory>");
const staged = resolve(process.argv[2]);
const manifest = await readFile(join(staged, "pluginbridge-plugin.yaml"), "utf8");
if (!/^id:\s*dot\s*$/m.test(manifest)) throw new Error("expected staged Dot package");
await readFile(join(staged, "shared/desktop-host.cjs"));
const home = await mkdtemp(join(tmpdir(), "prism-dot-release-smoke-"));
try {
  const probe = spawnSync(process.execPath, [fileURLToPath(new URL("probe.mjs", import.meta.url)), staged], {
    cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData/Roaming"), LOCALAPPDATA: join(home, "AppData/Local") },
    encoding: "utf8",
    timeout: 20000,
  });
  if (probe.error || probe.status !== 0 || !probe.stdout.includes("protocol probe passed for dot; available=false")) {
    throw new Error(`offline Dot smoke failed: ${probe.error?.message || ""}\n${probe.stdout}\n${probe.stderr}`);
  }
  console.log(`offline Dot smoke passed on ${process.platform}-${process.arch}: ${staged}`);
} finally {
  await rm(home, { recursive: true, force: true });
}
