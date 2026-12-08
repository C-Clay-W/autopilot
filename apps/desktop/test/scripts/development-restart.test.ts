// Forge/Jiti 重启回归：配置内加载必须命中 Forge 原生 ESM 的同一处理器。
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

/** 以 Forge 实际使用的 Jiti 入口加载配置辅助，验证认证管道能调用原生 handler。 */
test("Jiti development restart uses Forge native ESM singleton", async function restart() {
  const native = createRequire(__filename)("@electron-forge/core-utils/restart") as { setAppRestartHandler(handler: () => boolean): () => void };
  let calls = 0;
  const unset = native.setAppRestartHandler(function request() { calls++; return true; });
  const helper = await createJiti(resolve(__dirname, "../../forge.config.ts")).import<{ prepareDevelopmentRestart(): Promise<void> }>("./scripts/development-restart.ts");
  await helper.prepareDevelopmentRestart();
  try {
    const reply = await new Promise<string>(function request(resolve, reject) {
      const socket = createConnection(process.env.AUTOPILOT_DESKTOP_DEV_RESTART_PIPE!); let output = "";
      socket.setTimeout(3000, function timeout() { socket.destroy(new Error("TEST_TIMEOUT")); });
      socket.on("connect", function connected() { socket.write(process.env.AUTOPILOT_DESKTOP_DEV_RESTART_TOKEN + "\n"); });
      socket.on("data", function data(chunk) { output += chunk.toString("utf8"); });
      socket.on("end", function ended() { resolve(output); }); socket.on("error", reject);
    });
    assert.equal(reply, "ok\n"); assert.equal(calls, 1);
  } finally { unset(); }
});
