// 应用完成原统一退出收尾后才调用平台重启；开发版由 Forge 保持原服务器并重开应用。
import { app } from "electron";
import { createConnection } from "node:net";

/** 发行版用 Electron relaunch；普通 Forge 开发版请求其现有 restart handler。 */
export async function relaunchDesktop(): Promise<void> {
  const pipe = process.env.AUTOPILOT_DESKTOP_DEV_RESTART_PIPE, token = process.env.AUTOPILOT_DESKTOP_DEV_RESTART_TOKEN;
  if (app.isPackaged || !pipe || !token) { app.relaunch(); app.quit(); return; }
  await new Promise<void>(function request(resolve, reject) {
    const socket = createConnection(pipe); let input = "";
    socket.setTimeout(5000, function timeout() { socket.destroy(new Error("DESKTOP_RESTART_FAILED")); });
    socket.on("connect", function connected() { socket.write(token + "\n"); });
    socket.on("data", function data(chunk) { input += chunk.toString("utf8"); if (input === "ok\n") { socket.end(); resolve(); } });
    socket.on("error", reject);
    socket.on("end", function ended() { if (input !== "ok\n") reject(new Error("DESKTOP_RESTART_FAILED")); });
  });
}
