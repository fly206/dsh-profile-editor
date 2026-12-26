# 配置文件编辑器（Config Editor）

## 功能
在 DSH Web 界面中新增一个 **配置编辑（Config Editor）** 面板，直接查看和编辑当前 profile 的 `cordis.patch.yml`：

- **读取与编辑**：侧边栏面板内嵌编辑器，显示行号提示、未保存标记（Dirty）与撤销/重置。
- **YAML 校验**：保存前用 `js-yaml` 解析文本，语法错误拒绝写入并返回错误信息（原子写入：先写临时文件再 rename，避免半文件损坏）。
- **安全请求校验**：Host 端 HTTP 接口检查请求来源（`trustedRequest`）。读取接口 `/read` 仅放行同源浏览器上下文（Origin 与 Host 一致且 `Sec-Fetch-Site: same-origin`）、本机 loopback 请求或 Desktop 代理，拒绝非同源页面与远程裸 HTTP 客户端读取，避免明文密钥或路径泄露。
- **重启辅助**：保存后可点击重启 DSH；若检测到进程受 supervisor 管理或被调试器附加，会禁用重启并返回原因（防止破坏托管进程状态）。

## 权限与风险披露
- **写入的是真实生效的配置文件**（`DSH_PROFILE_DIR/cordis.patch.yml`）。错误的插件行或语法以外的配置错误可能导致下次启动时插件加载失败。
- **重启会中断当前会话的 Host 进程**（已写入文件不受影响；未保存修改会丢失）。点击重启前请确认已保存并做好准备。
- 所有改动仅限本机 profile 配置文件，插件不访问外部网络。
