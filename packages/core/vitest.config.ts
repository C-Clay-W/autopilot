/** Core 单元与契约测试配置；统一从包内 test 目录收集测试。 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "test/**/*.test.ts",
    ],
  },
});
