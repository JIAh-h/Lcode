import { defineConfig } from 'vitest/config'

// 单元 + 集成测试（文档 23 §10：默认测试必须离线可过）
export default defineConfig({
  test: {
    include: ['packages/**/src/**/*.test.ts', 'apps/cli/src/**/*.test.ts', 'apps/desktop/renderer/**/*.test.ts', 'apps/desktop/renderer/**/*.test.tsx'],
    environment: 'node',
    // 已安装插件在生产中由 Node 原生 import 加载。vite-node 处理 file: URL 时
    // 把 RUNNER%7E1 和 %20 当作文件名，交给 Node 才会正确解码 Windows 临时路径。
    server: {
      deps: { external: [/\/plugins\/[^/]+\/\d+\.\d+\.\d+[^/]*\/.+\.[cm]?js$/] },
    },
    coverage: {
      provider: 'v8',
      // T7.2：核心包逐文件 100%。不把非核心包混入核心门槛，避免总百分比掩盖单个核心文件的缺口。
      include: ['packages/core/*/src/**/*.ts'],
      exclude: ['**/*.test.ts', '**/index.ts'],
      all: true,
      reporter: ['text', 'json-summary'],
    },
  },
})
