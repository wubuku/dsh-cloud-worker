# dsh-cloud-worker 文档中心

返回项目主页：[English README](../README.md) | [简体中文 README](../README.zh.md)

本目录收录 `dsh-cloud-worker` 的协议契约、本地联调指南、离线测试钩子以及重要架构演进记录。

## 核心参考文档

| 文档 | 目标读者 | 内容概览 |
| --- | --- | --- |
| [SPI-CONTRACT.md](./SPI-CONTRACT.md) | 控制面开发 / 架构师 | 控制面 ↔ Worker 权威 HTTP/NDJSON 协议规范（v1），涵盖端点、鉴权、NDJSON 帧（含 `reasoning_delta`、`ui_command`、`tool_result.presentation`）、持久化租约、LLM 代理、Skill 渐进披露、MCP 侧带、VFS 与委托令牌滚动续签 |
| [LOCAL-DEVELOPMENT.md](./LOCAL-DEVELOPMENT.md) | 控制面与 Worker 联调开发者 | Docker 模式与本机 Node 源码模式联调步骤、回调地址与网络配置、环境变量清单、调试方法及常见故障排查 |
| [cloud-demo-test-hooks.md](./cloud-demo-test-hooks.md) | QA / 控制面集成测试开发者 | 离线 `cloud-demo` 确定性测试适配器钩子说明（`[mcp:...]`、`[skill:...]`、`[vfs-plan:...]`、`[reasoning]` 及静态 `LLM_PROXY_BASE_URL` 凭据行为） |

## 架构与协议演进归档（`docs/plans/`）

以下文档记录已完成并合入 `main` 的协议增强设计与验收证据，便于追溯设计权衡与不变量：

| 设计文档 | 状态 | 合并提交 | 摘要 |
| --- | --- | --- | --- |
| [streaming-and-tool-protocol-enhancement-plan.md](./plans/streaming-and-tool-protocol-enhancement-plan.md) | 已合入 `main` | `3ae4226` | `reasoning_delta` 思考流透传、多步结构化工具历史无损序列化（含孤儿/未闭合防御）、修复 `tool_result.callId` 并新增 `name`/`durationMs`/`summary` |
| [generative-ui-protocol-prerequisites-plan.md](./plans/generative-ui-protocol-prerequisites-plan.md) | 已合入 `main` | `9df2f8d` | MCP `_meta.dshPresentation` 原生 `presentationMeta` 持久化、`_meta.dshControl`（`uiCommands`/`proposal`/`concludeTurn`、`isError` fail-closed）、`uiState` 校验与 `<ui_state>` 注入、通用 `[mcp:...]` 测试钩子 |

## 仓库治理文档

- [CHANGELOG.md](../CHANGELOG.md)：按日期整理的完整变更日志
- [CONTRIBUTING.md](../CONTRIBUTING.md)：本地开发环境、业务中立性原则、验证门禁与提交流程
- [SECURITY.md](../SECURITY.md)：安全边界、双密钥轮换、容器最小权限加固与漏洞报告
