# 助手进服（dsh-shiori-mc）

让助手真的进《我的世界》Java 服：进服、看、走、挖、说话；
世界发生的事存在**独立的游戏记忆库**里，萃取之后只把「现场指针 + 感触」交给 cortex。

## 它为谁而造

对着三个开源实现取长补短（`Ruqii/dsh-minecraft`、`dsh-minecraft-p2`、`wenwen3568/dsh-minecraft-bot`），
只保留两件别人没有做在一起的事：

1. **记忆进 cortex，但不搬日志**。原生事件留在 `game-memory/`，cortex 只收 scope=minecraft 的「指针 + 感触」。
2. **人格是同一个**。游戏里说话和 B 站、桌面用的是同一套人设，不是另一个人格文件。

## 工具

| 工具 | 干什么 |
|---|---|
| `mc_join` | 进服（offline 登录，默认 127.0.0.1:25565） |
| `mc_state` | 位置/血量/背包 + 「自上次之后发生了什么」 |
| `mc_look` | 附近**看得见**的方块（埋着的不报，刻意不穿墙） |
| `mc_map` | ASCII 地形图：高度投影，找坡找水辨方向 |
| `mc_walk` | A* 寻路走过去，有超时 |
| `mc_mine` | 挖掉并走过去捡掉落，核对背包真的变了 |
| `mc_say` | 在游戏里说话（以 `/` 开头默认拒绝；要执行命令得显式 `allowCommand:true`，管理员级命令仍被拦） |
| `mc_leave` | 下线 |
| `mc_events` | 翻原始事件流水 |
| `mc_digest` | 萃取：挑值得记的，生成候选卡 + cortex-ready payload |
| `mc_anchor` | 按 event id 校验记忆锚点：行号漂了能自愈，id 没了才算失效 |
| `mc_snapshot` | 拍一张俯视现场图（PNG，纯 JS 渲染），直接当记忆附件 |
| `mc_view` | 开网页看她的第一视角（prismarine-viewer，**只绑 127.0.0.1**） |
| `mc_craft` | 合成：木板、木棍、工作台、工具（3×3 要站工作台旁） |
| `mc_equip` | 换手 / 穿装备 |
| `mc_eat` | 吃东西回饥饿；不饿会说 |
| `mc_attack` | 打最近的实体；够不着先告诉你 |
| `mc_auto` | 自动连跑一串步骤 + 看门狗（血量/超时/死亡/取消即停） |
| `mc_container` | 看箱子里有什么 / 按槽位搬运（list / take / put） |
| `mc_smelt` | 熔炉烧东西（投料/燃料/等/取产物） |
| `mc_sleep` | 找床睡觉；没床直说 |
| `mc_fish` | 钓鱼；没鱼竿直说 |
| `mc_fight` | 追着打；血少/超时撤 |
| `mc_build` | 蓝图建造：形状指令本地展开逐块放（相对地面高度、手放/命令两种引擎） |
| `mc_buildfile` | 按图纸文件建（`.schem` / `.schematic` / `.litematic`，分批复建） |
| `mc_place` | 放一个方块（六面依次试），可附注记成 build 事件 |
| `mc_room` | 腾背包：丢最不值钱的整堆，记录丢在哪个坐标脚下 |

## 安全

- **第一视角网页只绑 `127.0.0.1`**：`mc_view` 用本地实现起 express + socket.io，`server.listen(port, '127.0.0.1')`，不再依赖 prismarine-viewer 的默认 `http.listen(port)`（那会绑 0.0.0.0）。浏览器打开后也**不要**把这个端口反代/隧道出去。
- **`mc_say` 命令闸**：以 `/` 开头默认拒绝；显式传 `allowCommand:true` 也只放行普通命令，`/kill` `/ban` `/op` `/deop` `/stop` `/whitelist` `/save-all` `/reload` `/kick` 等管理员级命令一律拦下。
- **面板 HTTP 校验**：`/shiori-mc/api` 只接受回环来源 + 回环 Host +（有 Origin 时）同源；POST 额外要求自定义头 `x-shiori-mc: 1`。
- **连接白名单**：默认只连本机/局域网，要在 config 里开 `allowRemote`（工具参数无效）。

## 记忆怎么流

```
世界事件 ──► game-memory/events/YYYY-MM-DD.jsonl   （原样留下，不进 cortex）
                │
                ▼  mc_digest（按规则挑：第一次 / 里程碑 / 死亡 / 用户说的话）
          digests/YYYY-MM-DD.md  +  candidates.json
                │
                ▼  我写三句感触
          cortex_write(scope="minecraft", attachments=[events/...#L12])
                │
                ▼  mc_digest { mark: true }
          harvested.json（防重复）
```

**不进 cortex**：方块流水账、坐标轨迹、聊天原文。
**必须我写**：感触。规则生成的感触是假的。

## 落盘

| 东西 | 位置 |
|---|---|
| 游戏记忆库 | `%USERPROFILE%\.dsh\shiori-mc\game-memory\`（可用 config `memoryDir` 改） |
| 日志 | `%USERPROFILE%\.dsh\shiori-mc\shiori-mc.log` |

## 限制（诚实版）

- **只支持 Java 版离线服务器**（`online-mode=false`）。网易中国版是基岩版，协议不对，一律不支持。
- **画面有，但不是实时 3D 截图**：`mc_snapshot` 给的是按方块上色的俯视图（纯 JS 画，不用浏览器），
  `mc_view` 给的是一个只绑本机的第一视角网页；两者都不是游戏原画质录屏。
- **没有战斗 AI**：只在 `peaceful` 世界里能安稳跑；easy/normal 会被僵尸、苦力怕打死（实测杀了 3 次）。
- **默认只连本机/局域网**：`localhost / 127.0.0.1 / ::1 / 10.* / 192.168.* / 172.16-31.* / *.local / *.lan` 放行；
  域名会先 `dns.lookup`，解析到公网就拒；其余要在插件 config 里打开 `allowRemote`（**工具参数无效**，模型改不了）。
- **寻路默认不挖路**：`canDig` 默认关，`mc_walk {allowDig:true}` 才开（挖穿建筑不可逆）；
  `mc_mine` 自己走位时临时开、走完恢复。
- 机器人**不在 DSH 进程里**，在子进程（`lib/body.mjs`）：宿主进程里 `require('mineflayer')` 拿到的是空壳。
- 能连的版本取决于 `mineflayer`；实测基准钉在 **1.21.1**。
- 只给原语，不给宏：没有「一键做出铁镐」，计划是模型的事。
