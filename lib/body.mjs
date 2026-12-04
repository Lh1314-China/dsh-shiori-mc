/**
 * 身体子进程（纯 node 跑，不进 DSH 进程）。
 *
 * 为什么单独一个进程：
 *  - mineflayer 是 CJS，在 DSH 宿主进程里 require 会拿到空壳（keys: []）；
 *  - 它崩了、卡了、吃了 CPU，都不该拖死 DSH 本体。
 *
 * 协议：stdin 收 NDJSON 命令 {id, cmd, args}，stdout 回 {id, ok, result|error}，
 * 以及主动事件 {ev: {...}}。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import dns from 'node:dns/promises'
import { startLocalViewer } from './viewer-local.mjs'

const requireCjs = createRequire(import.meta.url)
const mineflayer = requireCjs('mineflayer')
const pf = requireCjs('mineflayer-pathfinder')
const Vec3 = requireCjs('vec3')

const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`)
const emit = (ev) => out({ ev: { ts: new Date().toISOString(), ...ev } })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let bot = null
let movements = null
let manualQuit = false
let viewerServer = null
// 「第一次」必须落盘：子进程重开就忘了，会把同一个 first 记第二遍
const firsts = new Set()
let firstsFile = null
let lastHealth = null
let queue = Promise.resolve()

// firsts 的 key 带上存档标识：世界重建后不能把「第一次」全重记一遍
let worldKey = 'default'
let shotsDir = null

function loadFirsts(file) {
  if (!file) return
  firstsFile = file
  try {
    const arr = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const n of arr) firsts.add(n)
  } catch {
    /* 没有就算了 */
  }
}

function rememberFirst(name) {
  firsts.add(name)
  if (!firstsFile) return
  try {
    fs.writeFileSync(firstsFile, JSON.stringify([...firsts], null, 2), 'utf8')
  } catch {
    /* 写不了就只在内存里 */
  }
}

const posArr = () => {
  const p = bot?.entity?.position
  return p ? [Math.round(p.x), Math.round(p.y), Math.round(p.z)] : null
}
const dim = () => bot?.game?.dimension ?? 'unknown'
const need = () => {
  if (!bot || !bot.entity) throw new Error('还没进服：先 mc_join')
  return bot
}

function inventoryCounts() {
  const m = new Map()
  for (const i of bot.inventory.items()) m.set(i.name, (m.get(i.name) ?? 0) + i.count)
  return m
}

// ── 现场图：俯视 PNG（纯 JS，不依赖 canvas 原生模块）───────────
function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((h * 6) % 2) - 1))
  const m = l - c / 2
  const seg = Math.floor(h * 6) % 6
  const [r, g, b] = [
    [c, x, 0],
    [x, c, 0],
    [0, c, x],
    [0, x, c],
    [x, 0, c],
    [c, 0, x],
  ][seg]
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)]
}

function colorFor(name) {
  const n = String(name)
  if (n.includes('water')) return [42, 111, 176]
  if (n.includes('grass')) return [124, 176, 76]
  if (n.includes('dirt')) return [150, 104, 68]
  if (n.includes('sand')) return [224, 214, 168]
  if (n.includes('log') || n.includes('wood')) return [116, 78, 48]
  if (n.includes('leaves')) return [38, 92, 44]
  if (n.includes('stone')) return [150, 150, 150]
  if (n.includes('snow') || n.includes('ice')) return [238, 242, 245]
  if (n.includes('gravel')) return [125, 122, 117]
  // 兜底：按方块名哈希出一个稳定颜色，至少同类同色
  let h = 0
  for (const ch of n) h = (h * 31 + ch.charCodeAt(0)) % 360
  return hslToRgb(h / 360, 0.35, 0.45)
}

function snapshot(args = {}) {
  const b = need()
  if (!shotsDir) throw new Error('没有配置现场图目录（进服时要带 shotsDir）')
  const { PNG } = requireCjs('pngjs')
  const radius = Math.max(8, Math.min(48, Number(args.radius) || 24))
  const scale = 4
  const side = radius * 2 + 1
  const png = new PNG({ width: side * scale, height: side * scale })
  const base = Math.round(b.entity.position.y)
  const cx = Math.round(b.entity.position.x)
  const cz = Math.round(b.entity.position.z)

  const tops = new Array(side * side).fill(null)
  let maxH = base
  let minH = base
  for (let iz = 0; iz < side; iz++) {
    for (let ix = 0; ix < side; ix++) {
      const x = cx - radius + ix
      const z = cz - radius + iz
      for (let y = base + 16; y >= base - 24; y--) {
        const blk = b.blockAt(new Vec3(x, y, z))
        if (!blk) continue
        if (blk.boundingBox === 'empty' || ['air', 'cave_air', 'void_air'].includes(blk.name)) continue
        tops[iz * side + ix] = { y, name: blk.name }
        if (y > maxH) maxH = y
        if (y < minH) minH = y
        break
      }
    }
  }

  for (let iz = 0; iz < side; iz++) {
    for (let ix = 0; ix < side; ix++) {
      const top = tops[iz * side + ix]
      let [r, g, bl] = top ? colorFor(top.name) : [18, 22, 28]
      if (top) {
        const t = maxH === minH ? 0.5 : (top.y - minH) / (maxH - minH)
        // 起伏明暗：西/北邻居比自己低就压暗，比自己高就提亮，画面才有立体感
        const leftTop = ix > 0 ? tops[iz * side + ix - 1] : null
        const upTop = iz > 0 ? tops[(iz - 1) * side + ix] : null
        const dLeft = leftTop ? top.y - leftTop.y : 0
        const dUp = upTop ? top.y - upTop.y : 0
        const relief = 1 + Math.max(-0.4, Math.min(0.4, (dLeft + dUp) * 0.09))
        const k = (0.55 + t * 0.5) * relief
        r = Math.min(255, Math.round(r * k))
        g = Math.min(255, Math.round(g * k))
        bl = Math.min(255, Math.round(bl * k))
      }
      for (let py = 0; py < scale; py++) {
        for (let px = 0; px < scale; px++) {
          const idx = ((iz * scale + py) * png.width + (ix * scale + px)) * 4
          png.data[idx] = r
          png.data[idx + 1] = g
          png.data[idx + 2] = bl
          png.data[idx + 3] = 255
        }
      }
    }
  }

  // 中心红点 = 助手站的位置
  const mid = radius * scale
  for (let py = -4; py <= 4; py++) {
    for (let px = -4; px <= 4; px++) {
      if (Math.abs(px) + Math.abs(py) > 5) continue
      const X = mid + px
      const Y = mid + py
      if (X < 0 || Y < 0 || X >= png.width || Y >= png.height) continue
      const idx = (Y * png.width + X) * 4
      png.data[idx] = 240
      png.data[idx + 1] = 60
      png.data[idx + 2] = 60
      png.data[idx + 3] = 255
    }
  }

  fs.mkdirSync(shotsDir, { recursive: true })
  const name = `snap-${Date.now()}.png`
  const file = path.join(shotsDir, name)
  fs.writeFileSync(file, PNG.sync.write(png))
  return { file, name, width: png.width, height: png.height, radius, center: [cx, base, cz] }
}

/** 给事件配一张现场图；失败不影响主流程 */
function shoot(radius = 24) {
  try {
    return `shots/${snapshot({ radius }).name}`
  } catch {
    return undefined
  }
}

// ── live view：本地只绑 127.0.0.1 的第一视角网页 ──
// 2026-12-04 修：原来用 prismarine-viewer 的 mineflayer 入口，它 http.listen(port)
// 不传 host，会绑 0.0.0.0；而且入口函数没有返回值，viewerServer 恒为 null，
// 导致 stop 永远关不掉、复用永远不生效。现在换成本地实现（lib/viewer-local.mjs）。
async function view(args = {}) {
  const b = need()
  if (args.stop) {
    try {
      viewerServer?.close?.()
    } catch {
      /* 已经关了 */
    }
    viewerServer = null
    return { running: false }
  }
  const port = Number(args.port) || 3007
  if (viewerServer) return { running: true, url: viewerServer.url || `http://127.0.0.1:${port}`, reused: true }
  const firstPerson = args.firstPerson !== false
  const handle = await startLocalViewer(b, {
    port,
    firstPerson,
    viewDistance: Number(args.viewDistance) || 6,
  })
  viewerServer = handle
  return { running: true, url: handle.url, firstPerson, listen: '127.0.0.1' }
}

// 安全阀：默认只允许本机 / 局域网。连公网要在插件 config 里开 allowRemote（工具参数无效）。
// 规范化：去方括号、小写；IPv4-mapped IPv6（::ffff:127.0.0.1）剥成 IPv4 再判
const normalizeHost = (raw) => String(raw ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '')
const isPrivateV4 = (h) => /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)

const isPrivateHost = (raw) => {
  const h = normalizeHost(raw)
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true
  const v4 = h.startsWith('::ffff:') ? h.slice(7) : h
  if (isPrivateV4(v4)) return true
  return /\.local$/.test(h) || /\.lan$/.test(h)
}

const isLiteralIp = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':')

async function assertHostAllowed(host, args) {
  if (args.allowRemote) return
  const h = normalizeHost(host)
  if (isPrivateHost(h)) return
  if (isLiteralIp(h)) {
    throw new Error(`拒绝连 ${host}：默认只允许本机/局域网。要连外部，请在插件 config 里打开 allowRemote（工具参数无效）`)
  }
  // 域名：字面白名单挡不住 example.com → 公网 IP，所以解析后再判一次
  let addrs = []
  try {
    addrs = await dns.lookup(h, { all: true })
  } catch (e) {
    throw new Error(`解析不了 ${h}（${e?.code ?? e?.message ?? e}）；默认只允许本机/局域网`)
  }
  const allPublic = addrs.length > 0 && addrs.every((a) => !isPrivateHost(a.address))
  if (allPublic) {
    throw new Error(
      `拒绝连 ${host}：解析到公网地址 ${addrs[0].address}，默认只允许本机/局域网。要连外部，请在插件 config 里打开 allowRemote（工具参数无效）`,
    )
  }
}

async function join(args = {}) {
  if (bot?.entity) return { already: true, pos: posArr(), world: dim(), version: bot.version }
  manualQuit = false
  const host = String(args.host ?? '127.0.0.1')
  await assertHostAllowed(host, args)
  if (args.firstsFile) loadFirsts(String(args.firstsFile))
  if (args.shotsDir) shotsDir = String(args.shotsDir)
  worldKey = String(args.worldKey ?? `${host}:${Number(args.port ?? 25565)}`)
  const options = {
    host,
    port: Number(args.port ?? 25565),
    username: args.username ?? 'Shiori',
    auth: 'offline',
    ...(args.version ? { version: args.version } : {}),
  }
  bot = mineflayer.createBot(options)

  bot.on('chat', (user, message) => {
    if (!bot.username || user === bot.username) return
    emit({ type: 'chat', player: user, text: message, what: `${user} 说：${message}`, world: dim(), pos: posArr() })
  })
  bot.on('death', () => {
    if (autoState) autoState.aborted = '看门狗：死了'
    emit({ type: 'death', what: '死了', world: dim(), pos: posArr() })
  })
  bot.on('health', () => {
    const prev = lastHealth
    lastHealth = bot.health
    if (typeof prev === 'number' && typeof bot.health === 'number' && bot.health < prev - 0.5) {
      emit({ type: 'damage', what: `受伤 −${Math.round((prev - bot.health) * 10) / 10}`, world: dim(), pos: posArr() })
    }
  })
  // 断线/被踢后必须清掉 bot 引用，否则下一次 join 会以为「已经在服里」
  bot.on('kicked', (r) => {
    emit({ type: 'leave', what: `被踢：${typeof r === 'string' ? r : JSON.stringify(r)}` })
    bot = null
  })
  bot.on('end', () => {
    // 自己 mc_leave 时已经发过一条 leave 了，这里别再补第二条
    if (!manualQuit) emit({ type: 'leave', what: '连接结束' })
    manualQuit = false
    bot = null
  })

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('30 秒内没进服（服务器没开／端口不对／版本不匹配？）')), 30_000)
    const done = (fn, v) => {
      clearTimeout(timer)
      fn(v)
    }
    bot.once('spawn', () => done(resolve))
    bot.once('error', (e) => done(reject, new Error(`连不上：${e?.message ?? e}`)))
    bot.once('kicked', (r) => done(reject, new Error(`被踢：${typeof r === 'string' ? r : JSON.stringify(r)}`)))
  })

  bot.loadPlugin(pf.pathfinder)
  movements = new pf.Movements(bot)
  // 默认不挖路（评审审出来的第 3 条）：寻路挖穿的是用户的建筑，不可逆。
  // 需要从树冠/坑里出来时，由 mc_walk {allowDig:true} 或 mc_mine 临时打开，走完恢复。
  movements.canDig = false
  movements.thinkTimeout = 15_000
  movements.tickTimeout = 60
  bot.pathfinder.setMovements(movements)
  lastHealth = bot.health
  // 第一次进一个存档值一条（评审的建议：不必全留 join，但 world-first 要有）
  const worldMark = `${worldKey}::__world__`
  if (!firsts.has(worldMark)) {
    rememberFirst(worldMark)
    emit({ type: 'milestone', what: `第一次进这个存档（${worldKey}）`, world: dim(), pos: posArr(), shot: shoot(24) })
  }
  emit({ type: 'join', what: `进服 ${options.host}:${options.port}`, world: dim(), pos: posArr() })
  return { pos: posArr(), world: dim(), version: bot.version }
}

function state() {
  const b = need()
  const players = Object.values(b.players ?? {})
    .map((x) => x.username)
    .filter(Boolean)
  return {
    pos: posArr(),
    health: Math.round(b.health ?? 0),
    food: Math.round(b.food ?? 0),
    world: dim(),
    players,
    nickname: b.username,
    inventory: b.inventory.items().map((i) => `${i.name}×${i.count}`),
    firsts: [...firsts],
    firstsFile: firstsFile ? path.basename(firstsFile) : null,
  }
}

const HIDDEN = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
]

function isExposed(b, pos) {
  for (const [dx, dy, dz] of HIDDEN) {
    const n = b.blockAt(pos.offset(dx, dy, dz))
    if (!n || n.boundingBox === 'empty') return true
  }
  return false
}

function look(args = {}) {
  const b = need()
  const r = Math.max(4, Math.min(64, Number(args.radius) || 24))
  const want = Array.isArray(args.names) ? args.names.filter(Boolean) : []
  const ids = want.map((n) => b.registry?.blocksByName?.[n]?.id).filter((n) => Number.isInteger(n))
  if (want.length && !ids.length) throw new Error(`这些方块名不认识：${want.join(', ')}`)
  const found = b.findBlocks({ matching: ids.length ? ids : () => true, maxDistance: r, count: 4000 })
  const seen = new Map()
  for (const pos of found) {
    if (!isExposed(b, pos)) continue
    const blk = b.blockAt(pos)
    if (!blk || blk.boundingBox === 'empty' || ['air', 'cave_air', 'void_air'].includes(blk.name)) continue
    if (!seen.has(blk.name)) seen.set(blk.name, [])
    if (seen.get(blk.name).length < 8) seen.get(blk.name).push(`${Math.round(pos.x)},${Math.round(pos.y)},${Math.round(pos.z)}`)
  }
  return { radius: r, blocks: [...seen.entries()].map(([name, list]) => ({ name, list })), visible: seen.size > 0 }
}

/** L2：ASCII 地形图。以自己为中心做高度投影，用来辨方向、找坡找水，比逐块看省 token。 */
function map(args = {}) {
  const b = need()
  const radius = Math.max(6, Math.min(48, Number(args.radius) || 16))
  const step = Math.max(1, Math.min(6, Number(args.step) || 2))
  const base = Math.round(b.entity.position.y)
  const rowCount = Math.floor((radius * 2) / step) + 1
  const rows = []
  for (let i = 0; i < rowCount; i++) {
    const dz = -radius + i * step
    let row = ''
    for (let j = 0; j < rowCount; j++) {
      const dx = -radius + j * step
      const x = Math.round(b.entity.position.x) + dx
      const z = Math.round(b.entity.position.z) + dz
      let h = null
      let wet = false
      for (let y = base + 12; y >= base - 12; y--) {
        const blk = b.blockAt(new Vec3(x, y, z))
        if (!blk) continue
        if (blk.boundingBox === 'empty' || ['air', 'cave_air', 'void_air'].includes(blk.name)) continue
        h = y
        wet = blk.name.includes('water')
        break
      }
      if (dx === 0 && dz === 0) row += '@'
      else if (h === null) row += '?'
      else if (wet) row += '~'
      else {
        const d = h - base
        row += d >= 4 ? '^' : d >= 1 ? '+' : d >= -2 ? '=' : d >= -6 ? '-' : 'v'
      }
    }
    rows.push(row)
  }
  return {
    radius,
    step,
    base,
    pos: posArr(),
    rows,
    legend: '@ 你 · = 同高 · + 略高 · ^ 高很多 · - 略低 · v 低很多 · ~ 水 · ? 超出扫描高度',
  }
}

async function walkTo(x, y, z, timeoutMs = 60_000, opts = {}) {
  const b = need()
  const saved = b.heldItem?.name
  const prevDig = movements?.canDig
  // 只有显式允许时才挖路；默认走不过去就老实报错
  if (movements) movements.canDig = Boolean(opts.allowDig)
  let timer
  try {
    await Promise.race([
      b.pathfinder.goto(new pf.goals.GoalNear(Math.round(x), Math.round(y), Math.round(z), 1)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`走了 ${Math.round(timeoutMs / 1000)} 秒没到`)), timeoutMs)
      }),
    ])
    return posArr()
  } catch (e) {
    try {
      b.pathfinder.stop()
      b.pathfinder.setGoal(null)
    } catch {
      /* 忽略 */
    }
    throw e
  } finally {
    clearTimeout(timer)
    if (movements) movements.canDig = prevDig
    if (saved) {
      try {
        const item = b.inventory.items().find((i) => i.name === saved)
        if (item) await b.equip(item, 'hand')
      } catch {
        /* 恢复不了就算了 */
      }
    }
  }
}

async function walk(args = {}) {
  const { x, y, z } = args
  if ([x, y, z].some((n) => typeof n !== 'number' || Number.isNaN(n))) throw new Error('需要 x / y / z 三个数字')
  const p = await walkTo(x, y, z, Number(args.timeoutMs) || 60_000, { allowDig: Boolean(args.allowDig) })
  // 别笼统说「到了」：GoalNear 允许半径，停点可能还差一两格
  const dist = Math.round(Math.hypot(p[0] - Math.round(x), p[1] - Math.round(y), p[2] - Math.round(z)) * 10) / 10
  return { pos: p, distance: dist, target: [Math.round(x), Math.round(y), Math.round(z)] }
}

async function mine(args = {}) {
  const b = need()
  const target = new Vec3(Math.round(args.x), Math.round(args.y), Math.round(args.z))
  const block = b.blockAt(target)
  if (!block || block.boundingBox === 'empty') throw new Error(`那里没有方块：${target.x}, ${target.y}, ${target.z}`)
  if (!block.diggable) throw new Error(`${block.name} 挖不动`)

  let walked = ''
  try {
    await walkTo(target.x, target.y, target.z, 40_000, { allowDig: true })
  } catch (e) {
    walked = `没走到跟前（${e?.message ?? e}），就地试挖`
  }

  // 玩家手只有 4.5 格。不拦这一下的话，远处方块会得到「挖掉了」这种暧昧结果，
  // 分不清是真挖到了还是客户端预测/区块未加载。宁可明确拒绝。
  const reach = b.entity.position.distanceTo(target.offset(0.5, 0.5, 0.5))
  if (reach > 4.6) {
    throw new Error(`太远：离 ${block.name} 还有 ${reach.toFixed(1)} 格，够不着（手只有 4.5 格）。先 mc_walk 到它旁边再挖`)
  }

  const before = inventoryCounts()
  await b.dig(block)
  await sleep(600)

  // 挖完要核对「方块真的没了」。够不着或工具不对时 dig 不报错，只会原地啥也没发生。
  const left = b.blockAt(target)
  const dug = !left || left.boundingBox === 'empty' || ['air', 'cave_air', 'void_air'].includes(left.name)

  let picked = ''
  try {
    const drops = Object.values(b.entities)
      .filter((e) => e.name === 'item' && e.position.distanceTo(target) < 6)
      .sort((p, q) => p.position.distanceTo(target) - q.position.distanceTo(target))
    if (drops.length) {
      try {
        await walkTo(drops[0].position.x, drops[0].position.y, drops[0].position.z, 15_000, { allowDig: true })
        picked = '，并走过去捡了掉落'
      } catch {
        picked = '，掉落还在原地（没走到）'
      }
    }
  } catch {
    /* 掉落检测失败不影响主流程 */
  }

  const after = inventoryCounts()
  const gained = []
  for (const [name, n] of after) {
    const d = n - (before.get(name) ?? 0)
    if (d > 0) gained.push(`${name}×${d}`)
  }
  for (const g of gained) {
    const bare = g.split('×')[0]
    const key = `${worldKey}::${bare}`
    // 兼容旧 firsts.json：没带存档前缀的老 key 也认，免得重记
    if (!firsts.has(key) && !firsts.has(bare)) {
      rememberFirst(key)
      emit({ type: 'first', what: `第一次拿到 ${bare}`, world: dim(), pos: [target.x, target.y, target.z], shot: shoot(16) })
    }
  }
  return { block: block.name, pos: [target.x, target.y, target.z], dug, walked, picked, gained }
}

/** 放方块：目标格必须是空的，且要靠着一个实心面；放完核对真的出现了 */
async function place(args = {}) {
  const b = need()
  const { x, y, z, item, note } = args
  if ([x, y, z].some((n) => typeof n !== 'number' || Number.isNaN(n))) throw new Error('需要 x / y / z 三个数字')
  const target = new Vec3(Math.round(x), Math.round(y), Math.round(z))
  // ⚠️ 不能用 boundingBox === 'empty' 判空：树苗、花、火把这些「不实心」的方块碰撞箱也是空的，
  // 之前就是因此把已经种下的白桦苗当成空地，服务器回一句 "the block is still birch_sapling"。
  const isAir = (blk) => !blk || ['air', 'cave_air', 'void_air'].includes(blk.name)
  const cur = b.blockAt(target)
  if (!isAir(cur)) throw new Error(`那里已经有方块：${cur.name}`)

  const timing = { equip: 0, look: 0, send: 0, place: 0, poll: 0 }
  if (item) {
    const t0 = Date.now()
    const it = b.inventory.items().find((i) => i.name === item)
    if (!it) throw new Error(`背包里没有 ${item}（现有：${b.inventory.items().map((i) => i.name).join(', ') || '空'}）`)
    // 手里已经是它就别再装备一次——批量放同一种方块时这步最费时
    if (b.heldItem?.name !== item) await b.equip(it, 'hand')
    timing.equip = Date.now() - t0
  }
  if (!b.heldItem) throw new Error('手上没东西：传 item，或先去挖点方块')

  // 床是「头/脚」两格整体：普通单格放置会被服务器拒绝，这里走专门的路
  if (item && /_bed$/.test(item)) {
    const yaw = (((b.entity.yaw * 180) / Math.PI) % 360 + 360) % 360
    const dir =
      yaw >= 315 || yaw < 45
        ? new Vec3(0, 0, 1)
        : yaw < 135
          ? new Vec3(-1, 0, 0)
          : yaw < 225
            ? new Vec3(0, 0, -1)
            : new Vec3(1, 0, 0)
    const head = target.plus(dir)
    if (!isAir(b.blockAt(head))) throw new Error(`床要两格空位，${head.toString()} 被占了（换个方向站）`)
    const under = b.blockAt(target.offset(0, -1, 0))
    if (!under || under.boundingBox === 'empty') throw new Error('床下面要有实心方块')
    // 关键：面朝上时 _genericPlace 算出来的 cursorY 是 16（越界），服务器会拒；用 delta 给合法光标
    await b._genericPlace(under, new Vec3(0, 1, 0), {
      forceLook: 'ignore',
      swingArm: 'right',
      delta: new Vec3(0.5, 0.5, 0.5),
    })
    for (let i = 0; i < 10; i++) {
      const a = b.blockAt(target)
      if (a && /_bed$/.test(a.name)) {
        return { placed: a.name, pos: [target.x, target.y, target.z], bed: true, head: [head.x, head.y, head.z] }
      }
      await sleep(60)
    }
    // 快路径被拒：退回官方 placeBlock（它会 await 转头 + 等 ack），再给一次机会
    try {
      await b.lookAt(under.position.offset(0.5, 1.0, 0.5))
      await b.placeBlock(under, new Vec3(0, 1, 0))
      await sleep(300)
      const a2 = b.blockAt(target)
      if (a2 && /_bed$/.test(a2.name)) {
        return { placed: a2.name, pos: [target.x, target.y, target.z], bed: true, head: [head.x, head.y, head.z], fallback: true }
      }
    } catch (e) {
      throw new Error(`床放不上去（官方路径也拒了：${e?.message ?? e}）`)
    }
    throw new Error('床放不上去（服务器拒绝了：两格空位/地面高度都要对）')
  }

  // 先试「往下面那块上放」（做地板/墙最稳），再横向，最后往上传——顺序影响成功率
  const faces = [
    [0, -1, 0],
    [0, 1, 0],
    [0, 0, 1],
    [0, 0, -1],
    [1, 0, 0],
    [-1, 0, 0],
  ]
  let lastErr = null
  for (const [dx, dy, dz] of faces) {
    const ref = b.blockAt(target.offset(-dx, -dy, -dz))
    if (!ref || ref.boundingBox === 'empty') continue
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        // 快路径：直接发 placement 包（forceLook:'ignore' 跳过 await lookAt），自己轮询到方块出现。
        // mineflayer 的 placeBlock 会 await 转头 + 等服务器 ack，单块约 360ms；这条路能省掉大头。
        if (args.fast && typeof b._genericPlace === 'function') {
          const ts = Date.now()
          await b._genericPlace(ref, new Vec3(dx, dy, dz), { forceLook: 'ignore', swingArm: 'right' })
          timing.send = (timing.send ?? 0) + (Date.now() - ts)
          const tw = Date.now()
          let after = null
          for (let i = 0; i < 16; i++) {
            after = b.blockAt(target)
            if (!isAir(after)) break
            await sleep(50)
          }
          timing.poll = (timing.poll ?? 0) + (Date.now() - tw)
          if (!isAir(after)) {
            if (note) emit({ type: 'build', what: String(note), world: dim(), pos: [target.x, target.y, target.z], shot: shoot(12) })
            return { placed: after.name, pos: [target.x, target.y, target.z], timing, fastPath: true }
          }
          // 快路径没放上：落到下面带 lookAt 的老路径再试
        }
        // 先看向要依附的那个面：不看它，服务器会当「这只手没在操作这个方块」而拒绝
        if (!args.fast) {
          const tl = Date.now()
          await b.lookAt(ref.position.offset(0.5, 0.5, 0.5))
          timing.look = Date.now() - tl
        }
        const tp = Date.now()
        await b.placeBlock(ref, new Vec3(dx, dy, dz))
        timing.place = Date.now() - tp
        // 轮询到真的出现为止（最多 ~300ms）：固定 sleep 太慢，批量放的时候差别很大
        const tw = Date.now()
        let after = null
        for (let i = 0; i < 6; i++) {
          after = b.blockAt(target)
          if (isAir(after)) await sleep(50)
          else break
        }
        timing.poll = Date.now() - tw
        if (!isAir(after)) {
          if (note) emit({ type: 'build', what: String(note), world: dim(), pos: [target.x, target.y, target.z], shot: shoot(12) })
          return { placed: after.name, pos: [target.x, target.y, target.z], timing }
        }
      } catch (e) {
        lastErr = e?.message ?? String(e)
        await sleep(120)
      }
    }
  }
  throw new Error(`放不下：${lastErr ?? '旁边没有可依附的方块'}`)
}

/** 合成：用背包材料做东西；3x3 配方需要身边 6 格内有工作台。做完核对数量真的变了 */
async function craft(args = {}) {
  const b = need()
  const name = String(args.item ?? '')
  const count = Math.max(1, Math.min(64, Number(args.count) || 1))
  // ⚠️ 必须用 bot 自己的 registry：另装的 minecraft-data 版本可能不同，物品 id 会对不上，
  //    结果就是「明明有 12 块木板却说没材料」。
  const info = b.registry?.itemsByName?.[name]
  if (!info) throw new Error(`不认识的物品：${name}`)
  // 找 24 格内的工作台：3x3 配方要站到它旁边，所以宁可远一点也要找到它。
  const table = nearestBlock(b, ['crafting_table'], 24)
  if (!table) {
    const tid = b.registry?.blocksByName?.crafting_table?.id
    const near = Number.isInteger(tid) ? b.findBlocks({ matching: [tid], maxDistance: 24, count: 5 }).length : -1
    console.error(`craft 找不到工作台：tableId=${tid} 24 格内 ${near} 个`)
  }
  const before = inventoryCounts().get(name) ?? 0
  const recipes = b.recipesFor(info.id, null, 1, table)
  if (!recipes.length) {
    throw new Error(
      table
        ? `合成 ${name} 没有可用配方：材料不够（或需要别的工作台/熔炉）`
        : `合不了 ${name}：身边 6 格内没有工作台，或材料不够（2x2 的木板/木棍不需要工作台）`,
    )
  }
  // ⚠️ bot.craft 会「静默空转」：窗口事务偶尔丢、promise 却正常 resolve（Ruqii 那份 README 记过）。
  // 而且 3x3 配方必须站在工作台旁边（隔两格它就够不着、还不报错），所以：先走近 → 看向它 → 最多试 3 次。
  if (table) {
    const dist = b.entity.position.distanceTo(table.position.offset(0.5, 0.5, 0.5))
    if (dist > 3.2) {
      try {
        await walkTo(table.position.x, table.position.y + 1, table.position.z, 15_000, { allowDig: true })
      } catch {
        /* 走不过去就还是原地试，失败会如实报 */
      }
    }
  }
  let lastErr = null
  let after = before
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      if (table) await b.lookAt(table.position.offset(0.5, 0.5, 0.5))
      await b.craft(recipes[0], count, table)
    } catch (e) {
      lastErr = e?.message ?? String(e)
    }
    await sleep(400)
    after = inventoryCounts().get(name) ?? 0
    if (after > before) return { item: name, gained: after - before, total: after, table: Boolean(table), attempts: attempt }
  }
  throw new Error(`合成没成功（试了 3 次）：${name} 数量还是 ${after}${lastErr ? `；最后一次报错：${lastErr}` : ''}`)
}

/** 换装备：hand / head / torso / legs / feet / off-hand */
async function equip(args = {}) {
  const b = need()
  const name = String(args.item ?? '')
  const dest = String(args.dest ?? 'hand')
  const it = b.inventory.items().find((i) => i.name === name)
  if (!it) throw new Error(`背包里没有 ${name}（现有：${b.inventory.items().map((i) => i.name).join(', ') || '空'}）`)
  await b.equip(it, dest)
  return { item: name, dest }
}

/** 吃东西：饿了自己吃，不饿会说清楚 */
async function eat() {
  const b = need()
  if (b.food >= 20) return { ate: null, note: '不饿（饱食 20/20）' }
  const foodItem = b.inventory.items().find((i) => b.registry?.foodsByName?.[i.name])
  if (!foodItem) throw new Error('背包里没有能吃的东西')
  await b.equip(foodItem, 'hand')
  await b.consume()
  return { ate: foodItem.name, food: b.food }
}

/** 打架：打最近的实体；够不着会先告诉你，不硬来 */
async function attack(args = {}) {
  const b = need()
  const name = String(args.target ?? '')
  const filter = name ? (e) => e.name === name : (e) => e.type === 'mob' || e.type === 'player'
  const target = b.nearestEntity(filter)
  if (!target) throw new Error(name ? `附近没有 ${name}` : '附近没有可打的实体')
  const dist = b.entity.position.distanceTo(target.position)
  if (dist > 3.5) throw new Error(`最近的 ${target.name} 在 ${dist.toFixed(1)} 格外，够不着（先 mc_walk 过去）`)
  await b.attack(target)
  return { target: target.name, hp: target.health ?? '未知' }
}

/** 自动模式：按步骤串行跑，带看门狗（血量/超时/死亡/被取消都会中止） */
let autoState = null

async function runStep(s = {}) {
  switch (s.do) {
    case 'walk':
      return walk(s)
    case 'mine':
      return mine(s)
    case 'place':
      return place(s)
    case 'craft':
      return craft(s)
    case 'equip':
      return equip(s)
    case 'eat':
      return eat()
    case 'attack':
      return attack(s)
    case 'container':
      return container(s)
    case 'smelt':
      return smelt(s)
    case 'sleep':
      return sleepNow(s)
    case 'fish':
      return fish()
    case 'fight':
      return fight(s)
    case 'build':
      return build(s)
    case 'buildfile':
      return buildFile(s)
    case 'room':
      return makeRoom(s)
    case 'say':
      return say(s)
    case 'wait':
      await sleep(Math.max(0, Math.min(60000, Number(s.ms) || 1000)))
      return { waited: Number(s.ms) || 1000 }
    default:
      throw new Error(`不认识的步骤：${s.do}（支持 walk/mine/place/craft/equip/eat/attack/say/wait）`)
  }
}

async function auto(args = {}) {
  const b = need()
  const steps = Array.isArray(args.steps) ? args.steps : []
  if (!steps.length) throw new Error('steps 是空的：给一串 {do:…} 步骤')
  const watch = { healthFloor: 6, maxMinutes: 10, ...(args.watch ?? {}) }
  const stopOnError = args.stopOnError !== false
  const started = Date.now()
  const report = []
  let aborted = null
  // ⚠️ 用局部 state：之前只在「步骤之间」看 autoState，长步骤（比如 60 秒的 walk）根本拦不住，
  //    结果看门狗明明触发了、步骤还是全跑完，报告却写「跑完」——这是会骗人的。
  const state = { aborted: null }
  autoState = state

  const trip = (reason) => {
    if (!state.aborted) state.aborted = reason
    try {
      b.pathfinder?.stop()
      b.pathfinder?.setGoal(null)
    } catch {
      /* 忽略 */
    }
  }

  const timer = setInterval(() => {
    if (typeof b.health === 'number' && b.health < Number(watch.healthFloor)) {
      trip(`看门狗：血量 ${b.health} 低于 ${watch.healthFloor}`)
    }
    if ((Date.now() - started) / 60000 > Number(watch.maxMinutes)) {
      trip(`看门狗：超过 ${watch.maxMinutes} 分钟`)
    }
  }, 1000)

  try {
    for (let i = 0; i < steps.length; i++) {
      if (state.aborted) break
      const t0 = Date.now()
      try {
        const r = await runStep(steps[i])
        report.push({ i: i + 1, do: steps[i]?.do, ok: true, ms: Date.now() - t0, result: r })
      } catch (e) {
        report.push({ i: i + 1, do: steps[i]?.do, ok: false, ms: Date.now() - t0, error: String(e?.message ?? e) })
        if (stopOnError) {
          aborted = `第 ${i + 1} 步失败：${e?.message ?? e}`
          break
        }
      }
    }
  } finally {
    clearInterval(timer)
    autoState = null
  }

  // 最后一步执行期间触发的中止，也要如实报（不能因为循环结束就当没发生）
  if (!aborted && state.aborted) aborted = state.aborted
  const ms = Date.now() - started
  const allOk = report.length === steps.length && report.every((r) => r.ok)
  if (!aborted && allOk) {
    emit({ type: 'milestone', what: `自动跑完 ${steps.length} 步（${Math.round(ms / 1000)} 秒）`, world: dim(), pos: posArr(), shot: shoot(20) })
  }
  return { total: steps.length, done: report.filter((r) => r.ok).length, aborted, ms, report, watch }
}

/** 找最近的一类方块：按名字先查 bot 自己的 registry 拿 id，再用 id 数组找。
 *  函数谓词这条道在 findBlock/findBlocks 里都不可靠（本版本会返回 null），所以不走它。 */
function nearestBlock(b, names, maxDistance = 16) {
  const list = Array.isArray(names) ? names : [names]
  const ids = list.map((n) => b.registry?.blocksByName?.[n]?.id).filter((n) => Number.isInteger(n))
  if (!ids.length) return null
  const found = b.findBlocks({ matching: ids, maxDistance, count: 1 })
  return found && found.length ? b.blockAt(found[0]) || null : null
}

/** 容器（箱子/木桶）：list / take / put */
async function container(args = {}) {
  const b = need()
  const mode = String(args.mode ?? 'list')
  let block = null
  if ([args.x, args.y, args.z].every((n) => typeof n === 'number')) {
    block = b.blockAt(new Vec3(Math.round(args.x), Math.round(args.y), Math.round(args.z)))
  } else {
    block = nearestBlock(b, ['chest', 'trapped_chest', 'barrel'], Number(args.radius) || 16)
  }
  if (!block || block.boundingBox === 'empty') throw new Error('附近没有箱子（或坐标上不是箱子）')
  const vec = block.position
  const feet = b.entity.position.floored()
  const horiz = Math.hypot(b.entity.position.x - (vec.x + 0.5), b.entity.position.z - (vec.z + 0.5))
  // 站在箱子上/贴着箱子开窗会 windowOpen 超时（实测）——先挪开两格再开
  const onTop = Math.abs(b.entity.position.y - (vec.y + 1)) < 1.2 && horiz < 1.2
  if (onTop || horiz < 1.0) {
    const away = []
    for (const [dx, dz] of [
      [2, 0],
      [-2, 0],
      [0, 2],
      [0, -2],
      [1, 1],
      [-1, -1],
    ]) {
      const cand = vec.offset(dx, 0, dz)
      const under = b.blockAt(cand)
      const above = b.blockAt(cand.offset(0, 1, 0))
      const air1 = above && ['air', 'cave_air', 'void_air'].includes(above.name)
      const air2 = b.blockAt(cand.offset(0, 2, 0))
      if (under && under.boundingBox !== 'empty' && air1 && air2) away.push(cand)
    }
    if (away.length) {
      const target = away[0]
      try {
        await walkTo(target.x, target.y + 1, target.z, 6000, { allowDig: false })
      } catch {
        /* 走不过去就退回原距离检查 */
      }
      await sleep(300)
    }
    if (feet) b.lookAt(vec.offset(0.5, 0.5, 0.5)).catch(() => {})
  }
  const dist = b.entity.position.distanceTo(vec.offset(0.5, 0.5, 0.5))
  if (dist > 4.2) {
    try {
      await walkTo(vec.x, vec.y + 1, vec.z, 15_000, { allowDig: false })
    } catch {
      /* 走不过去就让 openContainer 去报错 */
    }
  }
  const c = await b.openContainer(block)
  try {
    if (mode === 'list') {
      // 用 containerItems()：c.items() 把玩家背包那半边也列进来（实测过，会让人误判箱子内容）
      const list = typeof c.containerItems === 'function' ? c.containerItems() : c.items()
      return { mode, items: list.map((i) => `${i.name}×${i.count}`) }
    }
    // 写入：用显式槽位搬家（bot.moveSlotItem），不依赖 deposit/withdraw 的映射——那两个在当前离线版本上会乱挪
    const itemName = String(args.item ?? '')
    if (!itemName) throw new Error('put/take 要给 item（物品 id）')
    const count = Math.max(1, Math.min(64, Number(args.count) || 1)) // 单位是「组」，不是个数
    const containerSize = Number(c.inventoryStart ?? 27) // 箱子 27 / 大箱子 54
    const slots = c.slots ?? []
    const findEmpty = (a, z) => {
      for (let i = a; i < z; i++) if (!slots[i]) return i
      return -1
    }
    const findItem = (a, z) => {
      for (let i = a; i < z; i++) if (slots[i]?.name === itemName) return i
      return -1
    }
    const moveWhole = async (from, to) => {
      const moved = slots[from]?.count ?? 0
      await b.moveSlotItem(from, to)
      await sleep(150)
      return moved
    }
    let movedTotal = 0
    if (mode === 'take') {
      for (let n = 0; n < count; n++) {
        const from = findItem(0, containerSize)
        if (from < 0) break
        const to = findEmpty(containerSize, slots.length)
        if (to < 0) break
        movedTotal += await moveWhole(from, to)
      }
      const inChest = (typeof c.containerItems === 'function' ? c.containerItems() : c.items())
        .filter((i) => i.name === itemName)
        .reduce((a, i) => a + i.count, 0)
      return { mode, took: itemName, moved: movedTotal, inChest, inBag: inventoryCounts().get(itemName) ?? 0 }
    }
    if (mode === 'put') {
      for (let n = 0; n < count; n++) {
        const from = findItem(containerSize, slots.length)
        if (from < 0) break
        const to = findEmpty(0, containerSize)
        if (to < 0) break
        movedTotal += await moveWhole(from, to)
      }
      const inChest = (typeof c.containerItems === 'function' ? c.containerItems() : c.items())
        .filter((i) => i.name === itemName)
        .reduce((a, i) => a + i.count, 0)
      return { mode, put: itemName, moved: movedTotal, inChest, inBag: inventoryCounts().get(itemName) ?? 0 }
    }
    throw new Error(`不认识的 mode：${mode}（list / take / put）`)
  } finally {
    try {
      c.close()
    } catch {
      /* 忽略 */
    }
  }
}

/** 腾背包空位：够用就报数；不够就丢最不值钱的整堆（逐条记下丢了什么、丢在哪） */
async function makeRoom(args = {}) {
  const b = need()
  const wanted = Math.max(1, Math.min(36, Number(args.need) || 1))
  const items = b.inventory.items()
  const empties = 36 - items.length
  if (empties >= wanted) return { empties, used: items.length, need: wanted, dropped: [] }
  const short = wanted - empties
  // 保留：工具、食物、火把、床、鱼竿、工作台/熔炉
  const keep = (n) =>
    /pickaxe|_axe|shovel|_sword|_hoe|bread|cooked_|_apple|torch|fishing_rod|_bed|crafting_table|furnace|shield|helmet|chestplate|leggings|boots/.test(
      n,
    )
  const candidates = items
    .filter((i) => !keep(i.name))
    .sort((x, y) => y.count - x.count)
  const dropped = []
  let freed = 0
  for (const it of candidates) {
    if (freed >= short) break
    try {
      await b.tossStack(it)
      await sleep(120)
      dropped.push(`${it.name}×${it.count}`)
      freed++
    } catch (e) {
      dropped.push(`丢 ${it.name} 失败：${e?.message ?? e}`)
    }
  }
  const after = b.inventory.items()
  return {
    empties: 36 - after.length,
    used: after.length,
    need: wanted,
    dropped,
    at: [Math.round(b.entity.position.x), Math.round(b.entity.position.y), Math.round(b.entity.position.z)],
  }
}

/** 熔炉：投料 → 燃料 → 等烧完 → 取产物（每件大约 10 秒） */
async function smelt(args = {}) {
  const b = need()
  const input = String(args.input ?? '')
  const inInfo = b.registry?.itemsByName?.[input]
  if (!inInfo) throw new Error(`不认识的物品：${input}`)
  const count = Math.max(1, Math.min(16, Number(args.count) || 1))
  let block = null
  if ([args.x, args.y, args.z].every((n) => typeof n === 'number')) {
    block = b.blockAt(new Vec3(Math.round(args.x), Math.round(args.y), Math.round(args.z)))
  } else {
    block = nearestBlock(b, ['furnace', 'lit_furnace', 'blast_furnace', 'lit_blast_furnace', 'smoker', 'lit_smoker'], 16)
  }
  if (!block || block.boundingBox === 'empty') throw new Error('附近没有熔炉（先 mc_craft furnace 再 mc_place）')

  const fuelName = String(args.fuel ?? '')
  const fuelInfo = fuelName ? b.registry?.itemsByName?.[fuelName] : null
  if (fuelName && !fuelInfo) throw new Error(`不认识的燃料：${fuelName}`)
  const fuelCount = Math.max(1, Math.min(64, Number(args.fuelCount) || count))

  const vec = block.position
  const dist = b.entity.position.distanceTo(vec.offset(0.5, 0.5, 0.5))
  if (dist > 4.2) {
    try {
      await walkTo(vec.x, vec.y, vec.z, 15_000, { allowDig: false })
    } catch {
      /* 交给 openFurnace 报错 */
    }
  }

  const f = await b.openFurnace(block)
  try {
    await f.putInput(inInfo.id, null, count)
    if (fuelInfo) await f.putFuel(fuelInfo.id, null, fuelCount)
    // 等产物：每件 ~10 秒，最多等 count*12+8 秒
    const deadline = Date.now() + (count * 12 + 8) * 1000
    let out = null
    while (Date.now() < deadline) {
      out = f.outputItem()
      if (out && out.count >= count) break
      await sleep(1000)
    }
    if (!out) throw new Error('等不到产物：燃料不够？或者这不是可烧的配方')
    const taken = await f.takeOutput()
    return { input, count, out: taken ? `${taken.name}×${taken.count}` : `${out.name}×${out.count}`, furnace: block.name }
  } finally {
    try {
      f.close()
    } catch {
      /* 忽略 */
    }
  }
}

/** 睡觉：找床 → 走过去 → 睡 */
async function sleepNow(args = {}) {
  const b = need()
  const bedNames = Object.keys(b.registry?.blocksByName ?? {}).filter((n) => n.endsWith('_bed'))
  const bed = nearestBlock(b, bedNames, Number(args.radius) || 16)
  if (!bed) throw new Error('附近 16 格内没有床（需要 3 羊毛 + 3 木板做床，先攒羊毛）')
  const p = bed.position
  try {
    await walkTo(p.x, p.y, p.z, 15_000, { allowDig: false })
  } catch {
    /* 走不过去就直接试睡 */
  }
  await b.sleep(bed)
  await sleep(800)
  return { sleeping: Boolean(b.isSleeping), bed: bed.name, pos: [p.x, p.y, p.z] }
}

/** 钓鱼：需要鱼竿，一次一条 */
async function fish() {
  const b = need()
  const rod = b.inventory.items().find((i) => i.name === 'fishing_rod')
  if (!rod) throw new Error('背包里没有鱼竿（3 木棍 + 2 线）')
  await b.equip(rod, 'hand')
  const caught = await Promise.race([
    b.fish(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('钓了 30 秒没上钩（水里没鱼？）')), 30_000)),
  ])
  return { caught: caught?.name ?? '什么都没有' }
}

/** 追击战斗：追着打，血少了/超时就撤 */
async function fight(args = {}) {
  const b = need()
  const name = String(args.target ?? '')
  const maxSeconds = Math.max(5, Math.min(120, Number(args.maxSeconds) || 30))
  const healthFloor = Number(args.healthFloor) || 8
  const filter = name ? (e) => e.name === name : (e) => e.type === 'mob'
  const deadline = Date.now() + maxSeconds * 1000
  let hits = 0
  let last = null
  while (Date.now() < deadline) {
    if (typeof b.health === 'number' && b.health < healthFloor) {
      return { stopped: `血量 ${b.health} 低于 ${healthFloor}，撤`, hits, target: last }
    }
    const target = b.nearestEntity(filter)
    if (!target) return { stopped: '附近没有目标了', hits, target: last }
    last = target.name
    const dist = b.entity.position.distanceTo(target.position)
    if (dist > 3.5) {
      // 每次只给 3 秒去追，追不上就重新取目标位置
      try {
        await pathfinderGoto(target.position, 3000)
      } catch {
        /* 追不到就下一轮 */
      }
      continue
    }
    await b.attack(target)
    hits++
    await sleep(650)
  }
  return { stopped: `打了 ${maxSeconds} 秒还没打死`, hits, target: last }
}

/** 追一段路：GoalNear 到目标当前坐标，短超时 */
async function pathfinderGoto(pos, timeoutMs) {
  const b = need()
  return Promise.race([
    b.pathfinder.goto(new pf.goals.GoalNear(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z), 2)),
    new Promise((_, reject) => setTimeout(() => reject(new Error('追不上')), timeoutMs)),
  ])
}

/** 探某一列的地面高度：从头顶往下找第一个实心方块（草/花这种碰撞箱空的跳过） */
function groundYAt(b, x, z) {
  const start = Math.round(b.entity.position.y) + 16
  for (let y = start; y >= start - 48; y--) {
    const blk = b.blockAt(new Vec3(x, y, z))
    if (!blk) continue
    if (['air', 'cave_air', 'void_air'].includes(blk.name)) continue
    if (blk.boundingBox === 'empty') continue
    return y
  }
  return null
}

// ── 形状展开：蓝图 → 逐块列表（本地算，不花 token）────────────
function expandOps(ops = []) {
  const map = new Map()
  const put = (x, y, z, block) => map.set(`${x},${y},${z}`, { x, y, z, block })
  const range = (a, c) => {
    const lo = Math.min(a, c)
    const hi = Math.max(a, c)
    const out = []
    for (let i = lo; i <= hi; i++) out.push(i)
    return out
  }
  for (const raw of ops) {
    const op = raw || {}
    const kind = String(op.op || 'box')
    const block = String(op.block || 'stone')
    const from = Array.isArray(op.from) ? op.from.map(Number) : null
    const to = Array.isArray(op.to) ? op.to.map(Number) : null
    if (kind === 'box' || kind === 'platform') {
      if (!from || !to) throw new Error('box 需要 from/to')
      const xs = range(from[0], to[0])
      const ys = range(from[1], to[1])
      const zs = range(from[2], to[2])
      for (const x of xs) {
        for (const y of ys) {
          for (const z of zs) {
            const edge =
              x === xs[0] || x === xs[xs.length - 1] ||
              y === ys[0] || y === ys[ys.length - 1] ||
              z === zs[0] || z === zs[zs.length - 1]
            if (op.hollow && !edge) continue
            put(x, y, z, block)
          }
        }
      }
    } else if (kind === 'line') {
      if (!from || !to) throw new Error('line 需要 from/to')
      const steps = Math.max(
        Math.abs(to[0] - from[0]),
        Math.abs(to[1] - from[1]),
        Math.abs(to[2] - from[2]),
        1,
      )
      for (let i = 0; i <= steps; i++) {
        const t = i / steps
        put(
          Math.round(from[0] + (to[0] - from[0]) * t),
          Math.round(from[1] + (to[1] - from[1]) * t),
          Math.round(from[2] + (to[2] - from[2]) * t),
          block,
        )
      }
    } else if (kind === 'pillar') {
      if (!from) throw new Error('pillar 需要 from')
      const h = Math.max(1, Number(op.height) || 3)
      for (let i = 0; i < h; i++) put(from[0], from[1] + i, from[2], block)
    } else if (kind === 'frame') {
      if (!from || !to) throw new Error('frame 需要 from/to')
      const xs = range(from[0], to[0])
      const ys = range(from[1], to[1])
      const zs = range(from[2], to[2])
      for (const x of xs) for (const y of ys) for (const z of zs) {
        const onCorner = (x === xs[0] || x === xs[xs.length - 1]) && (y === ys[0] || y === ys[ys.length - 1])
        const onEdge = x === xs[0] || x === xs[xs.length - 1] || y === ys[0] || y === ys[ys.length - 1] || z === zs[0] || z === zs[zs.length - 1]
        // 只保留「棱」：至少两条轴在边界上
        const onAxes = [x === xs[0] || x === xs[xs.length - 1], y === ys[0] || y === ys[ys.length - 1], z === zs[0] || z === zs[zs.length - 1]].filter(Boolean).length
        if (onEdge && (onAxes >= 2 || onCorner)) put(x, y, z, block)
      }
    } else if (kind === 'hole') {
      if (!from || !to) throw new Error('hole 需要 from/to')
      for (const x of range(from[0], to[0])) for (const y of range(from[1], to[1])) for (const z of range(from[2], to[2])) {
        map.delete(`${x},${y},${z}`)
      }
    } else if (kind === 'roof' || kind === 'gable') {
      if (!from || !to) throw new Error('roof 需要 from/to')
      const type = String(op.type || 'gable')
      const rise = Math.max(1, Number(op.rise) || 2)
      const x0 = Math.min(from[0], to[0])
      const x1 = Math.max(from[0], to[0])
      const z0 = Math.min(from[2], to[2])
      const z1 = Math.max(from[2], to[2])
      if (type === 'flat') {
        // 平顶
        for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) put(x, from[1], z, block)
      } else if (type === 'hip') {
        // 四坡（金字塔式）：每升一层缩一圈，只铺ring
        for (let k = 0; k <= rise; k++) {
          const ax0 = x0 + k
          const ax1 = x1 - k
          const az0 = z0 + k
          const az1 = z1 - k
          if (ax0 > ax1 || az0 > az1) break
          for (let x = ax0; x <= ax1; x++) {
            for (let z = az0; z <= az1; z++) {
              const edge = x === ax0 || x === ax1 || z === az0 || z === az1
              if (k > 0 && !edge) continue
              put(x, from[1] + k, z, block)
            }
          }
        }
      } else {
        // 阶梯式双坡：沿 axis 每走一格升一层，到中间再降
        const axis = op.axis === 'x' ? 'x' : 'z'
        const a0 = axis === 'x' ? x0 : z0
        const a1 = axis === 'x' ? x1 : z1
        const b0 = axis === 'x' ? z0 : x0
        const b1 = axis === 'x' ? z1 : x1
        const width = a1 - a0
        for (let i = 0; i <= width; i++) {
          const up = Math.min(i, width - i, rise)
          for (let j = b0; j <= b1; j++) {
            const x = axis === 'x' ? a0 + i : j
            const z = axis === 'x' ? j : a0 + i
            put(x, from[1] + up, z, block)
          }
        }
      }
    } else {
      throw new Error(`不认识的形状：${kind}（box/platform/line/pillar/frame/roof/hole）`)
    }
  }
  return [...map.values()]
}

/** 蓝图建造：默认用手放（真花材料、要够得着）；engine='command' 用 /setblock（只有服主/op 能用） */
/** 扫一片区域的每列地面高度；探不到就返回 null */
function patchHeights(b, x0, z0, w, d) {
  const out = []
  for (let dx = 0; dx < w; dx++) {
    for (let dz = 0; dz < d; dz++) {
      const y = groundYAt(b, x0 + dx, z0 + dz)
      if (y == null) return null
      out.push(y)
    }
  }
  return out
}

/** 在 bot 周围找一块最平的 w×d 矩形（参考 mineflayer-schem 的「先选点再建」） */
function findFlatSpot(b, w, d, radius = 24, stride = 3) {
  const cx = Math.round(b.entity.position.x)
  const cz = Math.round(b.entity.position.z)
  let best = null
  for (let ox = -radius; ox <= radius; ox += stride) {
    for (let oz = -radius; oz <= radius; oz += stride) {
      const x0 = cx + ox
      const z0 = cz + oz
      const hs = patchHeights(b, x0, z0, w, d)
      if (!hs) continue
      const min = Math.min(...hs)
      const max = Math.max(...hs)
      const spread = max - min
      const dist = Math.hypot(ox, oz)
      // 先看平，再看近：差 1 格高 ≈ 10 格距离
      const score = spread * 10 + dist * 0.1
      if (!best || score < best.score) best = { x0, z0, base: max + 1, spread, min, max, score }
    }
  }
  return best
}

async function build(args = {}) {
  const b = need()
  const ops = Array.isArray(args.ops) ? args.ops : []
  if (!ops.length) throw new Error('ops 是空的：给一串 {op:…} 形状')
  const plan0 = expandOps(ops)
  if (!plan0.length) throw new Error('ops 展开后是空的')

  // 自动找平地（可选）：ops 里的 x/z 当相对坐标，从选中的平地原点起算
  const autoSpot = Boolean(args.autoSpot)
  let spot = null
  if (autoSpot) {
    const w = Math.max(1, Number(args.width) || 5)
    const d = Math.max(1, Number(args.depth) || 5)
    spot = findFlatSpot(b, w, d, Number(args.searchRadius) || 24)
    if (!spot) throw new Error('附近找不到够平的落脚地（可以换方向，或放宽 searchRadius）')
  }

  // 相对高度：y=0 表示「站上去的那一层」。不给 baseY 就自己探地面，省得每次手算 y。
  const relative = Boolean(args.relative) || autoSpot
  let baseY = spot ? spot.base : Number.isFinite(Number(args.baseY)) ? Number(args.baseY) : null
  if (relative && baseY == null) {
    const xs = plan0.map((p) => p.x)
    const zs = plan0.map((p) => p.z)
    const x0 = Math.min(...xs)
    const x1 = Math.max(...xs)
    const z0 = Math.min(...zs)
    const z1 = Math.max(...zs)
    // 取「四角 + 中心」里最高的地面：斜坡上只探中心会把基准判低，墙就被埋进山坡
    const probes = [
      [x0, z0],
      [x1, z0],
      [x0, z1],
      [x1, z1],
      [Math.round((x0 + x1) / 2), Math.round((z0 + z1) / 2)],
    ]
    const grounds = probes.map(([x, z]) => groundYAt(b, x, z)).filter((v) => v != null)
    if (!grounds.length) throw new Error('探不到这块地的地面高度，请显式给 baseY')
    baseY = Math.max(...grounds) + 1
  }
  const plan = plan0.map((p) => ({
    ...p,
    x: spot ? spot.x0 + p.x : p.x,
    z: spot ? spot.z0 + p.z : p.z,
    y: relative ? p.y + baseY : p.y,
  }))

  const max = Math.max(1, Math.min(Number(args.maxBlocks) || 120, 2000))
  const batch = plan.slice(0, max)
  let engine = String(args.engine || 'hand')
  if (engine === 'auto') engine = (await hasOp(b)) ? 'command' : 'hand'
  const baseInfo = relative ? baseY : null
  const spotInfo = spot ? { x0: spot.x0, z0: spot.z0, base: spot.base, spread: spot.spread } : null

  if (engine === 'command') {
    let sent = 0
    for (const it of batch) {
      const cur = b.blockAt(new Vec3(it.x, it.y, it.z))
      if (cur && !['air', 'cave_air', 'void_air'].includes(cur.name)) continue
      b.chat(`/setblock ${it.x} ${it.y} ${it.z} ${it.block}`)
      sent++
      if (sent % 20 === 0) await sleep(250)
    }
    await sleep(600)
    let verified = 0
    for (const it of batch) {
      const cur = b.blockAt(new Vec3(it.x, it.y, it.z))
      if (cur && cur.name === it.block) verified++
    }
    if (sent > 0) {
      emit({ type: 'build', what: String(args.note || `按蓝图建了 ${verified} 块（命令引擎）`), world: dim(), pos: posArr(), shot: shoot(16) })
    }
    return {
      engine,
      planned: plan.length,
      batch: batch.length,
      sent,
      verified,
      baseY: baseInfo,
      spot: spotInfo,
      note: plan.length > batch.length ? `只放了前 ${batch.length} 块，还有 ${plan.length - batch.length} 块` : null,
    }
  }

  // 材料预检（学 mineflayer-schem「先数清再动手」）：差料就别放一半
  if (args.preflight !== false) {
    const need = new Map()
    for (const it of batch) need.set(it.block, (need.get(it.block) ?? 0) + 1)
    const short = []
    for (const [block, n] of need) {
      const have = inventoryCounts().get(block) ?? 0
      if (have < n) short.push(`${block}：要 ${n}，有 ${have}`)
    }
    if (short.length) {
      return {
        engine: 'hand',
        planned: plan.length,
        batch: batch.length,
        placed: 0,
        skipped: 0,
        failed: 0,
        unplaced: batch.length,
        baseY: baseInfo,
        spot: spotInfo,
        shortage: short,
        note: `材料不够，一块都没放（差：${short.join('；')}）`,
      }
    }
  }

  // hand：先放够得着的，一批放不动了才走一步；连续三轮没进展就停
  // 开局先走到建造区边上：不然每块都先失败一次（"Server did not answer"），白等 5 秒×N
  if (engine === 'hand' && batch.length) {
    const first = batch[0]
    const d0 = b.entity.position.distanceTo(new Vec3(first.x, first.y, first.z))
    if (d0 > 6) {
      try {
        await walkTo(first.x, first.y, first.z, 30_000, { allowDig: false })
      } catch (e) {
        // 走不到就把话说明白，别让它去撞 5 秒超时
        return {
          engine: 'hand',
          planned: plan.length,
          batch: batch.length,
          placed: 0,
          skipped: 0,
          failed: 0,
          unplaced: batch.length,
          note: `走不到建造点（相距约 ${Math.round(d0)} 格）：${e?.message ?? e}`,
        }
      }
    }
  }

  const remaining = batch.slice()
  const t0hand = Date.now()
  const timing = { equip: 0, look: 0, send: 0, place: 0, poll: 0 }
  const used = new Map()
  let placed = 0
  let skipped = 0
  let failed = 0
  let firstErr = null
  let stuck = 0
  while (remaining.length && stuck < 3) {
    let roundPlaced = 0
    for (let i = remaining.length - 1; i >= 0; i--) {
      const it = remaining[i]
      const cur = b.blockAt(new Vec3(it.x, it.y, it.z))
      if (cur && !['air', 'cave_air', 'void_air'].includes(cur.name)) {
        skipped++
        remaining.splice(i, 1)
        continue
      }
      const have = (inventoryCounts().get(it.block) ?? 0) - (used.get(it.block) ?? 0)
      if (have <= 0) {
        failed++
        if (!firstErr) firstErr = `没有 ${it.block} 了`
        remaining.splice(i, 1)
        continue
      }
      const dist = b.entity.position.distanceTo(new Vec3(it.x + 0.5, it.y + 0.5, it.z + 0.5))
      if (dist > 4.2) continue
      try {
        const pr = await place({ x: it.x, y: it.y, z: it.z, item: it.block, fast: true })
        for (const k of Object.keys(timing)) timing[k] += pr.timing?.[k] ?? 0
        used.set(it.block, (used.get(it.block) ?? 0) + 1)
        placed++
        roundPlaced++
        remaining.splice(i, 1)
      } catch (e) {
        failed++
        if (!firstErr) firstErr = String(e?.message ?? e)
        remaining.splice(i, 1)
      }
    }
    if (!remaining.length) break
    if (roundPlaced > 0) {
      stuck = 0
      continue
    }
    // 这一轮一块都没放成：走到最近的一块旁边再试
    let near = remaining[0]
    let best = Infinity
    for (const it of remaining) {
      const d = b.entity.position.distanceTo(new Vec3(it.x, it.y, it.z))
      if (d < best) {
        best = d
        near = it
      }
    }
    try {
      await walkTo(near.x, near.y, near.z, 8_000, { allowDig: false })
    } catch (e) {
      firstErr = firstErr ?? String(e?.message ?? e)
    }
    stuck++
  }

  if (placed > 0) {
    emit({
      type: 'build',
      what: `${String(args.note || `按蓝图放了 ${placed} 块`)}（成 ${placed}、跳 ${skipped}、失败 ${failed}、未放 ${remaining.length}）`,
      detail: { placed, skipped, failed, unplaced: remaining.length, planned: plan.length },
      world: dim(),
      pos: posArr(),
      shot: shoot(16),
    })
  }
  return {
    engine: 'hand',
    planned: plan.length,
    batch: batch.length,
    placed,
    skipped,
    failed,
    unplaced: remaining.length,
    firstErr,
    baseY: baseInfo,
    spot: spotInfo,
    ms: Date.now() - t0hand,
    msPerBlock: placed ? Math.round((Date.now() - t0hand) / placed) : null,
    timing,
    note: [
      plan.length > batch.length ? `只放了前 ${batch.length} 块，还有 ${plan.length - batch.length} 块没进这一批` : null,
      remaining.length ? `有 ${remaining.length} 块没放成` : null,
    ]
      .filter(Boolean)
      .join('；') || null,
  }
}

/** 发一条命令并把服务器回话收回来（用来核对 /data、/setblock 的结果，不猜） */
function askServer(b, cmd, ms = 1200) {
  return new Promise((resolve) => {
    const lines = []
    const onMsg = (msg) => lines.push(String(msg))
    b.on('messagestr', onMsg)
    try {
      b.chat(cmd)
    } catch {
      /* 忽略：下面按空回复处理 */
    }
    setTimeout(() => {
      b.off('messagestr', onMsg)
      resolve(lines)
    }, ms)
  })
}

/** 原始 NBT（带类型）→ SNBT：异形组件（字节数组/长数组）不会被猜错类型 */
function snbtTyped(tag) {
  if (!tag || !tag.type) return 'null'
  const v = tag.value
  const q = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  switch (tag.type) {
    case 'byte':
      return `${Number(v)}b`
    case 'short':
      return `${Number(v)}s`
    case 'int':
      return String(Number(v))
    case 'float':
      return `${Number(v)}f`
    case 'double':
      return `${Number(v)}d`
    case 'string':
      return q(v)
    case 'byteArray':
      return `[B;${Array.from(v)
        .map((n) => `${Number(n)}b`)
        .join(',')}]`
    case 'intArray':
      return `[I;${Array.from(v).join(',')}]`
    case 'longArray':
      return `[L;${Array.from(v)
        .map((p) => {
          if (Array.isArray(p) && p.length === 2) {
            const big = ((BigInt(p[0] | 0) << 32n) | BigInt(p[1] >>> 0)) & 0xffffffffffffffffn
            return `${BigInt.asIntN(64, big)}L`
          }
          return `${p}L`
        })
        .join(',')}]`
    case 'list': {
      const arr = v?.value ?? []
      return `[${arr.map((x) => (x && x.type ? snbtTyped(x) : q(x))).join(',')}]`
    }
    case 'compound':
      return `{${Object.entries(v ?? {})
        .map(([k, x]) => `${/^[A-Za-z0-9_]+$/.test(k) ? k : q(k)}:${snbtTyped(x)}`)
        .join(',')}}`
    default:
      return 'null'
  }
}

/** 简化 NBT → SNBT（给 /data merge 用）：够覆盖箱子里的常见组件 */
function snbt(v) {
  if (v == null) return 'null'
  if (typeof v === 'boolean') return v ? '1b' : '0b'
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : `${v}d`
  if (typeof v === 'bigint') return `${v}L`
  if (typeof v === 'string') return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  if (Array.isArray(v)) {
    if (v.length && v.every((x) => typeof x === 'number')) return `[I;${v.join(',')}]`
    return `[${v.map(snbt).join(',')}]`
  }
  if (typeof v === 'object') {
    return `{${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .map(([k, x]) => `${/^[A-Za-z0-9_]+$/.test(k) ? k : `"${k}"`}:${snbt(x)}`)
      .join(',')}}`
  }
  return `"${String(v)}"`
}

/** 把图纸里的一条物品 NBT 写成 /data merge 能吃的 SNBT（保留附魔/耐久/自定义名等组件） */
function itemSnbt(it) {
  const id = String(it.id ?? it.Id ?? '').replace(/^minecraft:/, '')
  const count = Number(it.Count ?? it.count ?? 1)
  const slot = Number(it.Slot ?? it.slot ?? 0)
  const extras = Object.entries(it)
    .filter(([k, v]) => !['id', 'Id', 'Count', 'count', 'Slot', 'slot'].includes(k) && v != null)
    .map(([k, v]) => `${k}:${snbt(v)}`)
    .join(',')
  return `{Slot:${slot}b,id:"minecraft:${id}",count:${count}${extras ? `,${extras}` : ''}}`
}

/** 探一下自己是不是 op（/seed 是只读命令：op 会回种子，非 op 会说没权限） */
async function hasOp(b) {
  const reply = await askServer(b, '/seed', 900)
  const text = reply.join(' ').toLowerCase()
  if (!text) return false
  if (text.includes('permission') || text.includes('unknown command')) return false
  return text.includes('seed')
}

/** 方块 → setblock 用的状态串（带属性，楼梯/台阶朝向就靠它） */
function blockStateString(blk) {
  let props = null
  try {
    props = typeof blk.getProperties === 'function' ? blk.getProperties() : null
  } catch {
    props = null
  }
  if (!props) return blk.name
  const keys = Object.keys(props)
  if (!keys.length) return blk.name
  return `${blk.name}[${keys.map((k) => `${k}=${props[k]}`).join(',')}]`
}

/** .litematic（gzip NBT + Litematica 的 long 打包）→ 逐块列表 */
async function readLitematic(file) {
  const nbtMod = requireCjs('prismarine-nbt')
  const nbt = nbtMod.default ?? nbtMod
  const zlib = requireCjs('node:zlib')
  const buf = fs.readFileSync(file)
  let parsed
  try {
    parsed = await nbt.parse(buf)
  } catch (e) {
    // 有些文件不是 gzip，按未压缩再试一次
    try {
      const plain = zlib.gunzipSync(buf)
      parsed = await nbt.parse(plain)
    } catch {
      throw new Error(`这个 .litematic 解析失败：${e?.message ?? e}`)
    }
  }
  const root = nbt.simplify(parsed.parsed ?? parsed)
  const typedRegions = parsed?.parsed?.value?.Regions?.value ?? {}
  const regions = root?.Regions
  if (!regions || typeof regions !== 'object') throw new Error('.litematic 里没有 Regions')

  const stateOf = (p) => {
    const name = String(p?.Name || '').replace(/^minecraft:/, '')
    const props = p?.Properties ?? {}
    const keys = Object.keys(props)
    return keys.length ? `${name}[${keys.map((k) => `${k}=${props[k]}`).join(',')}]` : name
  }
  // long 数组在 prismarine-nbt 里是 [hi, lo] 两段有符号 32 位；拼回无符号 64 位
  const decodeLongs = (arr) =>
    (arr || []).map((pair) => {
      const hi = BigInt(pair[0] | 0)
      const lo = BigInt(pair[1] >>> 0)
      return ((hi << 32n) | lo) & 0xffffffffffffffffn
    })

  const out = []
  for (const [, region] of Object.entries(regions)) {
    if (!region || !region.BlockStatePalette || !region.BlockStates) continue
    const pos = region.Position || { x: 0, y: 0, z: 0 }
    const size = region.Size || { x: 0, y: 0, z: 0 }
    const sx = Math.abs(Number(size.x))
    const sy = Math.abs(Number(size.y))
    const sz = Math.abs(Number(size.z))
    const ox = Number(pos.x) + Math.min(0, Number(size.x))
    const oy = Number(pos.y) + Math.min(0, Number(size.y))
    const oz = Number(pos.z) + Math.min(0, Number(size.z))
    const palette = region.BlockStatePalette
    const bits = Math.max(1, Math.ceil(Math.log2(Math.max(1, palette.length))))
    const per = Math.floor(64 / bits)
    const mask = (1n << BigInt(bits)) - 1n
    const longs = decodeLongs(region.BlockStates)
    let idx = 0
    for (let y = 0; y < sy; y++) {
      for (let z = 0; z < sz; z++) {
        for (let x = 0; x < sx; x++) {
          const longIdx = Math.floor(idx / per)
          const shift = BigInt((idx % per) * bits)
          const pi = longs[longIdx] == null ? 0 : Number((longs[longIdx] >> shift) & mask)
          idx++
          const entry = palette[pi] || palette[0]
          const state = stateOf(entry)
          const name = state.split('[')[0]
          if (!name || ['air', 'cave_air', 'void_air'].includes(name)) continue
          out.push({
            x: ox + x,
            y: oy + y,
            z: oz + z,
            name,
            state,
            props: entry?.Properties ?? null,
          })
        }
      }
    }
  }
  if (!out.length) throw new Error('.litematic 里没有可放的方块')
  // 方块实体（箱子内容）和实体（物品展示框等）也一起收集
  const tiles = []
  const entities = []
  for (const [rname, region] of Object.entries(regions)) {
    if (!region) continue
    const rawTiles = typedRegions?.[rname]?.value?.TileEntities?.value?.value ?? []
    const rawEnts = typedRegions?.[rname]?.value?.Entities?.value?.value ?? []
    let tileIdx = 0
    let entIdx = 0
    const pos = region.Position || { x: 0, y: 0, z: 0 }
    const size = region.Size || { x: 0, y: 0, z: 0 }
    const ox = Number(pos.x) + Math.min(0, Number(size.x))
    const oy = Number(pos.y) + Math.min(0, Number(size.y))
    const oz = Number(pos.z) + Math.min(0, Number(size.z))
    for (const t of region.TileEntities || []) {
      const p = t?.Pos || t?.pos
      if (!p) continue
      tiles.push({
        x: ox + Number(p.x),
        y: oy + Number(p.y),
        z: oz + Number(p.z),
        id: String(t.Id ?? t.id ?? ''),
        items: Array.isArray(t.Items) ? t.Items : Array.isArray(t.items) ? t.items : [],
        raw: rawTiles[tileIdx] ?? null,
      })
      tileIdx++
    }
    for (const e of region.Entities || []) {
      const p = e?.Pos || e?.pos
      const id = String(e?.Id ?? e?.id ?? e?.nbt?.id ?? '')
      if (!p || !id) continue
      entities.push({
        x: ox + Number(p.x),
        y: oy + Number(p.y),
        z: oz + Number(p.z),
        id,
        raw: rawEnts[entIdx] ?? null,
      })
      entIdx++
    }
  }
  // 归一化到 (0,0,0) 起点
  const minX = Math.min(...out.map((b) => b.x))
  const minY = Math.min(...out.map((b) => b.y))
  const minZ = Math.min(...out.map((b) => b.z))
  const maxX = Math.max(...out.map((b) => b.x))
  const maxY = Math.max(...out.map((b) => b.y))
  const maxZ = Math.max(...out.map((b) => b.z))
  for (const b of out) {
    b.x -= minX
    b.y -= minY
    b.z -= minZ
  }
  for (const t of tiles) {
    t.x -= minX
    t.y -= minY
    t.z -= minZ
  }
  for (const e of entities) {
    e.x -= minX
    e.y -= minY
    e.z -= minZ
  }
  return { list: out, size: [maxX - minX + 1, maxY - minY + 1, maxZ - minZ + 1], tiles, entities }
}

/** 按图纸文件（.schem / .schematic）建：读出来 → setblock / 手放 */
async function buildFile(args = {}) {
  const b = need()
  const file = String(args.file || '')
  if (!file) throw new Error('给一个 .schem / .schematic / .litematic 文件路径')
  if (!fs.existsSync(file)) throw new Error(`文件不存在：${file}`)

  let list = []
  let sizeArr = [0, 0, 0]
  let tiles = []
  let entities = []
  if (/\.litematic$/i.test(file)) {
    const r = await readLitematic(file)
    list = r.list
    sizeArr = r.size
    tiles = r.tiles ?? []
    entities = r.entities ?? []
  } else {
    const { Schematic } = requireCjs('prismarine-schematic')
    const schem = await Schematic.read(fs.readFileSync(file))
    const size = schem.size
    const origin = schem.start()
    for (let x = 0; x < size.x; x++) {
      for (let y = 0; y < size.y; y++) {
        for (let z = 0; z < size.z; z++) {
          const blk = schem.getBlock(origin.offset(x, y, z))
          if (!blk) continue
          if (['air', 'cave_air', 'void_air'].includes(blk.name)) continue
          let props = null
          try {
            props = typeof blk.getProperties === 'function' ? blk.getProperties() : null
          } catch {
            props = null
          }
          list.push({ x, y, z, name: blk.name, state: blockStateString(blk), props })
        }
      }
    }
    sizeArr = [size.x, size.y, size.z]
  }
  if (!list.length) throw new Error('图纸里没有可放的方块')

  let engine = String(args.engine || 'command')
  if (engine === 'auto') engine = (await hasOp(b)) ? 'command' : 'hand'
  const max = Math.max(1, Math.min(Number(args.maxBlocks) || 400, 4000))
  // 落点：默认以助手脚下为原点，可给 dx/dy/dz 偏移
  const bx = Math.round(b.entity.position.x) + Number(args.dx || 0)
  const by = Math.round(b.entity.position.y) + Number(args.dy || 0)
  const bz = Math.round(b.entity.position.z) + Number(args.dz || 0)
  const fromIndex = Math.max(0, Math.min(Number(args.fromIndex) || 0, list.length))
  const batch = list.slice(fromIndex, fromIndex + max)
  const nextIndex = fromIndex + batch.length >= list.length ? null : fromIndex + batch.length
  const src = file.split(/[\\/]/).pop()

  // 手放预检：从低到高排（先放支撑），并算出「悬空、手放根本放不上去」的块。
  // 目的：别放到一半才发现，提前说清楚，有 op 就自动换命令引擎。
  let upgradedNote = null
  if (engine === 'hand') {
    batch.sort((p, q) => p.y - q.y)
    const placedKeys = new Set()
    let floatingCount = 0
    const floatingSamples = []
    for (const it of batch) {
      const hasSupport = (dx, dy, dz) => {
        if (placedKeys.has(`${it.x + dx},${it.y + dy},${it.z + dz}`)) return true
        const blk = b.blockAt(new Vec3(bx + it.x + dx, by + it.y + dy, bz + it.z + dz))
        return Boolean(blk) && !['air', 'cave_air', 'void_air'].includes(blk.name)
      }
      const ok =
        hasSupport(0, -1, 0) ||
        hasSupport(0, 1, 0) ||
        hasSupport(1, 0, 0) ||
        hasSupport(-1, 0, 0) ||
        hasSupport(0, 0, 1) ||
        hasSupport(0, 0, -1)
      if (!ok) {
        floatingCount++
        if (floatingSamples.length < 5) floatingSamples.push(`${bx + it.x},${by + it.y},${bz + it.z}`)
      }
      placedKeys.add(`${it.x},${it.y},${it.z}`)
    }
    if (floatingCount > 0) {
      const op = await hasOp(b)
      if (op && args.autoUpgrade !== false) {
        engine = 'command'
        upgradedNote = `有 ${floatingCount} 块悬空（示例 ${floatingSamples.join(' / ')}），手放放不上去 → 自动改用 /setblock`
      } else {
        return {
          engine: 'hand',
          source: src,
          total: list.length,
          batch: batch.length,
          placed: 0,
          skipped: 0,
          failed: 0,
          unplaced: batch.length,
          floating: floatingCount,
          floatingSamples,
          note: `有 ${floatingCount} 块悬空，手放放不上去（示例 ${floatingSamples.join(' / ')}）；用 engine:"command"，或先搭支撑`,
        }
      }
    }
  }

  if (engine === 'command') {
    let sent = 0
    let already = 0
    for (const it of batch) {
      const cur = b.blockAt(new Vec3(bx + it.x, by + it.y, bz + it.z))
      if (cur && cur.name === it.name) {
        already++
        continue
      }
      // state 里带属性：楼梯/台阶的朝向就靠它，不再一律朝默认方向
      b.chat(`/setblock ${bx + it.x} ${by + it.y} ${bz + it.z} ${it.state}`)
      sent++
      if (sent % 20 === 0) await sleep(250)
    }
    await sleep(600)
    let ok = 0
    let propsOk = 0
    let propsTotal = 0
    for (const it of batch) {
      const cur = b.blockAt(new Vec3(bx + it.x, by + it.y, bz + it.z))
      if (cur && cur.name === it.name) ok++
      if (it.props && Object.keys(it.props).length) {
        propsTotal++
        let cp = {}
        try {
          cp = cur && typeof cur.getProperties === 'function' ? cur.getProperties() : {}
        } catch {
          cp = {}
        }
        if (Object.entries(it.props).every(([k, v]) => String(cp[k]) === String(v))) propsOk++
      }
    }
    // 方块实体（箱子内容等）：用 /data merge 写回去，再问服务器核对（含附魔/耐久等组件）
    let tileDone = 0
    let lastTileErr = null
    for (const t of tiles) {
      const isContainer = /chest|barrel|shulker_box/.test(t.id)
      const items = Array.isArray(t.items) ? t.items : []
      if (!isContainer || !items.length) continue
      const rawItems = t.raw?.value?.Items
      const payload = rawItems
        ? `{Items:${snbtTyped(rawItems)}}`
        : `{Items:[${items.map(itemSnbt).join(',')}]}`
      b.chat(`/data merge block ${bx + t.x} ${by + t.y} ${bz + t.z} ${payload}`)
      await sleep(150)
      const reply = await askServer(b, `/data get block ${bx + t.x} ${by + t.y} ${bz + t.z} Items`, 900)
      const text = reply.join(' ')
      const tokens = []
      for (const it of items) {
        const comp = it.components
        if (comp && typeof comp === 'object') {
          for (const k of Object.keys(comp)) tokens.push(String(k).replace(/^minecraft:/, ''))
        }
      }
      const okItems =
        /Slot:|Items/i.test(text) && tokens.every((tk) => text.toLowerCase().includes(tk.toLowerCase()))
      if (okItems) tileDone++
      else lastTileErr = text.slice(0, 160) || '服务器没回话'
    }
    // 实体（物品展示框等）：用 /summon，再按实体表核对真的出现了
    let entDone = 0
    let entNbtOk = 0
    let lastEntErr = null
    for (const e of entities) {
      const type = e.id.replace(/^minecraft:/, '')
      // 实体的 NBT（自定义名、展示框里的物品…）跟过去；Pos/UUID/Motion 这些由服务器给
      let payload = ''
      const rawNbt = e.raw?.value?.nbt
      if (rawNbt?.value) {
        const skip = new Set(['Pos', 'Motion', 'UUID', 'UUIDMost', 'UUIDLeast', 'id', 'Rotation'])
        const fields = {}
        for (const [k, v] of Object.entries(rawNbt.value)) {
          if (skip.has(k)) continue
          fields[k] = v
        }
        if (Object.keys(fields).length) {
          const s = snbtTyped({ type: 'compound', value: fields })
          if (s !== '{}') payload = ` ${s}`
        }
      }
      b.chat(`/summon ${type} ${bx + e.x + 0.5} ${by + e.y} ${bz + e.z + 0.5}${payload}`)
      await sleep(400)
      // 有 NBT 就再问一次服务器：实体数据真的带上去了吗（没有 NBT 就只按出现核对）
      if (payload) {
        const reply = await askServer(b, `/data get entity @e[type=${type},limit=1,sort=nearest]`, 800)
        const text = reply.join(' ')
        const tokens = []
        const nameMatch = payload.match(/CustomName:"([^"]+)"/)
        if (nameMatch) tokens.push(nameMatch[1])
        const itemMatch = payload.match(/id:"minecraft:([a-z_]+)"/)
        if (itemMatch) tokens.push(itemMatch[1])
        const ok = /has the following entity data/i.test(text) && tokens.every((t) => text.includes(t))
        if (ok) entNbtOk++
        else lastEntErr = text.slice(0, 160) || '服务器没回话'
      }
      const target = new Vec3(bx + e.x + 0.5, by + e.y, bz + e.z + 0.5)
      const found = Object.values(b.entities || {}).some(
        (ent) => ent && ent.name === type && ent.position.distanceTo(target) < 2.5,
      )
      if (found) entDone++
    }
    if (sent > 0) {
      const evidence = `方块 ${ok}，属性 ${propsOk}/${propsTotal}，方块实体 ${tileDone}/${tiles.length}，实体 ${entDone}/${entities.length}`
      emit({
        type: 'build',
        what: `${String(args.note || `按图纸建了 ${ok} 块（${src}）`)}（${evidence}）`,
        detail: {
          source: src,
          blocks: ok,
          props: `${propsOk}/${propsTotal}`,
          tiles: `${tileDone}/${tiles.length}`,
          entities: `${entDone}/${entities.length}`,
        },
        world: dim(),
        pos: posArr(),
        shot: shoot(16),
      })
    }
    return {
      engine,
      source: src,
      size: sizeArr,
      total: list.length,
      fromIndex,
      batch: batch.length,
      sent,
      already,
      verified: ok,
      propsOk,
      propsTotal,
      tileTotal: tiles.length,
      tileDone,
      lastTileErr,
      entTotal: entities.length,
      entDone,
      entNbtOk,
      lastEntErr,
      origin: [bx, by, bz],
      nextIndex,
      upgraded: upgradedNote,
      note:
        [
          upgradedNote,
          nextIndex != null ? `这一批 ${batch.length} 块，下一批从 fromIndex=${nextIndex} 继续` : null,
        ]
          .filter(Boolean)
          .join('；') || null,
    }
  }

  const needByBlock = new Map()
  for (const it of batch) needByBlock.set(it.name, (needByBlock.get(it.name) ?? 0) + 1)
  const short = []
  for (const [name, n] of needByBlock) {
    const have = inventoryCounts().get(name) ?? 0
    if (have < n) short.push(`${name}：要 ${n}，有 ${have}`)
  }
  if (short.length) {
    return {
      engine: 'hand',
      source: src,
      total: list.length,
      batch: batch.length,
      placed: 0,
      skipped: 0,
      failed: 0,
      unplaced: batch.length,
      shortage: short,
      note: `材料不够，一块都没放（差：${short.join('；')}）`,
    }
  }
  let placed = 0
  let skipped = 0
  let failed = 0
  let firstErr = null
  for (const it of batch) {
    const cur = b.blockAt(new Vec3(bx + it.x, by + it.y, bz + it.z))
    if (cur && !['air', 'cave_air', 'void_air'].includes(cur.name)) {
      skipped++
      continue
    }
    try {
      await place({ x: bx + it.x, y: by + it.y, z: bz + it.z, item: it.name, fast: true })
      placed++
    } catch (e) {
      failed++
      if (!firstErr) firstErr = String(e?.message ?? e)
    }
  }
  if (placed > 0) {
    emit({ type: 'build', what: String(args.note || `按图纸手放了 ${placed} 块（${src}）`), world: dim(), pos: posArr(), shot: shoot(16) })
  }
  return {
    engine: 'hand',
    source: src,
    total: list.length,
    batch: batch.length,
    placed,
    skipped,
    failed,
    unplaced: batch.length - placed - skipped - failed,
    firstErr,
    origin: [bx, by, bz],
  }
}

// 2026-12-04：以 / 开头在 Minecraft 里是服务器命令（/give /tp /kill /ban …）。
// 「说一句话」的工具不该顺手带出命令执行；要真执行，必须显式给 allowCommand。
// 评审复核补：allowCommand 也不是全放行——这几个是管理员级命令，误传会伤服务器/别人。
const DANGEROUS_COMMANDS = /^\/(?:kill|ban|pardon|op|deop|stop|whitelist|save-all|save-off|reload|kick|difficulty|gamerule|setworldspawn)\b/i
// 导出给回归测试用（不参与运行时逻辑）
export { DANGEROUS_COMMANDS }
function say(args = {}) {
  const b = need()
  const t = String(args.text ?? '').trim()
  if (!t) throw new Error('要说什么？')
  if (t.startsWith('/')) {
    if (args.allowCommand !== true) {
      throw new Error(
        '这句话以 / 开头，会被服务器当成命令（/give、/tp、/kill 等）。' +
        '只想说话请去掉开头的 /；确实要执行命令，请显式传 allowCommand:true。'
      )
    }
    if (DANGEROUS_COMMANDS.test(t)) {
      throw new Error('这条是管理员级命令（/kill /ban /op /stop 等），即使 allowCommand:true 也不放行；要执行请人工在游戏里做。')
    }
  }
  b.chat(t.slice(0, 250))
  return { text: t.slice(0, 60), command: t.startsWith('/') }
}

function leave() {
  if (!bot) return { wasConnected: false }
  emit({ type: 'leave', what: '下线', world: dim(), pos: posArr() })
  manualQuit = true
  try {
    viewerServer?.close?.()
  } catch {
    /* 忽略 */
  }
  viewerServer = null
  try {
    bot.quit()
  } catch {
    /* 忽略 */
  }
  bot = null
  return { wasConnected: true }
}

const handlers = {
  join,
  state,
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
  buildfile: buildFile,
  room: makeRoom,
  say,
  leave,
  ping: async () => ({ pong: true }),
}

process.stdin.setEncoding('utf8')
let buf = ''
process.stdin.on('data', (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    const { id, cmd, args } = msg
    // 紧急通道：心跳与取消不排队。否则一条 60 秒的 walk 会把心跳堵住 → 误判僵死。
    if (cmd === 'ping') {
      out({ id, ok: true, result: { pong: true } })
      continue
    }
    if (cmd === 'cancel') {
      let stopped = false
      try {
        if (autoState) autoState.aborted = '被取消'
        bot?.pathfinder?.stop()
        bot?.pathfinder?.setGoal(null)
        stopped = Boolean(bot)
      } catch {
        /* 忽略 */
      }
      out({ id, ok: true, result: { stopped } })
      continue
    }
    // 串行执行：避免 join 与 walk 抢同一个 bot
    queue = queue.then(async () => {
      // 先报「开始执行」：父进程的计时器从这一刻起算，排队等前面的命令不算超时
      out({ id, started: true })
      const fn = handlers[cmd]
      if (!fn) return out({ id, ok: false, error: `不认识的命令：${cmd}` })
      try {
        const result = await fn(args ?? {})
        out({ id, ok: true, result })
      } catch (e) {
        out({ id, ok: false, error: String(e?.message ?? e) })
      }
    })
  }
})
process.stdin.on('end', () => process.exit(0))
process.on('uncaughtException', (e) => emit({ type: 'error', what: `身体内部异常：${e?.message ?? e}` }))
