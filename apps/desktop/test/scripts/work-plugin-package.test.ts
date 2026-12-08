// 定向检查真实 npm 候选的一致性与损坏拒绝；副本和报告统一保留在本阶段测试目录。
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { packWorkPlugin } from "../../scripts/build-work-plugin";
import { pluginFiles, verifyWorkPlugin } from "../../scripts/work-plugin-package";

/** 两次真实出包后只修改测试副本，不改插件源码、用户目录或正常候选。 */
test("S4 actual archives are reproducible and reject missing, extra, incompatible or changed files", async function packageChecks(t) {
  const first = await packWorkPlugin();
  const second = await packWorkPlugin();
  const left = JSON.parse(readFileSync(join(first, "candidate.json"), "utf8"));
  const right = JSON.parse(readFileSync(join(second, "candidate.json"), "utf8"));
  const evidence = resolve(__dirname, "../../../../.agent-tests/s4-work-plugin-package", `run-${Date.now()}`);
  mkdirSync(evidence, { recursive: true });
  await t.test("same source produces byte-identical tgz and entry/style inventory", function reproducible() {
    assert.equal(left.sha256, right.sha256);
    assert.equal(left.integrity, right.integrity);
    assert.deepEqual(left.files, right.files);
    verifyWorkPlugin(left.unpacked);
    verifyWorkPlugin(right.unpacked);
  });
  const cases = [
    { name: "missing-entry", error: /WORK_PACKAGE_FILES_INVALID/ },
    { name: "extra-user-file", error: /WORK_PACKAGE_FILES_INVALID/ },
    { name: "changed-style", error: /WORK_PACKAGE_INTEGRITY_INVALID/ },
    { name: "incompatible-api", error: /WORK_PACKAGE_MANIFEST_INVALID/ },
  ];
  for (const item of cases) {
    await t.test(item.name, function rejectChangedCopy() {
      const copy = join(evidence, item.name);
      for (const path of pluginFiles) {
        if (item.name === "missing-entry" && path === "dist/plugin.mjs") continue;
        mkdirSync(join(copy, path === "dist/plugin.mjs" || path === "dist/styles.css" ? "dist" : "."), { recursive: true });
        cpSync(join(left.unpacked, path), join(copy, path));
      }
      if (item.name === "extra-user-file") writeFileSync(join(copy, "settings.json"), '{"testOnly":true}\n');
      if (item.name === "changed-style") writeFileSync(join(copy, "dist/styles.css"), "/* changed test copy */");
      if (item.name === "incompatible-api") {
        const manifest = JSON.parse(readFileSync(join(copy, "manifest.json"), "utf8"));
        writeFileSync(join(copy, "manifest.json"), JSON.stringify({ ...manifest, hostApiVersion: 2 }));
      }
      assert.throws(function verify() { verifyWorkPlugin(copy); }, item.error);
    });
  }
  writeFileSync(join(evidence, "result.json"), JSON.stringify({ first: left, second: right, checks: ["reproducible", ...cases.map(function name(item) { return item.name; })] }, null, 2));
  console.log(`S4_PACKAGE_EVIDENCE ${evidence}`);
});
