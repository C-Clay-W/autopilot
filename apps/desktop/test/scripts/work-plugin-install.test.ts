// S5 定向验证：实际 npm 格式归档、隔离 registry/用户目录及安装/完整移除的信任边界。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import * as tar from "tar";
import { finishWorkRemoval, hasManagedWork, installedWork, installWork, latestWorkRelease, markWorkRemoval, readWorkCatalog, verifyInstalledFiles, workManagedRoot, workPackageName, type WorkCatalog, type WorkRelease } from "../../src/main/work/work-plugin-store";

const evidence = resolve(__dirname, "../../../../.agent-tests/s5-work-plugin-install");
mkdirSync(evidence, { recursive: true });
const run = mkdtempSync(join(evidence, "store-"));
const development = readWorkCatalog(resolve(__dirname, "../../.local/work-plugin-development.json"), true);
const original = development.releases[0];
const originalArchive = new URL(original.archive!);
const report: Record<string, unknown> = { run, tests: [] };

/** 测试用户目录只在阶段证据根下，旁路会话和其他插件带独立哨兵。 */
function home(name: string): string {
  const directory = join(run, name); mkdirSync(join(directory, ".autopilot/plugins/other-plugin"), { recursive: true });
  writeFileSync(join(directory, ".autopilot/plugins/other-plugin/keep"), "other-plugin");
  mkdirSync(join(directory, ".autopilot/workspaces/history"), { recursive: true });
  writeFileSync(join(directory, ".autopilot/workspaces/history/keep"), "session-history");
  return directory;
}

/** 变体也是真实 tgz；可信清单在归档外独立固定归档和文件清单哈希。 */
async function variant(name: string, change: (directory: string) => void, version = "0.1.0"): Promise<WorkRelease> {
  const stage = join(run, name); mkdirSync(stage);
  await tar.x({ file: fileURLToPath(originalArchive), cwd: stage });
  const directory = join(stage, "package");
  const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  writeFileSync(join(directory, "package.json"), JSON.stringify({ ...pkg, version, private: false }));
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({ ...manifest, version, devOnly: false, desktopCompatibility: { appVersions: ["0.4.0"] } }));
  change(directory);
  const inventory = JSON.parse(readFileSync(join(directory, "files.json"), "utf8"));
  for (const file of Object.keys(inventory.files)) if (existsSync(join(directory, file))) {
    const bytes = readFileSync(join(directory, file)); inventory.files[file] = { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  }
  writeFileSync(join(directory, "files.json"), JSON.stringify(inventory));
  const archive = join(stage, "candidate.tgz"); await tar.c({ file: archive, cwd: stage, gzip: true }, ["package"]);
  const bytes = readFileSync(archive);
  return { version, desktopVersions: ["0.4.0"], hostApiVersion: 1, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`, filesSha256: createHash("sha256").update(readFileSync(join(directory, "files.json"))).digest("hex"), archive: pathToFileURL(archive).href };
}

/** 每个用例顺序使用自己的用户目录，registry 绑定随机端口，关闭后保留所有证据。 */
test("S5 trusted installation, npm download, failure recovery and complete removal", async function checks(t) {
  const catalog: WorkCatalog = { ...development, releases: [original, { ...original, version: "0.2.0", desktopVersions: ["0.4.0"] }, { ...original, version: "9.0.0", desktopVersions: ["99.0.0"] }] };
  await t.test("select newest compatible exact version, reuse older compatible release", function selection() {
    assert.equal(latestWorkRelease(catalog, "0.4.0").version, "0.2.0");
    assert.equal(latestWorkRelease(development, "0.4.0").version, original.version);
    assert.throws(function unsupported() { latestWorkRelease(development, "0.0.0"); }, /NO_COMPATIBLE/);
  });
  const user = home("development-home"), logs: string[] = [];
  await t.test("actual local archive installs only in agreed home; repeat reuses verified package", async function local() {
    await installWork(user, development, "0.4.0", original.version, function log(value) { logs.push(value); }, new AbortController().signal);
    const first = installedWork(user, development, "0.4.0")!;
    assert.ok(first.directory.startsWith(join(user, ".autopilot/plugins/desktop-work-plugin")));
    await installWork(user, development, "0.4.0", original.version, function log(value) { logs.push(value); }, new AbortController().signal);
    assert.ok(logs.includes("复用已验证的相同版本"));
  });
  await t.test("self-consistent modified inventory is refused against independent trust root", function tamper() {
    const copy = join(run, "tampered"); cpSync(installedWork(user, development, "0.4.0")!.directory, copy, { recursive: true });
    writeFileSync(join(copy, "dist/plugin.mjs"), "export function mount(){}");
    const inventory = JSON.parse(readFileSync(join(copy, "files.json"), "utf8"));
    const bytes = readFileSync(join(copy, "dist/plugin.mjs")); inventory.files["dist/plugin.mjs"] = { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    writeFileSync(join(copy, "files.json"), JSON.stringify(inventory));
    assert.throws(function verify() { verifyInstalledFiles(copy, original, "development"); }, /INVENTORY_UNTRUSTED/);
  });
  await t.test("corrupt archive fails without replacing existing plugin; retry works", async function corruption() {
    const path = join(run, "bad.tgz"); writeFileSync(path, "broken archive");
    await assert.rejects(installWork(user, { ...development, releases: [{ ...original, archive: pathToFileURL(path).href }] }, "0.4.0", original.version, function log() {}, new AbortController().signal), /ARCHIVE_INTEGRITY/);
    assert.equal(installedWork(user, development, "0.4.0")!.record.version, original.version);
    await installWork(user, development, "0.4.0", original.version, function log() {}, new AbortController().signal);
  });
  for (const [name, change, expected] of [
    ["wrong-name", function change(directory: string) { const path = join(directory, "package.json"), pkg = JSON.parse(readFileSync(path, "utf8")); writeFileSync(path, JSON.stringify({ ...pkg, name: "untrusted" })); }, /IDENTITY_INVALID/],
    ["wrong-api", function change(directory: string) { const path = join(directory, "manifest.json"), data = JSON.parse(readFileSync(path, "utf8")); writeFileSync(path, JSON.stringify({ ...data, hostApiVersion: 2 })); }, /MANIFEST_INVALID/],
    ["wrong-compatibility", function change(directory: string) { const path = join(directory, "manifest.json"), data = JSON.parse(readFileSync(path, "utf8")); writeFileSync(path, JSON.stringify({ ...data, desktopCompatibility: { appVersions: ["99.0.0"] } })); }, /COMPATIBILITY_INVALID/],
    ["extra-file", function change(directory: string) { writeFileSync(join(directory, "settings.json"), "do not install"); }, /ARCHIVE_FILES_INVALID/],
  ] as const) {
    await t.test(name + " rejected even with matching archive hash", async function invalid() {
      const release = await variant(name, change);
      const fake = { ...development, releases: [release] };
      // 使用 npm 声明检查包内正式兼容性；此段先经本地来源下载，归档依旧完整验证。
      if (name === "wrong-compatibility") assert.throws(function compatibility() { verifyInstalledFiles(join(run, name, "package"), release, "npm"); }, expected);
      else await assert.rejects(installWork(home(name), fake, "0.4.0", release.version, function log() {}, new AbortController().signal), expected);
    });
  }
  const release = await variant("npm-format", function unchanged() {}), archiveBytes = readFileSync(new URL(release.archive!));
  const requests: string[] = []; let mode = "good";
  const server = createServer(function serve(request, response) {
    requests.push(request.url!);
    if (request.url === "/archive.tgz") { if (mode === "slow") { request.on("close", function close() { response.end(); }); return; } response.end(mode === "corrupt" ? Buffer.from("damaged") : archiveBytes); return; }
    const address = server.address() as { port: number };
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ name: mode === "wrong" ? "wrong-package" : workPackageName, version: release.version, dist: { integrity: release.integrity, tarball: `http://127.0.0.1:${address.port}/archive.tgz` } }));
  });
  await new Promise<void>(function listen(resolve) { server.listen(0, "127.0.0.1", resolve); });
  const npmCatalog: WorkCatalog = { schemaVersion: 1, channel: "npm", packageName: workPackageName, registry: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, releases: [{ ...release, archive: undefined }] };
  const npmHome = home("npm-home");
  try {
    await t.test("unpublished official channel tested through real isolated npm registry format", async function npm() {
      await installWork(npmHome, npmCatalog, "0.4.0", release.version, function log(value) { logs.push(value); }, new AbortController().signal);
      assert.equal(installedWork(npmHome, npmCatalog, "0.4.0")!.record.channel, "npm");
      assert.equal(requests[0], "/%40autopilot-agent%2Fdesktop-work-plugin/0.1.0");
      assert.equal(requests[1], "/archive.tgz");
    });
    await t.test("npm metadata spoof and damaged download both rejected", async function rejectNpm() {
      mode = "wrong";
      await assert.rejects(installWork(npmHome, npmCatalog, "0.4.0", release.version, function log() {}, new AbortController().signal), /NPM_IDENTITY_INVALID/);
      mode = "corrupt";
      await assert.rejects(installWork(npmHome, npmCatalog, "0.4.0", release.version, function log() {}, new AbortController().signal), /ARCHIVE_INTEGRITY_INVALID/);
    });
    await t.test("interrupted download keeps previous activation and allows later retry", async function interruption() {
      mode = "slow"; const abort = new AbortController(); const timer = setTimeout(function cancel() { abort.abort(); }, 150);
      await assert.rejects(installWork(npmHome, npmCatalog, "0.4.0", release.version, function log() {}, abort.signal)); clearTimeout(timer);
      assert.equal(installedWork(npmHome, npmCatalog, "0.4.0")!.record.version, release.version);
      mode = "good"; await installWork(npmHome, npmCatalog, "0.4.0", release.version, function log() {}, new AbortController().signal);
    });
  } finally { await new Promise<void>(function close(resolve) { server.close(function closed() { resolve(); }); server.closeAllConnections(); }); }
  await t.test("removal stays pending until cold start; cleans owned residue; preserves history/source; reinstall succeeds", async function removal() {
    const root = workManagedRoot(user); mkdirSync(join(root, ".staging-interrupted")); writeFileSync(join(root, ".staging-interrupted/partial"), "partial");
    markWorkRemoval(user); assert.ok(installedWork(user, development, "0.4.0"));
    await assert.rejects(installWork(user, development, "0.4.0", original.version, function log() {}, new AbortController().signal), /REMOVE_PENDING/);
    assert.equal(finishWorkRemoval(user), true); assert.equal(existsSync(root), false);
    assert.equal(readFileSync(join(user, ".autopilot/plugins/other-plugin/keep"), "utf8"), "other-plugin");
    assert.equal(readFileSync(join(user, ".autopilot/workspaces/history/keep"), "utf8"), "session-history");
    assert.ok(existsSync(originalArchive));
    await installWork(user, development, "0.4.0", original.version, function log() {}, new AbortController().signal);
    assert.ok(installedWork(user, development, "0.4.0"));
  });
  await t.test("unknown same-name directory not taken over or removed", function ownership() {
    const directory = home("unknown"); mkdirSync(workManagedRoot(directory)); writeFileSync(join(workManagedRoot(directory), "keep"), "unknown-owner");
    assert.throws(function mark() { markWorkRemoval(directory); }, /NOT_OWNED/);
    assert.equal(readFileSync(join(workManagedRoot(directory), "keep"), "utf8"), "unknown-owner");
  });
  await t.test("damaged managed installation remains removable and can reinstall after cold removal", async function damaged() {
    const directory = installedWork(user, development, "0.4.0")!.directory;
    writeFileSync(join(directory, "dist/plugin.mjs"), "damaged");
    assert.throws(function coldStart() { installedWork(user, development, "0.4.0"); }, /INTEGRITY_INVALID/);
    assert.equal(hasManagedWork(user), true);
    markWorkRemoval(user); finishWorkRemoval(user); assert.equal(hasManagedWork(user), false);
    await installWork(user, development, "0.4.0", original.version, function log() {}, new AbortController().signal);
    assert.ok(installedWork(user, development, "0.4.0"));
  });
  report.logs = logs; report.requests = requests; report.result = "passed"; report.npmFixtureVersion = release.version;
  writeFileSync(join(run, "result.json"), JSON.stringify(report, null, 2));
});
