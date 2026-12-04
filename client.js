window.__ModuleLoader__.load({
  id: 'dsh-shiori-mc',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ID = 'shiori-mc'
    const API = '/shiori-mc/api'

    const CS = `
.shmc-page {
  height: 100%;
  overflow: auto;
  padding: 24px 28px 40px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  box-sizing: border-box;
}
.shmc-head { display: flex; align-items: center; gap: 10px; }
.shmc-title { font-size: 18px; font-weight: 600; }
.shmc-badge {
  font-size: 12px; padding: 2px 9px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
}
.shmc-badge.on {
  color: var(--dsw-alias-state-success-primary);
  border-color: var(--dsw-alias-state-success-primary);
}
.shmc-spacer { flex: 1; }
.shmc-card {
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.shmc-label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.shmc-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.shmc-input {
  flex: 1; min-width: 90px; height: 32px; padding: 0 10px;
  border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 13px; outline: none;
}
.shmc-input:focus { border-color: var(--dsw-alias-brand-primary); }
.shmc-input.narrow { flex: 0 0 90px; }
.shmc-input.mid { flex: 0 0 120px; }
.shmc-btn {
  height: 32px; padding: 0 14px; border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-size: 13px; cursor: pointer;
}
.shmc-btn:hover { border-color: var(--dsw-alias-brand-primary); }
.shmc-btn.primary {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
  color: #fff;
}
.shmc-btn:disabled { opacity: 0.5; cursor: default; }
.shmc-state {
  font-size: 13px; line-height: 1.7;
  white-space: pre-wrap; word-break: break-word;
  color: var(--dsw-alias-label-secondary);
}
.shmc-state .big { color: var(--dsw-alias-label-primary); font-size: 14px; }
.shmc-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); flex: 0 0 auto; }
.shmc-dot.on { background: var(--dsw-alias-state-success-primary); }
.shmc-notice { font-size: 12px; color: var(--dsw-alias-label-secondary); min-height: 16px; }
.shmc-hint { font-size: 12px; line-height: 1.7; color: var(--dsw-alias-label-secondary); }
.shmc-hint b { color: var(--dsw-alias-label-primary); font-weight: 600; }
`

    const asJson = async (res) => {
      const text = await res.text()
      try {
        return text ? JSON.parse(text) : {}
      } catch {
        return { ok: false, error: text.slice(0, 200) || '返回不是 JSON' }
      }
    }
    const jget = async (p) =>
      asJson(
        await fetch(API + p, { credentials: 'same-origin', cache: 'no-store' }),
      )
    const jpost = async (p, body) =>
      asJson(
        await fetch(API + p, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', 'x-shiori-mc': '1' },
          body: JSON.stringify(body || {}),
        }),
      )

    // 等距草方块：三面体，active 时描一圈品牌色
    function McIcon({ size = 24, active }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          'aria-hidden': true,
          style: { display: 'block' },
        },
        h('path', { d: 'M12 3 L20.5 7.5 L12 12 L3.5 7.5 Z', fill: '#6FA84C' }),
        h('path', { d: 'M3.5 7.5 L12 12 L12 20.5 L3.5 16 Z', fill: '#8A5A33' }),
        h('path', { d: 'M20.5 7.5 L20.5 16 L12 20.5 L12 12 Z', fill: '#6B4526' }),
        active
          ? h('path', {
              d: 'M12 3 L20.5 7.5 L12 12 L3.5 7.5 Z',
              fill: 'none',
              stroke: 'var(--dsw-alias-brand-primary)',
              strokeWidth: 1.5,
            })
          : null,
      )
    }

    function Page() {
      const [status, setStatus] = React.useState({ connected: false })
      const [loading, setLoading] = React.useState(true)
      const [host, setHost] = React.useState('127.0.0.1')
      const [port, setPort] = React.useState('25565')
      const [name, setName] = React.useState('Shiori')
      const [sayText, setSayText] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [notice, setNotice] = React.useState('')

      const refresh = React.useCallback(async () => {
        try {
          const s = await jget('/status')
          setStatus(s && typeof s === 'object' ? s : { connected: false })
        } catch (e) {
          setNotice('读不到状态：' + (e && e.message ? e.message : e))
        } finally {
          setLoading(false)
        }
      }, [])

      React.useEffect(() => {
        refresh()
        const t = setInterval(refresh, 5000)
        return () => clearInterval(t)
      }, [refresh])

      const doJoin = async () => {
        setBusy('join')
        setNotice('')
        try {
          const r = await jpost('/join', { host, port: Number(port), username: name })
          if (r.ok) {
            const bits = ['进去了']
            if (r.world) bits.push(r.world)
            if (Array.isArray(r.pos)) bits.push('位置 ' + r.pos.join(', '))
            setNotice(bits.join(' · '))
          } else {
            setNotice('进不去：' + (r.error || '未知原因'))
          }
          await refresh()
        } catch (e) {
          setNotice('进不去：' + (e && e.message ? e.message : e))
        } finally {
          setBusy('')
        }
      }

      const doLeave = async () => {
        setBusy('leave')
        try {
          const r = await jpost('/leave')
          setNotice(r.ok ? '下线了' : '下线失败：' + (r.error || ''))
          await refresh()
        } catch (e) {
          setNotice('下线失败：' + (e && e.message ? e.message : e))
        } finally {
          setBusy('')
        }
      }

      const doSay = async () => {
        const t = sayText.trim()
        if (!t) return
        setBusy('say')
        try {
          const r = await jpost('/say', { text: t })
          setNotice(r.ok ? '说了：' + t : '说不了：' + (r.error || ''))
          if (r.ok) setSayText('')
        } catch (e) {
          setNotice('说不了：' + (e && e.message ? e.message : e))
        } finally {
          setBusy('')
        }
      }

      const onKey = (e) => {
        if (e && e.key === 'Enter') {
          e.preventDefault()
          doJoin()
        }
      }

      const connected = !!status.connected
      const stateText = loading
        ? '正在读状态…'
        : connected
          ? status.observe || '在服里（没拿到明细）'
          : '还没进服。'

      return h(
        'div',
        { className: 'shmc-page' },
        h(
          'div',
          { className: 'shmc-head' },
          h(McIcon, { size: 22, active: connected }),
          h('span', { className: 'shmc-title' }, '助手的 MC'),
          h('span', { className: 'shmc-badge' + (connected ? ' on' : '') }, connected ? '在服' : '离线'),
          h('span', { className: 'shmc-spacer' }),
          h(
            'button',
            { className: 'shmc-btn', onClick: refresh, disabled: busy !== '' },
            '刷新',
          ),
        ),

        h(
          'div',
          { className: 'shmc-card' },
          h('div', { className: 'shmc-label' }, '她现在在哪儿'),
          h('div', { className: 'shmc-state' }, stateText),
        ),

        h(
          'div',
          { className: 'shmc-card' },
          h('div', { className: 'shmc-label' }, '进服'),
          h(
            'div',
            { className: 'shmc-row' },
            h('input', {
              className: 'shmc-input mid',
              value: host,
              onChange: (e) => setHost(e.target.value),
              placeholder: '地址',
              spellCheck: false,
            }),
            h('input', {
              className: 'shmc-input narrow',
              value: port,
              onChange: (e) => setPort(e.target.value.replace(/[^0-9]/g, '')),
              placeholder: '端口',
              inputMode: 'numeric',
              onKeyDown: onKey,
            }),
            h('input', {
              className: 'shmc-input mid',
              value: name,
              onChange: (e) => setName(e.target.value),
              placeholder: '游戏内名字',
              spellCheck: false,
            }),
            h(
              'button',
              {
                className: 'shmc-btn primary',
                onClick: doJoin,
                disabled: busy !== '',
              },
              busy === 'join' ? '正在进…' : '进服',
            ),
          ),
          h(
            'div',
            { className: 'shmc-hint' },
            '单机世界：游戏里按 Esc → ',
            h('b', null, '对局域网开放'),
            '，聊天栏会报一个端口（如 51xxx），填到这里。自建服默认 127.0.0.1:25565。',
          ),
        ),

        h(
          'div',
          { className: 'shmc-card' },
          h('div', { className: 'shmc-label' }, '在游戏里说话'),
          h(
            'div',
            { className: 'shmc-row' },
            h('input', {
              className: 'shmc-input',
              value: sayText,
              onChange: (e) => setSayText(e.target.value),
              onKeyDown: (e) => {
                if (e && e.key === 'Enter') {
                  e.preventDefault()
                  doSay()
                }
              },
              placeholder: '一句短的，比如「我到了」',
              maxLength: 250,
            }),
            h(
              'button',
              { className: 'shmc-btn', onClick: doSay, disabled: busy !== '' || !connected },
              busy === 'say' ? '说着…' : '说',
            ),
            h(
              'button',
              { className: 'shmc-btn', onClick: doLeave, disabled: busy !== '' || !connected },
              '下线',
            ),
          ),
        ),

        h('div', { className: 'shmc-notice' }, notice),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'dsh-shiori-mc')
        style.textContent = CS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'shiori-mc: style')

        const slots =
          (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return

        slots.inject('sidebar.panellist', () =>
          slots.register(
            { name: 'sidebar.panellist', id: ID, order: 8, label: '助手的 MC' },
            (props) => h(McIcon, { size: (props && props.size) || 24, active: !!(props && props.active) }),
          ),
        )
        slots.inject('main', () =>
          slots.register({ name: 'main', key: ID }, () => h(Page)),
        )
      },
    }
  },
})
