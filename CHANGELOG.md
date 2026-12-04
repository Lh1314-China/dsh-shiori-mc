# Changelog

## 0.1.2 — 2026-12-04

安全修复（外部评审要求）。

### 第一视角网页

- `mc_view` 改用本地 viewer 实现（`lib/viewer-local.mjs`）：express + socket.io + WorldView，`server.listen(port, '127.0.0.1')`，不再绑 `0.0.0.0`
- 修掉「stop 关不掉、复用不生效」：viewer 句柄带 `close()`，先断 socket 再关 io/server；端口占用时正确报错

### 命令闸

- `mc_say` 以 `/` 开头默认拒绝；`allowCommand: true` 也只放行普通命令，管理员级命令（kill / ban / op / deop / stop / whitelist / save-all / reload / kick 等）一律拦下

### 面板

- `/shiori-mc/api` 增加来源校验：回环地址 + 回环 Host +（有 Origin 时）同源；POST 要求 `x-shiori-mc: 1`
- 面板 `/status` 改用 `observe({ peek: true })`，不再消费 `mc_state` 的「自上次之后」事件

### 其他

- `mc_container` 的 take/put 已可用（按显式槽位搬运）
- 公开版去掉预置操作者默认值；ownerNames 由 config 显式给
- 升级提示：面板请求要求 `x-shiori-mc` 头，host 与 client 需同版本升级
