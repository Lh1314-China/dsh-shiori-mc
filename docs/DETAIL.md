# 汐儿进服 · 细节

## 它是什么

一个 Host 插件，但**机器人不在 DSH 进程里**：

```
DSH 插件（桥：工具 / 记忆 / 日志）
  └─ 子进程 body.mjs（纯 node）
       └─ mineflayer ── Minecraft 服务器
```

为什么分进程：在 DSH 宿主进程里 `import`/`require('mineflayer')` 拿到的是**空壳 exports**
（`Object.keys` 为 `[]`，`createBot is not a function`），而同一个包在纯 node 里完全正常。
分出去还顺带隔离了崩溃与 CPU 占用。

父子之间是 NDJSON：父发 `{id, cmd, args}`，子回 `{id, ok, result|error}`，世界事件走 `{ev}`。
子进程内串行执行命令，避免 join 与 walk 抢同一个 bot。

## 二十七个工具

- `mc_join { host?, port?, username?, version? }`（`allowRemote` 只认插件 config，不是工具参数）
- `mc_state {}`
- `mc_look { radius?, names?, limit? }`
- `mc_map { radius?, step? }`
- `mc_walk { x, y, z, timeoutMs?, allowDig? }`
- `mc_mine { x, y, z }`
- `mc_say { text }`
- `mc_leave {}`
- `mc_events { n? }`
- `mc_digest { mark?, ids?, dryRun? }`
- `mc_anchor { id?, ids? }`
- `mc_snapshot { radius? }`
- `mc_view { port?, stop?, firstPerson? }`
- `mc_place { x, y, z, item?, note? }`
- `mc_craft { item, count? }`
- `mc_equip { item, dest? }`
- `mc_eat {}`
- `mc_attack { target? }`
- `mc_auto { steps, watch?, stopOnError? }`
- `mc_container { mode?, item?, count?, x?, y?, z?, radius? }`（`list` 只读；`take`/`put` 按显式槽位搬，`count` 是组数）
- `mc_smelt { input, count?, fuel?, fuelCount?, x?, y?, z? }`
- `mc_sleep { radius? }`
- `mc_fish {}`
- `mc_fight { target?, maxSeconds?, healthFloor? }`
- `mc_build { ops, engine?, maxBlocks?, relative?, baseY?, autoSpot?, width?, depth?, searchRadius?, preflight?, note? }`
- `mc_buildfile { file, engine?, maxBlocks?, fromIndex?, autoUpgrade?, dx?, dy?, dz?, note? }`
- `mc_room { need? }`

## 自主模式（mc_auto）

一串步骤串行跑：`walk / mine / place / craft / equip / eat / attack / say / wait`。
**看门狗**每秒查一次：血量低于 `healthFloor`（默认 6）、超过 `maxMinutes`（默认 10）、死亡、被取消，
任何一条成立就立刻停、并打断正在走的寻路。

三条诚实约定：

- 断在哪一步、为什么断，报告里写清楚，不吞。
- **整段全成功才记一条 milestone**；半途失败不冒充「完成」。
- 最后一步执行期间触发的中止也要算——之前只在步骤之间检查，长步骤拦不住，会假报「跑完」。

## 现场图（俯视 PNG）与第一视角（3D 网页）

**俯视图**：`mc_snapshot` 用 `pngjs` 在纯 JS 里画：以机器人为中心，按方块类型上色、高处更亮、
西/北比这里低就压暗（做出起伏），中心红点是机器人本人。存到 `game-memory/shots/`。

- 不依赖原生模块、不依赖浏览器，离线可跑，每次都成功。
- 「第一次」和「world-first」事件会自动附一张图，萃取时直接当 cortex 的图片附件。

**第一视角**：`mc_view` 用 `prismarine-viewer` 在本地起网页（默认 `http://127.0.0.1:3007`），
实时看机器人的视角；`stop:true` 关掉。只监听本机端口。

- 不需要原生 `canvas`：页面在浏览器里渲染，插件侧只把世界数据喂进去。
- 分工：**俯视图进记忆**（可当附件、离线、稳定）；**第一视角给人看**（实时、有贴图，要浏览器）。

## 双锚点：id 才是真锚点，行号只是提示

记忆里存的现场指针是 `附件名 #L12` + `text 里的 锚点 id=evt-…` + `tags 里的 evt:evt-…`。
读记忆时先拿 id 调 `mc_anchor`：

- id 还在 → 回到它**现在**的行（文件被清理/迁移/去重重写过也能自愈）；
- id 不在 → 明确报「锚点失效」，不要假装 `#L` 还是对的。

为什么不用行号当锚点：只要文件被重写一次，`#L12` 指的可能就换成别的行，而且**无声**。
（评审指出的核心风险。）

## 刻意不做的事

**不穿墙。** mineflayer 读的是客户端的世界副本，默认就是 X 光。这里只报至少有一个面
暴露在空气里的方块——埋在地下的矿脉不报。矿在哪是这个游戏的核心难度，不该被一次查询抹掉。
（同款取舍来自 `Ruqii/dsh-minecraft`，实测 coal_ore 303 → 0。）

**不给宏。** 没有 `mc_get_diamond`。每个工具只做一个动作；顺序、补料、绕障是模型的事。

**不替模型写记忆。** `mc_digest` 只挑、只附指针。写 cortex 要主模型自己写感触、自己调用。

## 记忆的边界

进 cortex 的只有 `scope: "minecraft"` 的这一支，内容是指针 + 感触：

```json
{
  "kind": "observation",
  "scope": "minecraft",
  "importance": 0.8,
  "tags": ["minecraft", "第一次"],
  "text": "2026-11-29 23:12 第一次挖到铁矿 · 位置 12, 45, -8 · 世界 world",
  "attachments": [{ "kind": "file", "uri": "file:///.../events/2026-11-29.jsonl", "name": "2026-11-29.jsonl#L12" }]
}
```

日常召回不会混进游戏流水；想翻那段记忆，按 scope 检索即可。

## 蓝图建造（mc_build）

照「4 毛钱盖故宫」那套原理：**模型只出形状指令，插件本地展开成逐块，不逐块花 token**。

- 形状：`box`（可 hollow）/`platform`/`line`/`pillar`/`frame`/`roof`（阶梯坡顶）/`hole`。
- **相对高度**：`relative:true` 时 y 以地面为 0；自动探「包围盒四角+中心里最高的地面 +1」，不用手算。
- **自动找平地**（`autoSpot:true`）：在附近网格扫 w×d 矩形，按「高差 ×10 + 距离 ×0.1」挑最平的，
  ops 里的 x/z 当相对坐标。参考 mineflayer-schem「先选点再建」。
- **材料预检**：差料就**一块都不放**，列出「要几块、有几块」，不留半截工地。
- **完成度计数**：报告 `成/跳过/失败/未放`，四者相加 = 这一批的总数，不把没放的算成放了。
- **手放引擎**：先放 4.2 格内够得着的，一批放不动才走一步；连续三轮没进展就停。
- **命令引擎**：`/setblock`，只有服主/op 能用（要把机器人加成 op 才用得了这条）。
- **落账**：真建了就写一条 `build` 事件（带现场图）进游戏记忆库。
- **坡顶形制**：`roof` 支持 `type: "gable"`（阶梯双坡，默认）/ `"hip"`（四坡金字塔）/ `"flat"`（平顶）。
- **图纸建造**：`mc_buildfile { file }` 支持 `.schem/.schematic`（prismarine-schematic）和
  **`.litematic`**（自解 gzip NBT + Litematica 的 long 打包：每 long 放 floor(64/bits) 个值，
  跨 region 归一化、支持负尺寸）；默认 `/setblock`（要 op），`engine:"hand"` 真花材料。
- **方块属性**：setblock 的状态串带属性（`oak_stairs[facing=north,half=bottom,shape=straight]`），
  楼梯/台阶朝向能原样建出来；建完会单独核对「带属性 N/M」。
- **分批续建**：`fromIndex` / 返回 `nextIndex`，大图纸一批批往下建；同一块已存在就跳过（幂等）。
- **方块实体与实体**：`.litematic` 里的 `TileEntities`（箱子/木桶内容）用 `/data merge block` 写回，
  再用 `/data get block` 问服务器确认；`Entities`（物品展示框等）用 `/summon`，再在实体表里核对出现。
  **不靠「命令发出去了」算成功**。
- **手放单块开销**：手里已是同种方块时不再重新装备；放完按 50ms 轮询等方块出现（不再固定 sleep 两次）。
- **engine:"auto"**：先 `/seed` 探自己是不是 op（只读命令），有 op 就走 `/setblock`，没有就手放。
- **箱子组件**：物品 NBT 除 `Slot/id/count` 外，`components`（附魔、耐久、自定义名）也会序列化进
  `/data merge`；核对时按组件键逐个检查服务器回话，缺一个就不算成功。
- **建造证据**：`build` 事件带 `detail`（方块数/属性/方块实体/实体），原话里也写一遍关键数字。
- **手放更稳**：优先「往下放」（贴地最稳），每个面重试 2 次，放完再复读一次确认。
- 已知：斜坡上仍可能悬空/够不着（`autoSpot` 只能找平地，管不了单块悬空）；大工程要分批。

## 已知坑（已经从别人的血里学到）

- `mineflayer-pathfinder` 是 CJS，`goals` 只在 `default` 上；顶层解构得到 `undefined`，症状是「走不动」。
- 挖完掉落是实体，要走到掉落物上才捡得到；走到方块坐标是错的。
- `pathfinder.stop()` 会留内部标志把下一次目标清空；超时后必须显式 `setGoal(null)`。
- 走路会顺手换手持（搭桥放方块），走完要恢复。
- `bot.craft` / 挖矿的返回值不可信，要核对背包真的变了。
- **寻路默认不挖路**（`movements.canDig = false`）：站在树冠或坑里时 A* 可能找不到邻居，
  抛 `Took to long to decide path to goal!`。要脱困就传 `allowDig: true`，它才会劈开挡路的方块——
  这也是为什么默认必须关：对着玩家建筑走一次，墙上就一个不可逆的洞。

## 不支持的

- 微软正版登录（只做 offline）。
- 基岩版 / 网易中国版（协议不同，第三方接入违反其用户协议）。
- 录制：只做实时第一视角（`mc_view`），不落盘录屏。
