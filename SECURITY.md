# 安全策略（Security Policy）

## 安全架构与边界

`dsh-cloud-worker` 被设计为运行在受控内网中的无头执行单元，采用纵深防御与 fail-closed 原则：

- **默认强制共享密钥**：启动期必须配置 `WORKER_INTERNAL_SECRET`，缺失直接拒绝启动（仅本机调试可显式开启 `ALLOW_INSECURE_NO_SECRET=true`）。支持配置 `WORKER_INTERNAL_SECONDARY_SECRET` 实现零停机密钥轮换（入站接受主/备任一密钥，出站回调始终使用主密钥）。
- **零上游模型私钥**：所有 LLM 请求经控制面代理转发，容器内不保存任何上游模型提供商 API Key。
- **多租户强隔离**：每次 Turn 强校验 `tenantId`，跨租户访问或取消会话返回 `403 TENANT_MISMATCH`。控制面 LLM 代理与 MCP 端点应结合 `X-Tenant-Id`、`X-User-Id`、`X-Agent-Session-Id`、`X-Agent-Turn-Id` 对活跃租约做二次授权核验，切勿仅凭共享传输密钥放行。
- **网络暴露限制**：切勿将 Worker 端口直接暴露至公网或不受信任网络。`GET /internal/v1/health` 与 `GET /internal/v1/metrics` 为内网运维端点，不要求共享密钥。
- **容器最小权限加固**：生产部署请始终启用只读根文件系统、禁用特权升级并限制资源：
  ```bash
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --memory 512m \
  --cpus 1.0 \
  --cap-drop ALL \
  --security-opt no-new-privileges:true
  ```
- **载荷与路径护栏**：请求体硬上限 `1 MiB`（`MAX_BODY_BYTES`）、`uiState` <= `8 KiB`、`presentation` <= `16 KiB`（拦截 > `2 KiB` 内联 base64 data URI）、`uiCommands` <= 8 条且 <= `4 KiB`；Skill 与 VFS 工具在请求发出前拦截非法路径与目录穿越。

## 报告安全漏洞

如发现潜在安全漏洞，**请勿直接提交公开 Issue**。请通过以下任一私密渠道联系维护者：

1. 在 GitHub 仓库的 **Security → Advisories → Report a vulnerability** 页面提交私密漏洞报告（Private Vulnerability Reporting）；
2. 若该功能未开启，请联系仓库维护团队建立私密沟通渠道。

提交报告时请尽量包含受影响版本/提交 SHA、复现步骤与预期影响范围，以便我们及时核实与修复。
