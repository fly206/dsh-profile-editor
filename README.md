# @fly206/dsh-profile-editor

在 DSH Web UI 侧边栏提供 **Config Editor（配置编辑）** 面板，直接在界面里编辑当前 profile 的 `cordis.patch.yml`：带 YAML 语法校验、原子写入保存、撤销/重置与一键重启。

> 兼容性：在 DSH `0.4.0-alpha.1` 上验证（依赖宿主 `webServer`、`deviceHub`、`connection` 服务，标准 Web 应用均已内置挂载）。需要 Web profile（使用 `webServer` 服务与 `DSH_PROFILE_DIR` 环境变量）。

## 安装

```bash
# 从 GitHub 安装
dsh plugin --profile web add github:fly206/dsh-profile-editor

# 或从 npm 安装
dsh plugin --profile web add @fly206/dsh-profile-editor
```

## 使用
1. 启用插件并刷新页面后，在侧边栏打开 **配置编辑 / Config Editor**。
2. 修改 YAML 后点击 **保存（Save）**：若存在 YAML 语法错误会弹出失败提示且不写入；合法则原子写回 `cordis.patch.yml`。
3. 修改 DSH 配置后按提示点击 **重启（Restart）** 使其生效。

## 权限与风险披露
- **双层设备访问控制（1.1.0 起）**：三个接口（`/read`、`/save`、`/restart`）统一使用官方凭据认证（`auth: 'required'`，未登录或已被「远程连接」退出登录的设备由官方直接返回 401）加设备白名单校验。放行规则为二选一：① **本机设备**（请求 TCP 来源 IP 属于本机网卡 IP 集合，因此本机用 `127.0.0.1` 或本机局域网 IP 打开都可以改）；② **「设置 → 远程连接」设备列表内的已配对设备**（不限台数，不在列表里或已被移出列表的设备一律拒绝并返回 403）。同时拦截浏览器跨站 CSRF 请求。
- **会改写 `cordis.patch.yml`**：保存的配置错误可能导致插件启动异常。手动编辑前建议确认你理解 `cordis.patch.yml` 的 Loader patch 语法（包括 `!!js` 表达式）。
- **重启按钮**会重启 DSH Host 进程；受外部 supervisor 管理或正被调试器占用时会自动禁用重启，只读或拒绝保存不影响。

## 校验

```bash
npm test
```

## License
MIT

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
