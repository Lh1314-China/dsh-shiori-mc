/**
 * dsh-shiori-mc · 助手进服
 *
 * 一个插件干两件事：
 *   1. 玩 —— mineflayer 原语工具（进服 / 看 / 走 / 挖 / 说 / 下线）
 *   2. 记 —— 世界事件落进独立的 game-memory，萃取后只把「现场指针 + 感触」交 cortex
 *
 * 不写 cortex：写不写、写多少，是主模型的事（见 docs/DETAIL.md）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMemory } from './lib/memory.js'
import { createBody } from './lib/bot.js'

// ⚠️ DSH 要求每个工具显式声明 output { schema, render }，每个 execute 返回 { summary }
const SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { summary: { type: 'string' } },
  required: ['summary'],
}
const renderSummary = (_args, value) => [{ type: 'text', text: value?.summary ?? '' }]
const OUT = { schema: SUMMARY_SCHEMA, render: renderSummary }

export const inject = ['tools']

export function apply(ctx, config = {}) {
  const dataDir = config.dataDir || path.join(os.homedir(), '.dsh', 'shiori-mc')
  const memoryDir = config.memoryDir || path.join(dataDir, 'game-memory')
  const logFile = path.join(dataDir, 'shiori-mc.log')

  try {
    fs.mkdirSync(dataDir, { recursive: true })
  } catch {
    /* 建不了就在下面每条日志里暴露 */
  }
  const log = (msg) => {
    try {
      fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${msg}\n`, 'utf8')
    } catch {
      /* 日志失败不影响主流程 */
    }
  }

  const memory = createMemory({ dir: memoryDir, log })
  const body = createBody({ memory, config: { ...config, dataDir, shotsDir: memory.shotsDir }, log })
  log(`apply · dir=${memoryDir}`)

  const register = (def) => {
    const put = () => ctx.tools.register(def)
    try {
      if (typeof ctx.effect === 'function') ctx.effect(put, `shiori-mc: ${def.name}`)
      else put()
    } catch (e) {
      log(`注册 ${def.name} 失败：${e?.message ?? e}`)
    }
  }
  const safe = (fn) => async (args) => {
    try {
      return { summary: await fn(args ?? {}) }
    } catch (e) {
      // 评审的提醒：只记 message 的话，出事后只能靠猜（查空壳那五轮就是这么过来的）
      log(`工具出错：${e?.message ?? e}\n${String(e?.stack ?? '').slice(0, 800)}`)
      return { summary: `失败：${e?.message ?? e}` }
    }
  }

  // ── 1. 进服 ────────────────────────────────────────────────
  register({
    name: 'mc_join',
    description: [
      '让助手进一个 Minecraft Java 服务器（mineflayer，offline 登录）。',
      '本机自建服默认 127.0.0.1:25565；进服后先 mc_state 看位置，再决定走/挖。',
      '进服会写一条 join 事件进游戏记忆库。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        host: { type: 'string', description: '服务器地址，默认 127.0.0.1' },
        port: { type: 'number', description: '端口，默认 25565' },
        username: { type: 'string', description: '游戏内名字，默认 config.username（Shiori）' },
        version: { type: 'string', description: '服务器版本，一般不用填（自动探测）；探测错了再钉，如 "1.21.1"' },
      },
    },
    output: OUT,
    execute: safe(async (args) => {
      const r = await body.join(args)
      const where = r.pos ? `${r.pos.join(', ')}` : '位置未知'
      return `${r.already ? '已经在服里' : '进服成功'} · ${where} · ${r.world ?? ''}${r.version ? ` · 版本 ${r.version}` : ''}`
    }),
  })

  // ── 2. 状态 ────────────────────────────────────────────────
  register({
    name: 'mc_state',
    description: [
      '看助手现在的状态：位置、血量、饱食、背包，以及「自上次之后发生了什么」（聊天/死亡/第一次）。',
      '每次动手前后都该看它一眼：模型只在工具调用时醒着，世界不会等你。',
    ].join(' '),
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUT,
    execute: safe(async () => body.observe()),
  })

  // ── 3. 看 ──────────────────────────────────────────────────
  register({
    name: 'mc_look',
    description: [
      '看附近「看得见」的方块：只报至少有一个面暴露在空气里的方块，埋在地下的不算。',
      '这是刻意不穿墙——矿脉位置是这个游戏的核心难度，不该被一次查询抹掉。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        radius: { type: 'number', description: '半径，默认 24，上限 64' },
        names: {
          type: 'array',
          items: { type: 'string' },
          description: '只看这些方块名，如 ["oak_log","stone"]；不填就是全部',
        },
        limit: { type: 'number', description: '最多列多少种，默认 40' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.look(args)),
  })

  // ── 4. 地形图 ──────────────────────────────────────────────
  register({
    name: 'mc_map',
    description: [
      '看一张 ASCII 地形图：以你为中心的高度投影（@ 是你、= 同高、+ 略高、^ 高很多、- 略低、v 低很多、~ 是水）。',
      '用来辨方向、找坡和找水，比逐块查询省 token；只反映附近十几格，远处还得走。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        radius: { type: 'number', description: '半径，默认 16，上限 48' },
        step: { type: 'number', description: '每格采样步长（方块），默认 2；1 更细但更长' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.map(args)),
  })

  // ── 5. 走 ──────────────────────────────────────────────────
  register({
    name: 'mc_walk',
    description: [
      '走到一个坐标（A* 寻路，会绕障碍）。有超时；走不到会说明是挡住了还是掉坑了。',
      '停点可能离目标 1–2 格（寻路半径的老毛病），没走到位就再叫一次；被地形困住会提示可传 allowDig。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['x', 'y', 'z'],
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
        timeoutMs: { type: 'number', description: '最多走多久，默认 60000' },
        allowDig: {
          type: 'boolean',
          description: '允许寻路时挖开挡路的方块（默认关：那会挖穿建筑，不可逆）；只有被卡住并想脱困时才传 true',
        },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.walk(args)),
  })

  // ── 6. 挖 ──────────────────────────────────────────────────
  register({
    name: 'mc_mine',
    description: [
      '挖掉一个坐标上的方块，并走过去捡掉落。',
      '会核对背包真的多了东西（不看「挖成功」的返回值），第一次拿到的新物品会记成 first 事件。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['x', 'y', 'z'],
      properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } },
    },
    output: OUT,
    execute: safe(async (args) => body.mine(args)),
  })

  // ── 7. 说话 ────────────────────────────────────────────────
  register({
    name: 'mc_say',
    description: '在游戏里说一句话（会出现在服务器聊天框）。短一点，像人说话。以 / 开头会被服务器当成命令——默认拒绝；真要执行命令，显式传 allowCommand:true。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string', description: '要说的话，≤250 字' },
        allowCommand: { type: 'boolean', description: '允许 text 以 / 开头执行服务器命令（默认 false）' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.say(args)),
  })

  // ── 8. 下线 ────────────────────────────────────────────────
  register({
    name: 'mc_leave',
    description: '下线。下完线记得 mc_digest：把这次值得记的挑出来。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUT,
    execute: safe(async () => body.leave()),
  })

  // ── 9. 翻事件 ──────────────────────────────────────────────
  register({
    name: 'mc_events',
    description: '翻游戏记忆库最近的原始事件（机器写的流水，一行一条）。想看「到底发生了什么」用它。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { n: { type: 'number', description: '看最近几条，默认 20' } },
    },
    output: OUT,
    execute: safe(async (args) => {
      const list = memory.tail(Number(args?.n) || 20)
      if (!list.length) return `还没有事件（库：${memory.dir}）`
      return list
        .map((e) => `${String(e.ts).slice(5, 16).replace('T', ' ')} [${e.type}] ${e.what ?? e.text ?? ''}`)
        .join('\n')
    }),
  })

  // ── 10. 萃取 ───────────────────────────────────────────────
  register({
    name: 'mc_digest',
    description: [
      '把游戏记忆库里「值得记的」挑出来，生成候选卡 + cortex-ready payload（只挑和生成，不写 cortex）。',
      '挑完你要做两件事：① 每张卡写一句自己的感触；② 按 candidates.json 调 cortex_write（scope="minecraft"），',
      '把感触和现场的 #L 行号锚点一起写进去。写完再 mc_digest {mark:true, ids:[...]} 标记（必须显式给 ids，不给会拒绝）。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mark: {
          type: 'boolean',
          description: 'true = 标记已入 cortex；必须同时给 ids（不猜，否则会静默丢记忆）',
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: '真正写进 cortex 的那几条事件 id（从 candidates.json 的 id 字段抄）',
        },
        dryRun: { type: 'boolean', description: 'true = 只看挑中什么，不落盘' },
      },
    },
    output: OUT,
    execute: safe(async (args) => {
      // 评审审出来的第 2 条：mark 以前会把「没写过的」也一起标掉 → 静默丢记忆。
      // 现在只认显式 id，没给就拒绝。
      if (args?.mark) {
        const ids = Array.isArray(args?.ids) ? args.ids.filter((x) => typeof x === 'string' && x) : []
        if (!ids.length) {
          return '拒绝标记：mark 必须带显式 ids（从 candidates.json 里抄那些真写进 cortex 的 id），我不猜哪些写过了。'
        }
        const n = memory.markHarvested(ids)
        return `已标记 ${ids.length} 条为已入忆（共 ${n} 条记录）。`
      }

      const r = memory.harvest({ dryRun: Boolean(args?.dryRun), ownerNames: body.ownerNames })
      if (!r.kept.length) return '没有新的值得记的事（事件都没变），也没什么要写的。'
      const lines = [
        `挑了 ${r.kept.length} 条，丢 ${r.dropped.length} 条噪音。`,
        args?.dryRun ? '（dry-run：没有落盘）' : `候选卡：${r.cardPath}`,
        args?.dryRun ? '' : `cortex payload：${r.candidatesPath}`,
        '',
        '挑中的：',
        ...r.kept.map((k) => `- ${k.ev.what ?? k.ev.text ?? ''}（${k.j.why}）→ ${k.ev._file}#L${k.ev._line}`),
        '',
        '下一步：写感触 → cortex_write（scope="minecraft"）→ mc_digest {mark:true, ids:[上面那些 id]}',
      ]
      return lines.join('\n')
    }),
  })

  // ── 11. 锚点校验 ────────────────────────────────────────────
  register({
    name: 'mc_anchor',
    description: [
      '校验记忆的「现场锚点」：按 event id 去游戏记忆库里找，返回它现在落在哪一行。',
      'id 才是真锚点，行号只是提示：文件被重写过（清理/迁移/去重）时用它自愈；找不到才算「锚点失效」。',
      '读 cortex 里 scope="minecraft" 的记忆时，拿 text 里的「锚点 id=…」核一下，别直接信 #L。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '单个 event id（evt-…）' },
        ids: { type: 'array', items: { type: 'string' }, description: '一次查多条' },
      },
    },
    output: OUT,
    execute: safe(async (args) => {
      const ids = Array.isArray(args?.ids) && args.ids.length ? args.ids : args?.id ? [String(args.id)] : []
      if (!ids.length) return '给 id 或 ids（从 cortex 记忆 text 里的「锚点 id=…」抄）'
      const lines = []
      for (const id of ids) {
        const r = memory.resolveAnchor(id)
        lines.push(
          r.found
            ? `✓ ${id} → ${r.file}#L${r.line} · ${String(r.what ?? '').slice(0, 40)}`
            : `✗ ${id} → 锚点失效（这个 id 已经不在了）`,
        )
      }
      return lines.join('\n')
    }),
  })

  // ── 12. 现场图 ──────────────────────────────────────────────
  register({
    name: 'mc_snapshot',
    description: [
      '拍一张俯视现场图（PNG，纯 JS 渲染，不需要浏览器）：以助手为中心，按方块类型上色、高处更亮，中心红点是她。',
      '存进游戏记忆库的 shots/，可直接当 cortex 记忆的附件——这是「现场指针」从行号升级成真图的那一步。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        radius: { type: 'number', description: '半径，默认 24，上限 48' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.snapshot(args)),
  })

  // ── 13. 第一视角 ────────────────────────────────────────────
  register({
    name: 'mc_view',
    description: [
      '开一个网页看助手的第一视角（prismarine-viewer，本地端口，只有本机能开）。',
      '返回地址后用浏览器打开即可；传 stop:true 关掉。她走到哪、看向哪，网页里会实时变。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        port: { type: 'number', description: '端口，默认 3007' },
        stop: { type: 'boolean', description: 'true = 关掉视图' },
        firstPerson: { type: 'boolean', description: 'true（默认）= 第一视角；false = 第三人称' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.view(args)),
  })

  // ── 14. 放方块 ──────────────────────────────────────────────
  register({
    name: 'mc_place',
    description: [
      '把手里（或指定 item）的方块放到一个空坐标上：自动找旁边可依附的面，放完核对真的出现了才说放下。',
      'note 可选：填了会记一条 build 事件（带现场图），用来标记「这一段建筑是什么」。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['x', 'y', 'z'],
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
        item: { type: 'string', description: '用背包里的哪种方块（如 birch_log）；不填就用手上拿着的' },
        note: { type: 'string', description: '一句话说明这段建筑是什么，会记成 build 事件' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.place(args)),
  })

  // ── 15. 合成 ────────────────────────────────────────────────
  register({
    name: 'mc_craft',
    description: [
      '用背包里的材料合成物品（木板、木棍、工作台、工具……）。3x3 配方要求身边 6 格内有工作台；2x2 的不用。',
      '做完会核对数量真的变了才说成功；材料不够会直接说差在哪，不会假装做成。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['item'],
      properties: {
        item: { type: 'string', description: '物品 id，如 oak_planks / stick / crafting_table / wooden_pickaxe' },
        count: { type: 'number', description: '做几个，默认 1' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.craft(args)),
  })

  // ── 16. 换装备 ──────────────────────────────────────────────
  register({
    name: 'mc_equip',
    description: '把背包里的东西拿到手上或穿上（hand / head / torso / legs / feet / off-hand）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['item'],
      properties: {
        item: { type: 'string', description: '物品 id，如 wooden_pickaxe / bread' },
        dest: { type: 'string', description: 'hand（默认）/ head / torso / legs / feet / off-hand' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.equip(args)),
  })

  // ── 17. 吃东西 ──────────────────────────────────────────────
  register({
    name: 'mc_eat',
    description: '吃东西回饥饿值。不饿（饱食 20/20）会直接告诉你，不浪费食物。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUT,
    execute: safe(async () => body.eat()),
  })

  // ── 18. 打架 ────────────────────────────────────────────────
  register({
    name: 'mc_attack',
    description: '打最近的实体（可指定名字，如 zombie）。够不着会先告诉你，不硬来；不会自己追。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target: { type: 'string', description: '实体名，如 zombie / cow / player 名；不填就打最近的怪或人' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.attack(args)),
  })

  // ── 19. 自动连跑 ────────────────────────────────────────────
  register({
    name: 'mc_auto',
    description: [
      '自动连跑一串步骤——这是「自己玩」的那条腿：walk/mine/place/craft/equip/eat/attack/say/wait，串行执行。',
      '带看门狗：血量低于 healthFloor、超过 maxMinutes、死亡、被取消都会立刻中止，并如实报告断在第几步。',
      '整段全成功才记一条 milestone；半途失败不冒充「完成」。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['steps'],
      properties: {
        steps: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description: '步骤数组，如 [{do:"walk",x:20,y:72,z:30},{do:"say",text:"到了"},{do:"wait",ms:800}]',
        },
        watch: {
          type: 'object',
          additionalProperties: true,
          description: '看门狗：{healthFloor:6, maxMinutes:10}',
        },
        stopOnError: { type: 'boolean', description: '某步失败就停（默认 true）；false = 跳过继续' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.auto(args)),
  })

  // ── 20. 箱子 ────────────────────────────────────────────────
  register({
    name: 'mc_container',
    description: [
      '开箱子（也认木桶）看里面有什么，或把东西搬进搬出。',
      'list 只读；put / take 用显式槽位搬运（不依赖 deposit/withdraw 的映射，那个在当前版本会乱挪）。',
      'put/take 一次搬一整组（count = 组数，不是个数），返回值写「实际搬了几个」，并核对箱内数量。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: { type: 'string', description: 'list（默认）/ take / put' },
        item: { type: 'string', description: 'take/put 时的物品 id' },
        count: { type: 'number', description: '数量，默认 1' },
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
        radius: { type: 'number', description: '找箱子的半径，默认 16' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.container(args)),
  })

  // ── 21. 熔炉 ────────────────────────────────────────────────
  register({
    name: 'mc_smelt',
    description: [
      '烧东西：找熔炉 → 投料 → 投燃料 → 等烧完 → 把产物取出来（每件约 10 秒）。',
      '不给坐标就找最近 16 格的熔炉；没有熔炉会说清楚（先 mc_craft furnace）。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['input'],
      properties: {
        input: { type: 'string', description: '要烧的物品 id，如 oak_log / raw_iron' },
        count: { type: 'number', description: '烧几个，默认 1' },
        fuel: { type: 'string', description: '燃料 id，如 oak_planks / coal' },
        fuelCount: { type: 'number', description: '燃料数量' },
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.smelt(args)),
  })

  // ── 22. 睡觉 ────────────────────────────────────────────────
  register({
    name: 'mc_sleep',
    description: '找床走过去睡。没有床会直说（床要 3 羊毛 + 3 木板）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { radius: { type: 'number', description: '找床的半径，默认 16' } },
    },
    output: OUT,
    execute: safe(async (args) => body.sleep(args)),
  })

  // ── 23. 钓鱼 ────────────────────────────────────────────────
  register({
    name: 'mc_fish',
    description: '钓鱼：需要背包里有鱼竿。一次一条，30 秒没动静会告诉你。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUT,
    execute: safe(async () => body.fish()),
  })

  // ── 24. 追击战斗 ────────────────────────────────────────────
  register({
    name: 'mc_fight',
    description: [
      '追着目标打：走不到就追过去，够得着就打，血低于 healthFloor 或超时就撤。',
      '不指定 target 就打最近的怪（不主动打人）。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target: { type: 'string', description: '实体名，如 zombie' },
        maxSeconds: { type: 'number', description: '最多打多久，默认 30' },
        healthFloor: { type: 'number', description: '血低于这个数就撤，默认 8' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.fight(args)),
  })

  // ── 25. 蓝图建造 ────────────────────────────────────────────
  register({
    name: 'mc_build',
    description: [
      '按蓝图造东西：给一串形状指令（box/platform/line/pillar/frame/roof/hole），插件本地展开成逐块列表再放。',
      '关键：**不调模型、不逐块花 token**——这正是「4 毛钱盖故宫」那套的核心。',
      'engine="hand"（默认）真花材料、要够得着；engine="command" 用 /setblock，只有自己是服主/op 时才有效。',
      'relative=true 时所有 y 都相对地面（y=0 就是站上去那层，自动探地面高度，不用手算）。',
      'autoSpot=true 会先在附近扫一块最平的地（ops 里的 x/z 当相对坐标），再开工。',
      '材料不够会**一块都不放**并列出差多少（preflight 默认开），不会留半截工地。',
      '一次只放前 maxBlocks 块（默认 120），大工程分批多次调用；note 会记成 build 事件。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['ops'],
      properties: {
        ops: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description:
            '形状数组，例如 [{op:"box",from:[x,y,z],to:[x,y,z],block:"stone_bricks",hollow:true},{op:"roof",from:[…],to:[…],block:"oak_planks",axis:"z",rise:2}]',
        },
        engine: { type: 'string', description: 'hand（默认，花材料）/ command（op 用 /setblock）/ auto（有 op 就走命令）' },
        maxBlocks: { type: 'number', description: '这一批最多放多少块，默认 120，上限 2000' },
        relative: { type: 'boolean', description: 'true = 所有 y 相对地面（y=0 是站上去那层，自动探地面）' },
        baseY: { type: 'number', description: '显式指定基准高度（relative 时才用；不给就自动探）' },
        autoSpot: { type: 'boolean', description: 'true = 先在附近找一块最平的 w×d 地面，ops 的 x/z 当相对坐标' },
        width: { type: 'number', description: 'autoSpot 时要找的宽度（默认 5）' },
        depth: { type: 'number', description: 'autoSpot 时要找的深度（默认 5）' },
        searchRadius: { type: 'number', description: 'autoSpot 的搜索半径，默认 24' },
        preflight: { type: 'boolean', description: '材料预检（默认 true）：不够就一块都不放并列出差额' },
        note: { type: 'string', description: '一句话说明建的是什么，会记成 build 事件' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.build(args)),
  })

  // ── 26. 图纸建造 ────────────────────────────────────────────
  register({
    name: 'mc_buildfile',
    description: [
      '按图纸文件建：读 .schem / .schematic（prismarine-schematic）或 .litematic（自解 gzip NBT），再一块块建出来。',
      '默认 /setblock（需要 op）；engine="hand" 会真花材料、要够得着。',
      '方块属性（楼梯/台阶朝向）会写进 setblock 状态；大图纸用 fromIndex/nextIndex 分批续建。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['file'],
      properties: {
        file: { type: 'string', description: '图纸文件绝对路径（.schem / .schematic）' },
        engine: { type: 'string', description: 'command（默认）/ hand / auto（有 op 就走命令）' },
        maxBlocks: { type: 'number', description: '这一批最多建多少块，默认 400' },
        fromIndex: { type: 'number', description: '从第几块开始（续建用，取上一次返回的 nextIndex）' },
        autoUpgrade: { type: 'boolean', description: '手放遇到悬空块时，有 op 就自动改用 /setblock（默认 true）' },
        dx: { type: 'number', description: '相对助手的 x 偏移' },
        dy: { type: 'number', description: '相对助手的 y 偏移' },
        dz: { type: 'number', description: '相对助手的 z 偏移' },
        note: { type: 'string', description: '一句话说明建的是什么，会记成 build 事件' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.buildFile(args)),
  })

  // ── 27. 腾背包 ──────────────────────────────────────────────
  register({
    name: 'mc_room',
    description: [
      '腾背包空位：先报还有几个空位；不够就丢最不值钱的整堆（工具/食物/火把/床/鱼竿/工作台/熔炉保留），',
      '逐条记下丢了什么、丢在哪个坐标脚下（想捡回来知道去哪）。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        need: { type: 'number', description: '需要几个空位，默认 1' },
      },
    },
    output: OUT,
    execute: safe(async (args) => body.room(args)),
  })

  // ── 28. 左侧栏面板的本地 HTTP API ──────────────────────────
  // 面板负责「看」和「一键」；动作仍走同一套 body —— UI 和工具是一条路，不各写一份。
  const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
  if (webServer && typeof webServer.register === 'function') {
    // resource 路由只收 GET/HEAD，所以这里用 handler 自己管 Node 的 req/res。
    const json = (res, data, status = 200) => {
      if (res.headersSent) return
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(data))
    }
    const readJson = (req) =>
      new Promise((resolve) => {
        let buf = ''
        req.setEncoding('utf8')
        req.on('data', (chunk) => {
          buf += chunk
          if (buf.length > 1_000_000) req.destroy()
        })
        req.on('end', () => {
          try {
            resolve(buf ? JSON.parse(buf) : {})
          } catch {
            resolve({})
          }
        })
        req.on('error', () => resolve({}))
      })
    ctx.effect(
      () =>
        webServer.register({
          kind: 'prefix',
          path: '/shiori-mc/api',
          handler: async (req, res) => {
            const pathname = new URL(req.url, 'http://localhost').pathname
            // 2026-12-04 修：原来只判 remoteAddress。DNS rebinding 时浏览器从本机发请求，
            // remoteAddress 就是回环，但 Host/Origin 是攻击者的域。补 Host + Origin + 自定义头。
            const peer = String(req.socket?.remoteAddress || '')
            const loopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1'
            if (!loopback && config.allowRemoteApi !== true) {
              log(`web api 拒绝非本机调用：${peer || '?'}`)
              return json(res, { ok: false, error: '面板只接受本机调用（config.allowRemoteApi 可放开）' }, 403)
            }
            const isLoopbackHost = (() => {
              const raw = String(req.headers?.host || '').trim().toLowerCase()
              if (!raw) return false
              const m = raw.match(/^\[([^\]]+)\](?::\d+)?$/)
              const bare = m ? m[1] : raw.replace(/:\d+$/, '')
              return bare === 'localhost' || bare === 'localhost.' || bare === '::1' || bare === '0:0:0:0:0:0:0:1' || bare.startsWith('127.')
            })()
            if (!isLoopbackHost) {
              log(`web api 拒绝非回环 Host：${req.headers?.host || '?'}`)
              return json(res, { ok: false, error: '面板只接受回环 Host' }, 403)
            }
            const site = req.headers?.['sec-fetch-site']
            if (site !== undefined && site !== 'same-origin') {
              return json(res, { ok: false, error: '跨站请求被拒' }, 403)
            }
            const origin = req.headers?.origin
            if (origin) {
              let ok = false
              try {
                const u = new URL(origin)
                ok = (u.protocol === 'http:' || u.protocol === 'https:') &&
                  u.host.toLowerCase() === String(req.headers.host || '').toLowerCase()
              } catch { ok = false }
              if (!ok) return json(res, { ok: false, error: 'Origin 不同源' }, 403)
            }
            if (req.method === 'POST' && String(req.headers['x-shiori-mc'] || '') !== '1') {
              return json(res, { ok: false, error: '缺少 x-shiori-mc 头' }, 403)
            }
            try {
              if (pathname === '/shiori-mc/api/status') {
                const st = body.state
                const out = { connected: !!st?.connected, at: new Date().toISOString() }
                if (out.connected) {
                  try {
                    out.observe = await body.observe({ peek: true })
                  } catch (e) {
                    out.observe = `状态读取失败：${e?.message ?? e}`
                  }
                }
                return json(res, out)
              }
              if (pathname === '/shiori-mc/api/join' && req.method === 'POST') {
                const b = await readJson(req)
                const r = await body.join({
                  host: String(b.host || '127.0.0.1'),
                  port: Number(b.port) || 25565,
                  username: b.username ? String(b.username) : undefined,
                  version: b.version ? String(b.version) : undefined,
                })
                return json(res, { ok: true, ...r })
              }
              if (pathname === '/shiori-mc/api/leave' && req.method === 'POST') {
                await body.leave()
                return json(res, { ok: true })
              }
              if (pathname === '/shiori-mc/api/say' && req.method === 'POST') {
                const b = await readJson(req)
                const text = String(b.text || '').slice(0, 250)
                if (!text) return json(res, { ok: false, error: '空话不说' }, 400)
                await body.say({ text })
                return json(res, { ok: true })
              }
              return json(res, { ok: false, error: '没有这个接口' }, 404)
            } catch (e) {
              log(`web api 出错：${e?.message ?? e}`)
              return json(res, { ok: false, error: e?.message ?? String(e) }, 500)
            }
          },
        }),
      'shiori-mc: web api',
    )
    log('web api 已注册：/shiori-mc/api')
  }

  ctx.effect(() => () => {
    try {
      body.dispose()
    } catch {
      /* 插件卸载时静默 */
    }
  }, 'shiori-mc: dispose body')
}
