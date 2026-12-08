// 普通开发入口的可复现候选来源：先独立出包，再在归档外生成开发可信兼容清单。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { packWorkPlugin } from "./build-work-plugin";
import { sha256 } from "./work-plugin-package";

/** 开发清单与候选归档分离，只供未打包的普通 Desktop 使用，不进入正式 npm 清单。 */
async function prepare(): Promise<void> {
  const candidate = await packWorkPlugin(true);
  const record = JSON.parse(readFileSync(join(candidate, "candidate.json"), "utf8"));
  const desktopVersion = JSON.parse(readFileSync(resolve(__dirname, "../package.json"), "utf8")).version;
  const path = resolve(__dirname, "../.local/work-plugin-development.json");
  const previous = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).releases : [];
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, packageName: record.name, channel: "development", releases: [...previous.filter(function older(r: { version: string }) { return r.version !== record.version; }), { version: record.version, desktopVersions: [desktopVersion], hostApiVersion: 1, integrity: record.integrity, filesSha256: sha256(readFileSync(join(record.unpacked, "files.json"))), archive: pathToFileURL(record.archive).href }] }, null, 2) + "\n");
  console.log(`开发兼容清单已准备：${path}；现在使用普通 npm start，从设置安装。`);
}
void prepare().catch(function failed(error: Error) { console.error(error.message); process.exitCode = 1; });
