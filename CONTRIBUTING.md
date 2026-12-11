# 贡献指南

欢迎参与 `dsh-cloud-worker` 的开发与改进。在提交 Pull Request 之前，请先了解以下核心设计原则与验证流程。

## 核心设计原则

1. **严格业务中立**：本仓库面向任意多租户控制面，**禁止**在源码、默认配置、协议字段或公开契约文档中硬编码任何特定业务产品名、专属卡片 Schema 或特定业务提案文案。
2. **安全 Fail-Closed**：租户隔离、共享密钥校验、路径穿越拦截、载荷大小上限与错误态侧带守卫（如 `isError === true` 时禁止触发控制信封）均遵循 fail-closed 原则。
3. **只读容器与低内存边界**：Worker 运行在 `--read-only` 且 `512m` 内存限制的容器内。禁止依赖本地磁盘持久化或引入无界增长的长生命周期内存状态。
4. **纯增量向后兼容**：对 HTTP/NDJSON 协议与 SPI 回调的扩展优先采用纯增量可选字段，不破坏既有控制面解析逻辑；同时同步更新 [docs/SPI-CONTRACT.md](./docs/SPI-CONTRACT.md)。
5. **不修改上游子模块源码**：所有能力扩展应通过 `src/plugins/` 复用 `vendor/deepseek-harness` 已暴露的接口；如需升级上游版本，请按 README 中的 submodule 升级步骤单独提交。

## 本地开发环境

```bash
git submodule update --init --recursive
corepack enable
(cd vendor/deepseek-harness && pnpm install --frozen-lockfile --ignore-scripts)
(cd vendor/deepseek-harness && pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries)
npm run link:runtime
npm test
```

详细本机联调与断点调试方法见 [docs/LOCAL-DEVELOPMENT.md](./docs/LOCAL-DEVELOPMENT.md)。

## 提交前验证门禁

提交 PR 前请确保以下检查全部通过：

1. **全量单元测试与真实 DSH 内核集成测试**：
   ```bash
   npm test
   ```
2. **只读 Docker 镜像构建与冒烟测试**（涉及源码、依赖或 Dockerfile 改动时必跑）：
   ```bash
   npm run verify:docker
   ```
3. **文档与契约同步**：
   - 新增或变更端点、NDJSON 帧、回调头或环境变量时，同步更新 `docs/SPI-CONTRACT.md`、`docs/LOCAL-DEVELOPMENT.md` 以及中英文 `README.md` / `README.zh.md`。
   - 新增 `cloud-demo` 离线测试钩子时，同步更新 `docs/cloud-demo-test-hooks.md`。

## 提交信息规范

建议使用 [Conventional Commits](https://www.conventionalcommits.org/) 风格，例如：

- `feat(protocol): ...`
- `fix(worker): ...`
- `test(workspace-vfs): ...`
- `docs: ...`
- `chore(deps): ...`
