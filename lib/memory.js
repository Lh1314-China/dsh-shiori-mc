/**
 * 游戏记忆库 —— 原始现场留在这里，cortex 只收「指针 + 感触」。
 *
 * 目录：
 *   game-memory/events/YYYY-MM-DD.jsonl   原始事件（一行一条）
 *   game-memory/digests/YYYY-MM-DD.md     候选卡（人读）
 *   game-memory/shots/                    截图（P2 起才有）
 *   game-memory/harvested.json            已入 cortex 的 id
 *   game-memory/candidates.json           最近一次萃取的 cortex-ready payload
 *
 * 这个模块不联网、不碰 cortex。写不写 cortex 是主模型的事。
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const NOISE = new Set(['noise'])
const MAX_JOURNAL = 400

export function createMemory({ dir, log = () => {} }) {
  const eventsDir = path.join(dir, 'events')
  const digestsDir = path.join(dir, 'digests')
  const shotsDir = path.join(dir, 'shots')
  const harvestedFile = path.join(dir, 'harvested.json')
  const candidatesFile = path.join(dir, 'candidates.json')

  fs.mkdirSync(eventsDir, { recursive: true })
  fs.mkdirSync(digestsDir, { recursive: true })
  fs.mkdirSync(shotsDir, { recursive: true })

  const dayKey = (d = new Date()) => {
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  }

  // 行号计数器：以前每次 append 都把整个文件读一遍数行（O(n²)，评审标注的那条）。
  // 只有本进程在追加；如果文件被外部工具改小（清理/迁移），size 变小就重新数。
  const lineCounters = new Map()
  function knownLines(file) {
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0
    const rec = lineCounters.get(file)
    if (rec && size >= rec.size) return rec.count
    const count = size ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).length : 0
    lineCounters.set(file, { count, size })
    return count
  }

  /** 追加一条事件；返回它落在哪个文件的第几行（这就是「现场指针」） */
  function event(ev) {
    const day = dayKey(new Date(ev.ts ?? Date.now()))
    const file = path.join(eventsDir, `${day}.jsonl`)
    let line = 1
    try {
      line = knownLines(file) + 1
      // id 里必须带随机段：子进程重开时计数器会归零，只用序号会撞（撞了会被 harvested 误判成已入忆）
      const id = ev.id ?? `evt-${day.replace(/-/g, '')}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
      const row = { id, ...ev, ts: new Date(ev.ts ?? Date.now()).toISOString() }
      fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8')
      lineCounters.set(file, { count: line, size: fs.statSync(file).size })
      return { ...row, file: path.relative(dir, file).replace(/\\/g, '/'), line }
    } catch (e) {
      log(`写事件失败：${e?.message ?? e}`)
      return null
    }
  }

  function readAll() {
    const out = []
    for (const f of fs.readdirSync(eventsDir).filter((n) => n.endsWith('.jsonl')).sort()) {
      const raw = fs.readFileSync(path.join(eventsDir, f), 'utf8').split(/\r?\n/)
      raw.forEach((s, i) => {
        if (!s.trim()) return
        try {
          out.push({ ...JSON.parse(s), _file: f, _line: i + 1 })
        } catch {
          /* 坏行跳过，不炸 */
        }
      })
    }
    return out.sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
  }

  function tail(n = 20) {
    const all = readAll()
    return all.slice(-Math.max(1, Math.min(200, n)))
  }

  /**
   * 按 event id 解析锚点。
   * id 才是真锚点，行号只是提示：文件被重写（清理/迁移/去重）后行号会漂，
   * 但 id 还在，就能自愈到新行；id 不在了才算「锚点失效」。
   */
  function resolveAnchor(id) {
    const hit = readAll().find((e) => e.id === id)
    if (!hit) return { id, found: false }
    return { id, found: true, file: hit._file, line: hit._line, what: hit.what ?? hit.text ?? '' }
  }

  /** 一条事件值不值得记：null = 丢。ownerNames 由插件 config 显式给，公开版默认没有预置操作者。 */
  function judge(ev, ownerNames = []) {
    const t = ev.type ?? 'noise'
    if (NOISE.has(t)) return null
    if (t === 'first') return { importance: 0.8, why: '第一次' }
    if (t === 'milestone') return { importance: 0.7, why: '里程碑' }
    if (t === 'death') return { importance: 0.6, why: '失败也值得记' }
    if (t === 'build') return { importance: 0.55, why: '建了东西' }
    if (t === 'feeling') return { importance: 0.95, why: '我的感触' }
    if (t === 'chat') {
      if (ownerNames.includes(ev.player)) return { importance: 0.65, why: '用户说的' }
      if (/助手|谢谢|一起|好看|喜欢/.test(String(ev.text ?? ev.what ?? ''))) return { importance: 0.5, why: '有情绪或点名' }
      return null
    }
    return null
  }

  function attachmentFor(ev) {
    const rel = ev._file ?? ev.file
    const line = ev._line ?? ev.line
    if (!rel) return null
    const abs = path.join(eventsDir, path.basename(rel))
    if (!fs.existsSync(abs)) return null
    // 有截图就用图，没有就用带行号锚点的事件文件（指针不落空）
    const shot = ev.shot ? path.join(dir, ev.shot) : null
    if (shot && fs.existsSync(shot)) {
      const ext = path.extname(shot).toLowerCase()
      return {
        kind: ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext) ? 'image' : 'file',
        uri: pathToFileURL(shot).href,
        name: path.basename(shot),
      }
    }
    return {
      kind: 'file',
      uri: pathToFileURL(abs).href,
      name: `${path.basename(rel)}#L${line ?? 1}`,
    }
  }

  function buildCandidate(ev, j) {
    const when = String(ev.ts).slice(0, 16).replace('T', ' ')
    const what = ev.what ?? (ev.type === 'chat' ? `${ev.player} 说：${ev.text}` : '(无事)')
    const lines = [`${when} ${what}`]
    if (ev.pos) lines.push(`位置 ${ev.pos.join(', ')}`)
    if (ev.world) lines.push(`世界 ${ev.world}`)
    const att = attachmentFor(ev)
    // 双锚点（评审的核心建议）：text 和 tags 里都写 id，行号仍留在附件名 #Lxx 里。
    // 读记忆时先拿 id 回 mc_anchor 校验，行号漂了能自愈，id 没了才算失效。
    lines.push(`锚点 id=${ev.id}`)
    return {
      id: ev.id,
      why: j.why,
      where: { file: ev._file, line: ev._line },
      payload: {
        text: lines.join(' · '),
        kind: 'observation',
        scope: 'minecraft',
        importance: j.importance,
        tags: ['minecraft', j.why, ...(ev.player ? [ev.player] : []), `evt:${ev.id}`],
        ...(att ? { attachments: [att] } : {}),
      },
    }
  }

  /** 萃取：挑「值得记的」，生成卡片 + cortex-ready payload。不写 cortex。 */
  function harvest({ dryRun = false, ownerNames = [] } = {}) {
    const all = readAll()
    if (!all.length) return { kept: [], dropped: [], cardPath: null, candidatesPath: null }

    let harvested = new Set()
    try {
      if (fs.existsSync(harvestedFile)) harvested = new Set(JSON.parse(fs.readFileSync(harvestedFile, 'utf8')))
    } catch {
      /* 坏了就当成空 */
    }
    const fresh = all.filter((e) => !harvested.has(e.id))

    const kept = []
    const dropped = []
    for (const ev of fresh) {
      const j = judge(ev, ownerNames)
      if (j) kept.push({ ev, j })
      else dropped.push(ev)
    }

    const bySession = new Map()
    for (const k of kept) {
      const key = k.ev.session ?? String(k.ev.ts).slice(0, 10)
      if (!bySession.has(key)) bySession.set(key, [])
      bySession.get(key).push(k)
    }

    const day = dayKey()
    const lines = []
    for (const [session, items] of bySession) {
      lines.push(`# ${day} · ${session}`, '')
      lines.push(`世界：${items[0].ev.world ?? '未知'}`, '')
      items.forEach(({ ev, j }, i) => {
        lines.push(`${i + 1}. **${ev.what ?? (ev.type === 'chat' ? `${ev.player}：${ev.text}` : '(无事)')}**  \`${j.why}\`  · ${ev.ts}`)
        lines.push(`   - 现场：\`${ev._file}#L${ev._line}\``)
        lines.push('')
      })
      lines.push('感触：（待我写 —— 三句以内，主观）', '')
    }
    lines.push(...[
      '---',
      '把上面每张卡写一句感触，然后 cortex_write：',
      '- `scope: "minecraft"`，`importance` 用 candidates.json 里的值',
      '- `attachments` 照抄 candidates.json（事件文件带 #L 行号锚点）',
      '- 写完跑 `harvested` 标记（`mc_digest { mark: true }`）',
    ])

    // 评审审出来的坑：以前一天一张卡，第二次 digest 直接覆盖第一张（旧事件已被 harvested 挡掉，新卡几乎是空的）
    const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '')
    const cardPath = path.join(digestsDir, `${day}-${stamp}.md`)
    const candidatesPath = path.join(dir, `candidates-${day}-${stamp}.json`)
    if (!dryRun) {
      const payload = JSON.stringify(kept.map(({ ev, j }) => buildCandidate(ev, j)), null, 2)
      fs.writeFileSync(cardPath, lines.join('\n'), 'utf8')
      fs.writeFileSync(candidatesPath, payload, 'utf8')
      fs.writeFileSync(candidatesFile, payload, 'utf8') // 最近一次，方便直接抄 id
    }
    return {
      kept,
      dropped,
      cardPath: dryRun ? null : cardPath,
      candidatesPath: dryRun ? null : candidatesPath,
      candidates: kept.map(({ ev, j }) => buildCandidate(ev, j)),
    }
  }

  /** 标记已入 cortex（由主模型在写完 cortex 后调用） */
  function markHarvested(ids) {
    let harvested = new Set()
    try {
      if (fs.existsSync(harvestedFile)) harvested = new Set(JSON.parse(fs.readFileSync(harvestedFile, 'utf8')))
    } catch {
      /* 空 */
    }
    for (const id of ids ?? []) if (id) harvested.add(id)
    fs.writeFileSync(harvestedFile, JSON.stringify([...harvested], null, 2), 'utf8')
    return harvested.size
  }

  return {
    dir,
    eventsDir,
    digestsDir,
    shotsDir,
    event,
    tail,
    readAll,
    resolveAnchor,
    harvest,
    markHarvested,
    judge,
    dayKey,
    MAX_JOURNAL,
  }
}
