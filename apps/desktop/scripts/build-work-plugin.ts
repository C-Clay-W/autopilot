// 独立编译固定浏览器依赖、收窄 Tailwind 输入，并从干净暂存目录生成本地 npm 候选。
import { sessionPluginVersion, sessionPermissions } from "../src/shared/work/work-session-contract";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { build } from "esbuild";
import postcss from "postcss";
import * as tar from "tar";
import { pluginFiles, pluginName, pluginVersion, sha256, verifyWorkPlugin } from "./work-plugin-package";

const desktop = resolve(__dirname, "..");
const source = join(desktop, "plugins/work-sample");
const localRequire = createRequire(__filename);
const tailwind = localRequire("@tailwindcss/postcss") as (options: { base: string; optimize: { minify: boolean } }) => import("postcss").Plugin;
const sampleFiles = ["plugins/work-sample/standalone.tsx", "plugins/work-sample/entry.tsx", "plugins/work-sample/replay-fixture.ts", "src/renderer/components/ui/button.tsx", "src/renderer/components/ui/card.tsx", "src/renderer/components/ui/utils.ts"];
const browserPackages = ["react", "react-dom", "scheduler", "class-variance-authority", "clsx", "tailwind-merge", "@autopilot-agent/presentation", "@autopilot-agent/core/ui", "zod"];

/** 从公开包入口向上找到包身份，构建仅允许指定浏览器依赖及其许可证。 */
function packageRoot(name: string): string {
  const identity = name === "@autopilot-agent/core/ui" ? "@autopilot-agent/core" : name;
  let directory = dirname(localRequire.resolve(name));
  while (dirname(directory) !== directory) {
    try { if (JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).name === identity) return directory; } catch { /* 入口目录不一定含 package.json。 */ }
    directory = dirname(directory);
  }
  throw new Error(`WORK_BUILD_PACKAGE_MISSING: ${name}`);
}

/** 运行时输入严格限制为样例源码、本地必要控件及公开浏览器包，拒绝 Next/Node/宿主依赖。 */
export async function compileWorkPlugin(output: string, sessions = false): Promise<string[]> {
  const entry = sessions ? "plugins/work-session/standalone.tsx" : "plugins/work-sample/standalone.tsx";
  const sourceFiles = sessions ? [entry, "src/assets/agent-light.svg", "src/assets/agent-dark.svg", "../cli/src/slash.ts", "plugins/work-session/WorkNavigation.tsx", "plugins/work-session/TurnEditCard.tsx", "src/shared/work/work-session-contract.ts", "../web/app/chat/components/RunningRing.tsx", "src/renderer/components/ui/WorkDiffText.tsx", "../web/app/chat/components/ContextUsageDetails.tsx", "../web/app/chat/components/ToolCard.tsx", "../web/app/chat/components/AskUserQuestionCard.tsx", "../web/app/chat/components/TodoListCard.tsx", "plugins/work-session/SkillText.tsx", "plugins/work-session/work-file-links.ts", "src/shared/work/work-file-path.ts", "../web/app/chat/components/ChainOfThought.tsx", "../web/app/chat/components/ToolDetail.tsx", "../web/app/chat/components/ProcessIcons.tsx", "src/renderer/components/ui/select.tsx", "src/renderer/components/ui/dropdown-menu.tsx", ...sampleFiles.filter(function shared(path) { return path.startsWith("src/"); })] : sampleFiles;
  if(sessions)sourceFiles.push(
    "src/renderer/components/ui/tooltip.tsx", "../web/app/chat/web-observation-groups.ts",
    "plugins/work-session/WorkJobsDialog.tsx", "src/renderer/browser/work-file-highlight.ts", "plugins/work-session/work-process-transition.ts", "plugins/work-session/work-markdown-fade.tsx", "src/shared/work/work-file-types.ts",
  );
  const allowedPackages=[...browserPackages];
  const roots = browserPackages.map(function locate(name) { return { name, directory: packageRoot(name) }; });
  // Markdown/GFM 仅放行 npm 锁定安装的运行依赖，许可证按最终打入的模块收集。
  if(sessions){
    const seen=new Set<string>();
    function include(name:string,from:string){const req=createRequire(join(from,"package.json"));const directory=req.resolve.paths(name)?.map(function candidate(base){return join(base,name);}).find(function installed(path){return existsSync(join(path,"package.json"));});
      if(!directory||seen.has(directory))return;seen.add(directory);allowedPackages.push(name);
      if(!roots.some(function same(p){return p.directory===directory;}))roots.push({name,directory});
      const pkg=JSON.parse(readFileSync(join(directory,"package.json"),"utf8"));
      for(const dep of Object.keys(pkg.dependencies??{}))include(dep,directory);
    }
    include("@radix-ui/react-select",desktop);include("@radix-ui/react-dropdown-menu",desktop);include("@radix-ui/react-tooltip",desktop);include("lucide-react",desktop);include("highlight.js",desktop);include("react-markdown",desktop);include("remark-gfm",desktop);
  }
  const approved = sourceFiles.map(function absolute(path) { return resolve(desktop, path); });
  const result = await build({
    absWorkingDir: desktop, entryPoints: [join(desktop, entry)], outfile: join(output, "plugin.mjs"),
    loader:{".svg":"dataurl"}, bundle: true, platform: "browser", format: "esm", target: "chrome134", jsx: "automatic", minify: true,
    define: { "process.env.NODE_ENV": '"production"' }, metafile: true, write: false, logLevel: "silent", legalComments: "none",
    plugins: [{ name: "work-browser-boundary", setup: function setup(api) {
      api.onLoad({ filter: /./ }, function checkInput(args) {
        const allowedSource = approved.includes(args.path);
        const allowedPackage = roots.some(function contains(pkg) {
          const entryRoot = pkg.name === "@autopilot-agent/core/ui" ? join(pkg.directory, "dist/ui") : pkg.name === "@autopilot-agent/presentation" ? join(pkg.directory, "dist") : pkg.directory;
          return args.path.startsWith(`${entryRoot}${sep}`);
        });
        if (!allowedSource && !allowedPackage) return { errors: [{ text: `WORK_BUILD_INPUT_DENIED: ${relative(desktop, args.path)}` }] };
        return undefined;
      });
      api.onResolve({ filter: /./ }, function checkImport(args) {
        if (args.kind === "entry-point" || args.path.startsWith(".") || args.path.startsWith("/")) return undefined;
        const name = args.path.startsWith("@") ? args.path.split("/").slice(0, 2).join("/") : args.path.split("/")[0];
        if (!args.path.startsWith("#") && !allowedPackages.includes(name) && args.path !== "@autopilot-agent/core/ui") return { errors: [{ text: `WORK_BUILD_IMPORT_DENIED: ${args.path}` }] };
        return undefined;
      });
    } }],
  });
  if (Object.values(result.metafile!.outputs).some(function unresolved(item) { return item.imports.length > 0; })) throw new Error("WORK_BUILD_UNRESOLVED_IMPORT");
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "plugin.mjs"), result.outputFiles![0].contents);
  const used = roots.filter(function bundled(pkg) {
    return Object.keys(result.metafile!.inputs).some(function contains(path) { return resolve(desktop, path).startsWith(`${pkg.directory}${sep}`); });
  });
  const notices = used.map(function notice(pkg) {
    const metadata = JSON.parse(readFileSync(join(pkg.directory, "package.json"), "utf8"));
    // 仓库自有 Presentation 按候选 UNLICENSED 交付，第三方包保留完整许可证。
    if (pkg.name.startsWith("@autopilot-agent/")) return `${pkg.name}@${metadata.version} (Autopilot Agent, UNLICENSED)`;
    for (const file of ["LICENSE", "LICENSE.md", "license", "license.md","LICENSE.txt","license.txt","LICENSE-MIT"]) {
      try { return `${pkg.name}@${metadata.version}\n${readFileSync(join(pkg.directory, file), "utf8")}`; } catch { /* 沿用各依赖原许可证文件名。 */ }
    }
    // 该锁定包仅在 README 和元数据声明 MIT；补齐标准许可正文，署名取自该包。
    if(pkg.name==="react-remove-scroll-bar" && metadata.version==="2.3.8" && metadata.license==="MIT"){
      const mit=readFileSync(join(packageRoot("react-remove-scroll"),"LICENSE"),"utf8");
      const terms=mit.indexOf("Permission is hereby granted");
      if(terms>=0)return `${pkg.name}@${metadata.version}\nMIT License\n\nCopyright (c) ${metadata.author}\n\n${mit.slice(terms)}`;
    }
    throw new Error(`WORK_BUILD_LICENSE_MISSING: ${pkg.name}`);
  });
  writeFileSync(join(dirname(output), "THIRD_PARTY_NOTICES.txt"), notices.join("\n\n---\n\n") + "\n");

  const sheet = postcss.parse(readFileSync(join(desktop, "src/renderer/styles.css"), "utf8"));
  sheet.walkAtRules("source", function removeScan(rule) { rule.remove(); });
  // 样例只使用系统无衬线字体；不把 Web 的终端字体或任意资源带入候选。
  sheet.walkAtRules("font-face", function omitUnusedFont(rule) { rule.remove(); });
  sheet.walkAtRules("import", function restrictTailwind(rule) { rule.params = '"tailwindcss" source(none)'; });
  for (const path of sourceFiles.filter(function view(path) { return path.endsWith(".tsx"); })) sheet.append(postcss.atRule({ name: "source", params: JSON.stringify(resolve(desktop, path).replaceAll("\\", "/")) }));
  if(sessions)sheet.append(postcss.parse(readFileSync(join(desktop,"../web/app/chat/components/session-status-ring.css"),"utf8")));
  if(sessions)sheet.append(postcss.parse(readFileSync(join(desktop,"plugins/work-session/web-cards.css"),"utf8")));
  const css = await postcss([tailwind({ base: desktop, optimize: { minify: true } })]).process(sheet, { from: join(desktop, "src/renderer/styles.css"), map: false });
  if (/@import|url\s*\(/i.test(css.css)) throw new Error("WORK_BUILD_STYLE_RESOURCE_DENIED");
  writeFileSync(join(output, "styles.css"), css.css);
  return Object.keys(result.metafile!.inputs).sort();
}

/** 从同一份插件源码生成开发或随包交付的固定文件。 */
async function stageWorkPlugin(stage: string, sessions: boolean, desktopVersion?: string) {
  const inputs = await compileWorkPlugin(join(stage, "dist"), sessions);
  const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  if (pkg.name !== pluginName || pkg.version !== pluginVersion) throw new Error("WORK_BUILD_IDENTITY_INVALID");
  const manifest = { ...JSON.parse(readFileSync(join(source, "manifest.json"), "utf8")), packageName: pkg.name, version: pkg.version, rendererEntry: "./dist/plugin.mjs", styleEntry: "./dist/styles.css", desktopCompatibility: { channel: "development-sample-only", appVersions: [] } };
  if (sessions) {
    pkg.version = manifest.version = sessionPluginVersion; pkg.description = "Desktop 普通 Work 会话";
    manifest.id = "autopilot.work"; manifest.permissions = sessionPermissions;
    manifest.desktopCompatibility.channel = "development-work";
  }
  if (desktopVersion) Object.assign(manifest, { devOnly: false, desktopCompatibility: { channel: "npm", appVersions: [desktopVersion] } });
  writeFileSync(join(stage, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(join(stage, "README.md"), readFileSync(sessions ? join(desktop, "plugins/work-session/README.md") : join(source, "PACKAGE-README.md")));
  const files: Record<string, { bytes: number; sha256: string }> = {};
  for (const path of pluginFiles.filter(function excludeInventory(path) { return path !== "files.json"; })) {
    const bytes = readFileSync(join(stage, path));
    files[path] = { bytes: bytes.length, sha256: sha256(bytes) };
  }
  writeFileSync(join(stage, "files.json"), JSON.stringify({ algorithm: "sha256", files }, null, 2) + "\n");
  return { inputs, pkg };
}

/** 开发候选使用独立暂存目录，并复核 npm 打包清单。 */
export async function packWorkPlugin(sessions = false): Promise<string> {
  const parent = join(desktop, ".local/work-plugin-candidates");
  mkdirSync(parent, { recursive: true });
  const candidate = mkdtempSync(join(parent, sessions ? "session-" : "s4-"));
  const stage = join(candidate, "stage");
  const { inputs, pkg } = await stageWorkPlugin(stage, sessions);
  verifyWorkPlugin(stage);
  if (!process.env.npm_execpath) throw new Error("WORK_BUILD_USE_NPM_SCRIPT");
  const packed = JSON.parse(execFileSync(process.execPath, [process.env.npm_execpath, "pack", stage, "--json", "--ignore-scripts", "--workspaces=false", "--pack-destination", candidate], { cwd: candidate, encoding: "utf8" }))[0];
  if (JSON.stringify(packed.files.map(function name(file: { path: string }) { return file.path; }).sort()) !== JSON.stringify(pluginFiles)) throw new Error("WORK_PACKAGE_ARCHIVE_INVALID");
  const archive = join(candidate, packed.filename);
  const archiveBytes = readFileSync(archive);
  const integrity = `sha512-${createHash("sha512").update(archiveBytes).digest("base64")}`;
  if (integrity !== packed.integrity) throw new Error("WORK_PACKAGE_ARCHIVE_INTEGRITY_INVALID");
  const unpacked = join(candidate, "unpacked");
  mkdirSync(unpacked);
  await tar.x({ file: archive, cwd: unpacked, strict: true });
  verifyWorkPlugin(join(unpacked, "package"));
  writeFileSync(join(candidate, "candidate.json"), JSON.stringify({ archive, unpacked: join(unpacked, "package"), name: pkg.name, version: pkg.version, sha256: sha256(archiveBytes), integrity, files: packed.files, inputs }, null, 2) + "\n");
  console.log(JSON.stringify({ candidate, archive, unpacked: join(unpacked, "package"), sha256: sha256(archiveBytes), integrity }, null, 2));
  return candidate;
}

/** 发布时写入唯一归档，并保留历次升级识别所需的可信摘要。 */
async function prepareBundledWork(): Promise<void> {
  const resources = join(desktop, "resources");
  const file = join(resources, "work-compatibility.json");
  const catalog = JSON.parse(readFileSync(file, "utf8"));
  const version = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).version;
  const stage = mkdtempSync(join(resources, ".work-"));
  try {
    const directory = join(stage, "package");
    await stageWorkPlugin(directory, true, version);
    const archive = join(stage, "bundled-work.tgz");
    await tar.c({ cwd: stage, file: archive, gzip: true, portable: true, noMtime: true }, pluginFiles.map(function entry(name) { return "package/" + name; }));
    const release = { version: sessionPluginVersion, desktopVersions: [version], hostApiVersion: 1, integrity: "sha512-" + createHash("sha512").update(readFileSync(archive)).digest("base64"), filesSha256: sha256(readFileSync(join(directory, "files.json"))) };
    const previous = catalog.releases.find(function same(item: {version: string}) { return item.version === release.version; });
    if (previous && previous.integrity !== release.integrity) throw new Error("Work 内容或兼容范围已变化，请更新插件版本");
    catalog.releases = [release, ...catalog.releases.filter(function historical(item: {version: string}) { return item.version !== release.version; })];
    copyFileSync(archive, join(resources, "bundled-work.tgz"));
    writeFileSync(file, JSON.stringify(catalog, null, 2) + "\n");
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

if (require.main === module) void (process.argv.includes("--bundled") ? prepareBundledWork() : packWorkPlugin()).catch(function failed(error: Error) { console.error(error.message); process.exitCode = 1; });
