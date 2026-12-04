/**
 * 桥：插件这边只负责「说命令 + 收事件 + 落记忆」。
 * 真正的 mineflayer 活在 lib/body.mjs 子进程里（纯 node），
 * 因为 DSH 宿主进程里 require('mineflayer') 拿到的是空壳。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const BODY = path.join(here, 'body.mjs')

function pickNode() {
  const cands = [process.env.SHIORI_MC_NODE, 'C:\\Program Files\\nodejs\\node.exe', process.execPath]
  for (const c of cands) {
    if (c && fs.existsSync(c) && /node(\.exe)?$/i.test(c)) return c
  }
  return 'node'
}

export function createBody({ memory, config = {}, log = () => {} }) {
  const nodeBin = config.nodePath || pickNode()
  const ownerNames = Array.isArray(config.ownerNames) && config.ownerNames.length ? config.ownerNames : ['用户']
  const MAX = memory.MAX_JOURNAL

  const state = { child: null, pending: new Map(), seq: 0, journal: [], connected: false }

  // 评审的建议：30 秒心跳，连续两次没回就判僵死。ping 走子进程的紧急通道，不排队。
  let heartbeatTimer = null
  let heartbeatMiss = 0

  function startHeartbeat() {
    if (heartbeatTimer) return
    heartbeatTimer = setInterval(async () => {
      if (!state.child) return
      try {
        await call('ping', {}, 5_000)
        heartbeatMiss = 0
      } catch (e) {
        heartbeatMiss++
        log(`心跳失败 ${heartbeatMiss}/2：${e?.message ?? e}`)
        if (heartbeatMiss >= 2) {
          heartbeatMiss = 0
          log('身体连续两次无响应，杀掉；下一次调用会重新拉起')
          try {
            state.child?.kill()
          } catch {
            /* 忽略 */
          }
        }
      }
    }, 30_000)
  }

  function push(ev) {
    state.journal.push(ev)
    if (state.journal.length > MAX) state.journal.splice(0, state.journal.length - MAX)
  }

  function handleEvent(ev) {
    const full = { ts: new Date().toISOString(), ...ev }
    if (full.type === 'join') state.connected = true
    if (full.type === 'leave') state.connected = false
    push(full)
    memory.event(full)
  }

  function onMessage(msg) {
    if (msg.ev) {
      handleEvent(msg.ev)
      return
    }
    const pending = state.pending.get(msg.id)
    if (!pending) return
    // 子进程排到队了：从这一刻才开始算执行超时
    if (msg.started) {
      pending.onStarted?.()
      return
    }
    state.pending.delete(msg.id)
    if (msg.ok) pending.resolve(msg.result)
    else pending.reject(new Error(msg.error ?? '身体没给原因'))
  }

  function start() {
    if (state.child && state.child.exitCode === null) return state.child
    log(`启动身体：${nodeBin} ${BODY}`)
    const child = spawn(nodeBin, [BODY], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    state.child = child
    startHeartbeat()

    let buf = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        if (!line.trim()) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        onMessage(msg)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => log(`body.stderr: ${String(d).slice(0, 300)}`))
    child.on('error', (e) => {
      log(`身体启动失败：${e?.message ?? e}`)
      state.child = null
    })
    child.on('exit', (code) => {
      log(`身体退出 code=${code}`)
      state.child = null
      state.connected = false
      heartbeatMiss = 0
      for (const [, p] of state.pending) p.reject(new Error('身体进程退出了'))
      state.pending.clear()
    })
    return child
  }

  function call(cmd, args = {}, timeoutMs = 60_000) {
    let child
    try {
      child = start()
    } catch (e) {
      return Promise.reject(e)
    }
    const id = ++state.seq
    return new Promise((resolve, reject) => {
      let opTimer = null
      let stallTimer = null
      const clearAll = () => {
        clearTimeout(opTimer)
        clearTimeout(stallTimer)
      }
      const entry = {
        // 评审复核点 1：排队期间**完全没有**执行计时器，收到 started 才起表
        onStarted: () => {
          clearTimeout(stallTimer)
          stallTimer = null
          opTimer = setTimeout(() => {
            state.pending.delete(id)
            // 超时不能只在父进程这边放弃：让子进程把 pathfinder 也停下，别继续走
            try {
              state.child?.stdin.write(`${JSON.stringify({ id: ++state.seq, cmd: 'cancel', args: {} })}\n`)
            } catch {
              /* 忽略 */
            }
            reject(new Error(`${cmd} 执行超时（${Math.round(timeoutMs / 1000)}s）`))
          }, timeoutMs)
        },
        resolve: (v) => {
          clearAll()
          resolve(v)
        },
        reject: (e) => {
          clearAll()
          reject(e)
        },
      }
      // 唯一的排队期计时器是「活体看门狗」：10 分钟还没轮到，说明子进程卡死了
      stallTimer = setTimeout(() => {
        state.pending.delete(id)
        reject(new Error(`${cmd} 10 分钟没轮到执行：子进程可能卡死（重启插件可恢复）`))
      }, 600_000)
      state.pending.set(id, entry)
      try {
        child.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`)
      } catch (e) {
        clearAll()
        state.pending.delete(id)
        reject(e)
      }
    })
  }

  const posText = (p) => (Array.isArray(p) ? `${p[0]}, ${p[1]}, ${p[2]}` : '位置未知')

  async function join(args = {}) {
    const r = await call(
      'join',
      {
        ...args,
        // 评审审出来的第 4 条：白名单只认 config，工具参数不能覆盖
        allowRemote: Boolean(config.allowRemote),
        ...(config.dataDir ? { firstsFile: path.join(config.dataDir, 'firsts.json') } : {}),
        ...(config.shotsDir ? { shotsDir: config.shotsDir } : {}),
        worldKey: config.worldKey || `${args.host ?? '127.0.0.1'}:${args.port ?? 25565}`,
      },
      45_000,
    )
    return {
      already: Boolean(r?.already),
      pos: r?.pos,
      world: r?.world,
      version: r?.version,
    }
  }

  /**
   * 读状态摘要。
   * peek=true 时只看不消费 journal —— 面板每 5 秒轮询一次，
   * 如果也 drain，模型那边 mc_state 的「自上次之后」就永远被 UI 偷走了。
   */
  async function observe(options = {}) {
    if (!state.connected) return '未连接（mc_join 进服）'
    const r = await call('state', {}, 10_000)
    const lines = [
      `在服 · ${posText(r.pos)} · 血 ${r.health}/20 · 饱食 ${r.food}/20 · ${r.world} · 在线 ${r.players.length} 人`,
    ]
    lines.push(r.inventory.length ? `背包：${r.inventory.slice(0, 14).join(' ')}${r.inventory.length > 14 ? ` …共 ${r.inventory.length} 种` : ''}` : '背包：空')
    lines.push(`已记 first：${r.firsts?.length ? r.firsts.join(', ') : '无'}${r.firstsFile ? `（${r.firstsFile}）` : '（未配置持久化文件）'}`)
    const drained = readJournal(state.journal, { peek: options.peek === true })
    if (drained.length) {
      lines.push('自上次之后：')
      for (const e of drained.slice(-8)) {
        if (e.type === 'chat') lines.push(`  · ${e.player}：${e.text}`)
        else if (e.type === 'damage') lines.push(`  · ${e.what}`)
        else if (e.type === 'death') lines.push('  · 死了')
        else if (e.type === 'first') lines.push(`  · ${e.what}`)
        else if (e.type === 'join') lines.push(`  · ${e.what}`)
        else if (e.type === 'leave') lines.push(`  · ${e.what}`)
      }
    } else {
      lines.push('自上次之后：没有新消息')
    }
    return lines.join('\n')
  }

  async function look(args = {}) {
    const r = await call('look', args, 20_000)
    if (!r.visible) return `半径 ${r.radius} 内没看到方块（或都埋着）`
    const lines = [`半径 ${r.radius} 内看得见的方块（埋着的不算）：`]
    for (const b of r.blocks.slice(0, Number(args?.limit) || 40)) lines.push(`- ${b.name}：${b.list.join(' / ')}`)
    return lines.join('\n')
  }

  async function map(args = {}) {
    const r = await call('map', args, 30_000)
    const head = `地形（每格 ${r.step} 方块，中心是你 ${r.pos.join(',')}，±${r.radius} 格，基准高度 ${r.base}）：`
    return [head, ...r.rows, r.legend].join('\n')
  }

  async function snapshot(args = {}) {
    const r = await call('snapshot', args, 60_000)
    return `现场图：${r.file}\n（${r.width}×${r.height} 像素，半径 ${r.radius} 格，中心 ${r.center.join(',')}）`
  }

  async function view(args = {}) {
    const r = await call('view', args, 30_000)
    if (!r.running) return '直播视图已关闭'
    return `助手的第一视角：${r.url}${r.reused ? '（已经在跑）' : ''}\n在浏览器打开就能看她走到哪、看向哪。`
  }

  async function walk(args = {}) {
    const timeout = Number(args.timeoutMs) || 60_000
    try {
      const r = await call('walk', args, timeout + 8_000)
      const d = Number(r.distance ?? 0)
      return d <= 1.5
        ? `到了 ${posText(r.pos)}`
        : `停在 ${posText(r.pos)}（离目标 ${r.distance} 格，没走到位）`
    } catch (e) {
      const msg = String(e?.message ?? e)
      // 评审复核点 5：关掉挖路后，站在树冠/坑里可能直接寻路失败——
      // 别让它看起来像「走不动」的怪故障，要说清是被地形困住、可以传 allowDig
      if (/Took to long|no path|did not arrive/i.test(msg)) {
        throw new Error(`${msg}（可能被地形困住：树冠、坑里或落差太大。可以传 allowDig:true 让它挖开脱困）`)
      }
      throw e
    }
  }

  async function mine(args = {}) {
    const r = await call('mine', args, 150_000)
    const head = r.dug
      ? `挖掉了 ${r.block} @ ${r.pos.join(',')}`
      : `没挖动 ${r.block} @ ${r.pos.join(',')}（方块还在：够不着或工具不对）`
    const tail = r.dug
      ? `${r.picked}${r.gained.length ? ` · 进包：${r.gained.join(' ')}` : ' · 方块没了但掉落没进包（可能没捡到）'}`
      : ''
    return `${head}${r.walked ? `（${r.walked}）` : ''}${tail}`
  }

  async function place(args = {}) {
    const r = await call('place', args, 30_000)
    return `放下了 ${r.placed} @ ${r.pos.join(',')}`
  }

  async function craft(args = {}) {
    const r = await call('craft', args, 60_000)
    return `合成 ${r.item}×${r.gained}（背包现在 ${r.total} 个${r.table ? '，用了工作台' : '，没用工作台'}）`
  }

  async function equip(args = {}) {
    const r = await call('equip', args, 20_000)
    return `换上了 ${r.item}（${r.dest}）`
  }

  async function eat() {
    const r = await call('eat', {}, 20_000)
    return r.ate ? `吃了 ${r.ate}，饱食 ${r.food}/20` : r.note
  }

  async function attack(args = {}) {
    const r = await call('attack', args, 20_000)
    return `打了 ${r.target}（剩 ${r.hp}）`
  }

  async function auto(args = {}) {
    const maxMin = Number(args?.watch?.maxMinutes) || 10
    const r = await call('auto', args, (maxMin + 2) * 60_000)
    const lines = [
      r.aborted
        ? `中断：${r.aborted}（完成 ${r.done}/${r.total} 步，${Math.round(r.ms / 1000)} 秒）`
        : `跑完 ${r.done}/${r.total} 步，用时 ${Math.round(r.ms / 1000)} 秒`,
      `看门狗：血量<${r.watch?.healthFloor ?? '?'}，${r.watch?.maxMinutes ?? '?'} 分钟`,
    ]
    for (const step of r.report ?? []) {
      lines.push(`  ${step.i}. ${step.do} ${step.ok ? '✓' : `✗ ${step.error ?? ''}`}（${step.ms}ms）`)
    }
    return lines.join('\n')
  }

  async function container(args = {}) {
    const r = await call('container', args, 45_000)
    if (r.mode === 'list') return r.items.length ? `箱子里：${r.items.join(' ')}` : '箱子是空的'
    return r.mode === 'take'
      ? `从箱子拿了 ${r.took}×${r.moved}（箱里还剩 ${r.inChest}，背包现在 ${r.inBag}）`
      : `放进箱子 ${r.put}×${r.moved}（箱里现在 ${r.inChest}，背包剩 ${r.inBag}）`
  }

  async function smelt(args = {}) {
    const r = await call('smelt', args, 300_000)
    return `烧好了：${r.out}（用 ${r.furnace}，投了 ${r.input}×${r.count}）`
  }

  async function sleepNow(args = {}) {
    const r = await call('sleep', args, 45_000)
    return r.sleeping ? `睡着了（${r.bed} @ ${r.pos.join(',')}）` : `躺下了但没睡过去（${r.bed}）`
  }

  async function fish() {
    const r = await call('fish', {}, 45_000)
    return `钓到：${r.caught}`
  }

  async function fight(args = {}) {
    const r = await call('fight', args, (Number(args.maxSeconds) || 30) * 1000 + 20_000)
    return `${r.stopped}（打了 ${r.hits} 下${r.target ? `，目标 ${r.target}` : ''}）`
  }

  async function build(args = {}) {
    // 手放很慢：按块给足时间；命令引擎很快
    const timeout = String(args.engine || 'hand') === 'command' ? 120_000 : 600_000
    const r = await call('build', args, timeout)
    const head =
      r.engine === 'command'
        ? `命令建：发 ${r.sent} 条 /setblock，抽查对 ${r.verified} 块（规划 ${r.planned}）`
        : `手放：成 ${r.placed}、跳过 ${r.skipped}、失败 ${r.failed}、未放 ${r.unplaced ?? 0}（规划 ${r.planned}）${r.msPerBlock ? `；${r.msPerBlock}ms/块` : ''}`
    const tail = [
      r.spot ? `autoSpot 原点 ${r.spot.x0},${r.spot.z0}（高差 ${r.spot.spread}，基准 y=${r.spot.base}）` : null,
      !r.spot && r.baseY != null ? `基准 y=${r.baseY}` : null,
      r.timing
        ? `分段（合 ${Object.values(r.timing).reduce((a, b) => a + b, 0)}ms）：装备 ${r.timing.equip} / 看 ${r.timing.look} / 发 ${r.timing.send} / 放 ${r.timing.place} / 等 ${r.timing.poll}`
        : null,
      r.floating ? `悬空 ${r.floating} 块（手放放不上去）` : null,
      r.shortage?.length ? `材料不够：${r.shortage.join('；')}` : null,
      r.note,
      r.firstErr ? `首个错误：${r.firstErr}` : null,
    ]
      .filter(Boolean)
      .join('；')
    return tail ? `${head}\n${tail}` : head
  }

  async function buildFile(args = {}) {
    const timeout = String(args.engine || 'command') === 'command' ? 180_000 : 900_000
    const r = await call('buildfile', args, timeout)
    const head =
      r.engine === 'command'
        ? `按图纸建：${r.source} ${r.size.join('×')} → 发 ${r.sent} 条（已有 ${r.already ?? 0} 块跳过），抽查对 ${r.verified} 块（总 ${r.total}）${r.propsTotal ? `；带属性 ${r.propsOk}/${r.propsTotal}` : ''}${r.tileTotal ? `；方块实体 ${r.tileDone}/${r.tileTotal}` : ''}${r.entTotal ? `；实体 ${r.entDone}/${r.entTotal}${r.entNbtOk ? `（NBT 核对通过 ${r.entNbtOk}）` : ''}` : ''}`
        : `按图纸手放：${r.source} → 成 ${r.placed}、跳过 ${r.skipped}、失败 ${r.failed}、未放 ${r.unplaced ?? 0}（总 ${r.total}）`
    const tail = [
      r.origin ? `原点 ${r.origin.join(',')}` : null,
      r.nextIndex != null ? `下一批 fromIndex=${r.nextIndex}` : null,
      r.floating ? `悬空 ${r.floating} 块（手放放不上去）` : null,
      r.shortage?.length ? `材料不够：${r.shortage.join('；')}` : null,
      r.note,
      r.firstErr ? `首个错误：${r.firstErr}` : null,
    ]
      .filter(Boolean)
      .join('；')
    return tail ? `${head}；${tail}` : head
  }

  async function room(args = {}) {
    const r = await call('room', args, 60_000)
    if (!r.dropped?.length) return `背包还有 ${r.empties} 个空位，够用（要 ${r.need}）`
    return `背包原来不够：丢了 ${r.dropped.join('、')}（丢在 ${r.at.join(',')} 脚下），现在空 ${r.empties} 位`
  }

  async function say(args = {}) {
    const r = await call('say', args, 10_000)
    return `说了：${r.text}`
  }

  async function leave() {
    if (!state.child) return '本来就没连着'
    const r = await call('leave', {}, 10_000)
    state.connected = false
    return r?.wasConnected ? '下线了（记得跑 mc_digest 把这次的事挑出来）' : '本来就没连着'
  }

  function dispose() {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
    const child = state.child
    // 先让它自己下线再杀：服务器那边就不会记一条 lost connection（评审的建议）
    try {
      if (child?.stdin?.writable) child.stdin.write(`${JSON.stringify({ id: ++state.seq, cmd: 'leave', args: {} })}\n`)
    } catch {
      /* 忽略 */
    }
    setTimeout(() => {
      try {
        child?.kill()
      } catch {
        /* 忽略 */
      }
    }, 250)
    state.child = null
  }

  return {
    state,
    ownerNames,
    join,
    observe,
    look,
    map,
    snapshot,
    view,
    walk,
    mine,
    place,
    craft,
    equip,
    eat,
    attack,
    auto,
    container,
    smelt,
    sleep: sleepNow,
    fish,
    fight,
    build,
    buildFile,
    room,
    say,
    leave,
    dispose,
  }
}

/**
 * 从 journal 读数：peek 只取快照，drain 消费。
 * 抽成顶层导出是为了能单独测「peek 不推进游标」——
 * observe() 本身要连上 bot 才能跑，单元测试造不出那个条件。
 */
export function readJournal(journal, { peek = false, limit = 8 } = {}) {
  if (!Array.isArray(journal)) return []
  const items = peek ? journal.slice(-limit) : journal.splice(0)
  return items.slice(-limit)
}
