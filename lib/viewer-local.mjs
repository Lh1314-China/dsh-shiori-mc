/**
 * 本地第一视角 viewer。
 *
 * 为什么不用 prismarine-viewer 的 mineflayer 入口：
 *   它的 `http.listen(port)` 不传 host，会绑 0.0.0.0——「在本机看一眼」等于把
 *   助手所在世界的实时视角暴露给整个局域网。这里只复用它的 WorldView 和静态
 *   路由，把 listen 钉在 127.0.0.1。
 */
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'

const requireCjs = createRequire(import.meta.url)

export function startLocalViewer(bot, {
  port = 3007,
  viewDistance = 6,
  firstPerson = false,
  host = '127.0.0.1',
} = {}) {
  const express = requireCjs('express')
  const http = requireCjs('node:http')
  const socketio = requireCjs('socket.io')
  const { WorldView } = requireCjs('prismarine-viewer/viewer')
  const { setupRoutes } = requireCjs('prismarine-viewer/lib/common')

  const app = express()
  const server = http.createServer(app)
  const io = socketio(server, { path: '/socket.io' })
  setupRoutes(app, '')

  const sockets = []
  const primitives = {}
  const viewer = new EventEmitter()

  const broadcast = (ev, payload) => {
    for (const s of sockets) {
      try { s.emit(ev, payload) } catch { /* 单个连接坏了不牵连别人 */ }
    }
  }

  viewer.erase = (id) => {
    delete primitives[id]
    broadcast('primitive', { id })
  }
  viewer.drawBoxGrid = (id, start, end, color = 'aqua') => {
    primitives[id] = { type: 'boxgrid', id, start, end, color }
    broadcast('primitive', primitives[id])
  }
  viewer.drawLine = (id, points, color = 0xff0000) => {
    primitives[id] = { type: 'line', id, points, color }
    broadcast('primitive', primitives[id])
  }
  viewer.drawPoints = (id, points, color = 0xff0000, size = 5) => {
    primitives[id] = { type: 'points', id, points, color, size }
    broadcast('primitive', primitives[id])
  }

  io.on('connection', (socket) => {
    try { socket.emit('version', bot.version) } catch { /* 版本读不到不致命 */ }
    sockets.push(socket)

    const worldView = new WorldView(bot.world, viewDistance, bot.entity.position, socket)
    worldView.init(bot.entity.position)
    worldView.on('blockClicked', (block, face, button) => {
      viewer.emit('blockClicked', block, face, button)
    })

    for (const id in primitives) {
      try { socket.emit('primitive', primitives[id]) } catch { /* 同上 */ }
    }

    const botPosition = () => {
      const packet = { pos: bot.entity.position, yaw: bot.entity.yaw, addMesh: true }
      if (firstPerson) packet.pitch = bot.entity.pitch
      try { socket.emit('position', packet) } catch { /* 同上 */ }
      try { worldView.updatePosition(bot.entity.position) } catch { /* 同上 */ }
    }

    bot.on('move', botPosition)
    worldView.listenToBot(bot)

    socket.on('disconnect', () => {
      try { bot.removeListener('move', botPosition) } catch { /* bot 可能已下线 */ }
      try { worldView.removeListenersFromBot(bot) } catch { /* 同上 */ }
      const i = sockets.indexOf(socket)
      if (i >= 0) sockets.splice(i, 1)
    })
  })

  let closed = false
  viewer.close = () => {
    if (closed) return
    closed = true
    for (const s of sockets.slice()) {
      try { s.disconnect() } catch { /* 已断 */ }
    }
    try { io.close() } catch { /* 已关 */ }
    try { server.close() } catch { /* 已关 */ }
  }

  return new Promise((resolve, reject) => {
    const onError = (err) => {
      try { viewer.close() } catch { /* 收摊失败不掩盖原始错误 */ }
      reject(err)
    }
    server.once('error', onError)
    server.listen(port, host, () => {
      server.removeListener('error', onError)
      viewer.port = server.address()?.port || port
      viewer.url = `http://${host}:${viewer.port}`
      resolve(viewer)
    })
  })
}
