// 普通 Forge 开发启动的重启桥：沿 Forge 原 restart handler 保留开发服务器，不重建特制窗口。
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

/** 在 Electron spawn 前登记本轮私有管道；令牌只传给本启动进程，不向 Renderer 开放。 */
export async function prepareDevelopmentRestart(): Promise<void> {
  if (process.env.AUTOPILOT_WORK_SAMPLE === "1") return;
  const path = process.platform === "win32" ? `\\\\.\\pipe\\autopilot-dev-restart-${randomUUID()}` : join(tmpdir(), `ap-dev-restart-${randomUUID()}.sock`);
  const token = randomBytes(32).toString("hex");
  const server = createServer(function connect(socket) {
    let input = ""; socket.setTimeout(3000, function timeout() { socket.destroy(); });
    socket.on("data", function data(chunk) {
      input += chunk.toString("utf8");
      if (input.length > 128) { socket.destroy(); return; }
      if (!input.endsWith("\n")) return;
      if (input !== token + "\n") { socket.destroy(); return; }
      socket.removeAllListeners("data");
      // Forge 用 Jiti 读取 TS 配置；原生 require 复用 Forge 的 ESM 单例，不能取 Jiti 的另一份模块。
      const { requestAppRestart } = createRequire(__filename)("@electron-forge/core-utils/restart") as { requestAppRestart(): boolean };
      socket.end(requestAppRestart() ? "ok\n" : "failed\n");
    });
    socket.on("error", function ignoreDisconnectedPeer() {});
  });
  await new Promise<void>(function listen(resolve, reject) { server.once("error", reject); server.listen(path, function ready() { server.removeListener("error", reject); resolve(); }); });
  server.unref();
  process.env.AUTOPILOT_DESKTOP_DEV_RESTART_PIPE = path;
  process.env.AUTOPILOT_DESKTOP_DEV_RESTART_TOKEN = token;
  process.once("exit", function cleanup() { server.close(); });
}
