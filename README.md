# 汐儿进服 · dsh-shiori-mc

让模型真的进《我的世界》Java 服：进服、看地形、走、挖、放、合成、烧、睡、钓鱼、打架、按蓝图盖房子。
世界发生的事先落在**独立的游戏记忆库**里，萃取之后只把「现场指针 + 感触」交给 cortex。

## 它能做什么

- 用一个 mineflayer 机器人连进 Minecraft Java 服务器（默认 `127.0.0.1:25565`），读位置、血量、饱食、背包。
- 看地形：`mc_map` 出 ASCII 高度投影，`mc_look` 只报**看得见**的方块（埋着的不报，刻意不穿墙）。
- 动手：走（A* 寻路）、挖、放、合成、换装备、吃、烧、睡、钓鱼、打怪、翻箱子、腾背包。
- 建造：`mc_build` 把形状指令（box / platform / line / pillar / frame / roof / hole）在本地展开成逐块列表再放，不逐块调模型；`mc_buildfile` 读 `.schem` / `.schematic` / `.litematic` 图纸，可分批续建。
- `mc_auto` 串跑一串步骤，带看门狗：血量过低、超时、死亡、取消就立刻中止，并报告断在第几步。
- 记忆：原生事件写 `game-memory/events/*.jsonl`；`mc_digest` 挑出值得记的生成候选卡与 cortex payload；`mc_anchor` 按 event id 校正行号锚点；`mc_snapshot` 用纯 JS 画一张俯视现场 PNG。

### 工具

| 工具 | 做什么 |
| --- | --- |
| `mc_join` | 进服（offline 登录）。参数 `host` / `port` / `username` / `version`；进服写一条 join 事件。 |
| `mc_state` | 位置、血量、饱食、背包，以及「自上次之后发生了什么」（聊天 / 死亡 / 第一次）。 |
| `mc_look` | 附近**看得见**的方块（只报至少一面暴露在空气里的）；`radius` 上限 64，可按 `names` 过滤。 |
| `mc_map` | ASCII 地形图：高度投影，`@` 是自己、`~` 是水；`radius` 上限 48，`step` 控密度。 |
| `mc_walk` | A* 寻路走到坐标；`allowDig` 默认关（挖穿建筑不可逆），卡住才手动开。 |
| `mc_mine` | 挖掉一个坐标的方块并走过去捡；核对背包真的多了才说成功。 |
| `mc_say` | 在游戏里说一句话（≤250 字），会出现在服务器聊天框。 |
| `mc_leave` | 下线。 |
| `mc_events` | 翻游戏记忆库最近的原始事件（`n`，默认 20）。 |
| `mc_digest` | 挑出值得记的事件，生成候选卡 + cortex payload；`dryRun` 只看不落盘；`mark:true` 必须带显式 `ids`，不给就拒绝。 |
| `mc_anchor` | 按 event id 校验现场锚点：返回它现在在第几行，id 不在了才判「锚点失效」。 |
| `mc_snapshot` | 拍一张俯视现场图（PNG，纯 JS 绘制），存进 `game-memory/shots/`，可直接当记忆附件。 |
| `mc_view` | 起一个本地网页看机器人的第一视角（prismarine-viewer，`port` 默认 3007，`stop:true` 关掉）。 |
| `mc_place` | 把手里（或指定 `item`）的方块放到空坐标上；给了 `note` 会记一条 build 事件。 |
| `mc_craft` | 合成物品；3×3 配方要求 6 格内有工作台，2×2 不用；会核对数量真的变了。 |
| `mc_equip` | 把背包里的东西拿到手上或穿上（`hand` / `head` / `torso` / `legs` / `feet` / `off-hand`）。 |
| `mc_eat` | 吃东西回饥饿值；饱食 20/20 时直接说不用吃。 |
| `mc_attack` | 打最近的实体，够不着会先说，不自己追。 |
| `mc_auto` | 串跑 `steps`（walk / mine / place / craft / equip / eat / attack / say / wait），带 `healthFloor`、`maxMinutes` 看门狗。 |
| `mc_container` | 开箱子（也认木桶）：`list` 只读，`take` / `put` 用显式槽位搬运，`count` 是**组数**不是个数。 |
| `mc_smelt` | 找熔炉 → 投料 → 投燃料 → 等 → 取产物（每件约 10 秒）；没熔炉会直说。 |
| `mc_sleep` | 找床走过去睡；没有床直说（床 = 3 羊毛 + 3 木板）。 |
| `mc_fish` | 钓鱼，需要背包里有鱼竿；一次一条，30 秒没动静就报。 |
| `mc_fight` | 追着打：走不到就追，够得着就打，血低于 `healthFloor` 或超时就撤；不主动打人。 |
| `mc_build` | 按形状指令批量放方块：`engine` 可选 `hand` / `command`（要 op）/ `auto`；`relative`、`autoSpot`、`preflight` 材料预检，单批 `maxBlocks` 默认 120、上限 2000。 |
| `mc_buildfile` | 按图纸文件建：`.schem` / `.schematic` / `.litematic`；默认走 `/setblock`（需要自己是服主或 op），可 `fromIndex` 分批续建。 |
| `mc_room` | 腾背包空位：不够就丢最不值钱的整堆（工具、食物、火把、床、鱼竿、工作台、熔炉保留），并记下丢在哪个坐标。 |

## 装之前要知道

- **需要一台 Minecraft Java 版服务器**：默认连本机 `127.0.0.1:25565`。机器人用 **offline 登录**（`online-mode=false`），这是它的工作前提。
- **不碰正版验证服**：开了正版验证（`online-mode=true`）的服务器一律连不上或直接被踢，插件不绕验证、不改协议。
- **离线登录有风险，先说清楚**：没有 Mojang 身份校验，服务器只看名字。名字撞上在线玩家会把对方顶下线；服主的反作弊/白名单也可能踢人或封禁。用在自己或朋友的服务器上，**先问过服主**。
- **只做正常玩家能做的事**：走、挖、放、合成、熔炼、战斗都由原语拼出来；**不做自动挖矿寻路以外的作弊**——不透视、不飞行、不刷物品、不改服务端、不发原版协议以外的包。
- **默认只连本机 / 局域网**：`localhost`、`127.0.0.1`、`::1`、`10.*`、`192.168.*`、`172.16-31.*`、`*.local`、`*.lan` 放行；域名先做 DNS 解析，解析到公网就拒。要连外网必须在插件 config 里打开 `allowRemote`（**工具参数改不了**）。
- **寻路默认不挖路**：`canDig` 默认关，`mc_walk` 要传 `allowDig:true` 才挖；`mc_mine` 自己走位时临时开、走完恢复。
- **机器人不在 DSH 主进程里**：mineflayer 跑在子进程 `lib/body.mjs`（主进程里 `require('mineflayer')` 拿到的是空壳），所以插件卸载时会把这个子进程一起收掉。
- 能连的版本取决于 `mineflayer`，实测基准 **1.21.1**；版本探测错了可以用 `mc_join` 的 `version` 钉住。
- `mc_build` 的 `command` 引擎、`mc_buildfile` 默认引擎都要**自己是服主 / op**；`hand` 引擎真花材料、要够得着。
- `mc_view` 起的是本地端口（默认 3007），只有本机能开。
- 战斗不是安全区：`easy` / `normal` 世界里会被僵尸、苦力怕打死；`mc_fight` 有撤退血量，`mc_auto` 有看门狗。
- 数据落盘：`%USERPROFILE%\.dsh\shiori-mc\game-memory\`（config `memoryDir` 可改），日志在同目录 `shiori-mc.log`。
- 装完要**重启 DSH**，27 个 `mc_*` 工具才会出现。

## 和谁一起用

| 插件 | 为什么 |
| --- | --- |
| `dsh-cortex-memory` | `mc_digest` 生成的 `candidates.json` 就是 `cortex_write`（`scope="minecraft"`）的入参；写完用 `mc_anchor` 按 id 校验，不靠行号。 |
| `dsh-shiori-bridge` | 盖到一半下线，换一个会话接手时先 `mc_events` 看流水、`mc_digest` 挑要记的，进度接得上。 |
| `dsh-powang` | 「offline 登录会顶号」「mineflayer 得在子进程里跑」这类坑，正好一条经验卡存一次，下次少踩。 |

## 需要额外装的软件

需要一台 **Minecraft Java 版服务器**（不用装游戏客户端，机器人自己就是客户端）：

- Vanilla 官方服务端：<https://www.minecraft.net/download/server>（下载 `server.jar`，`java -jar server.jar nogui` 启动）
- 或 Paper（性能更好）：<https://papermc.io/downloads>

启动前把 `server.properties` 里的 `online-mode` 改成 `false`，否则离线登录连不进去。
插件自己不需要额外的二进制、不要密钥；依赖的 `mineflayer`、`prismarine-*` 会随 npm 一起装。

## 安装

### 一键包（Windows）

1. 解压本压缩包到任意目录；
2. 双击 `install.cmd`；
3. 想先看它要做什么，就在 PowerShell 里跑 `.\install.ps1 -DryRun`（不会改任何东西）。

脚本会自动找 `dsh` 命令、校验 SHA256、备份 profile 的 `package.json`，再装进 `desktop` profile。装完**重启 DSH**。

### npm

```powershell
dsh plugin --profile desktop add dsh-shiori-mc@0.1.0
```

## 卸载

```powershell
dsh plugin --profile desktop remove dsh-shiori-mc
```

卸载会关掉机器人的子进程；`game-memory/` 是数据目录，不会被删，想清就手动删。

## 许可

MIT © 2026 Lh1314-China。问题请走 [Issues](https://github.com/Lh1314-China/dsh-shiori-mc/issues)。
