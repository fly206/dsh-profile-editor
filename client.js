window.__ModuleLoader__.load({
  id: '@fly206/dsh-profile-editor',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    const NS = 'profileEditor'
    const PANEL_ID = 'profile-editor'
    const BASE = '/dsh-profile-editor'
    const LINE_HEIGHT = 20

    // ---- tiny locale (falls back to keys; host locale is optional here) ----
    const DICT = {
      zh: {
        panel: '配置编辑', title: 'cordis.patch.yml', subtitle: '直接编辑当前 profile 的 patch 文件',
        reset: '重置', undo: '撤销', save: '保存', restart: '重启', loading: '正在读取配置…',
        saved: '已保存', saveFailed: '保存失败', restartScheduled: '已安排重启', restartFailed: '重启失败',
        confirmRestart: '确定用当前启动参数重启 DSH？未保存的修改不会写入。', dirty: '未保存',
        readOnly: '只读', loadFailed: '读取失败', pathLabel: '文件',
      },
      en: {
        panel: 'Config Editor', title: 'cordis.patch.yml', subtitle: "Edit the current profile's patch file directly",
        reset: 'Reset', undo: 'Undo', save: 'Save', restart: 'Restart', loading: 'Loading configuration…',
        saved: 'Saved', saveFailed: 'Save failed', restartScheduled: 'Restart scheduled', restartFailed: 'Restart failed',
        confirmRestart: 'Restart DSH with the current launch arguments? Unsaved edits will not be written.',
        dirty: 'Unsaved', readOnly: 'Read only', loadFailed: 'Load failed', pathLabel: 'File',
      },
    }

    // ---- HTTP helpers (package-private routes owned by our Host half) ----
    async function api(path, options) {
      const response = await fetch(`${BASE}${path}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        ...(options ?? {}),
      })
      let body
      try { body = await response.json() } catch { body = { ok: false, error: `HTTP ${response.status}` } }
      if (!response.ok || body.ok === false) {
        const detail = body.debug ? ` ${JSON.stringify(body.debug)}` : ''
        throw new Error((body.error ?? `HTTP ${response.status}`) + detail)
      }
      return body
    }

    // ---- lightweight YAML highlighting, rendered as React children ----
    // Colours come from theme tokens so nothing depends on an external CSS
    // file. Returning elements (not innerHTML) makes React re-render them on
    // every text change, which a bare dangerouslySetInnerHTML did not do here.
    const HL = {
      comment: { color: 'var(--dsw-alias-label-tertiary)' },
      string: { color: 'var(--dsw-alias-state-success-primary)' },
      bool: { color: 'var(--dsw-alias-state-business-primary)' },
      number: { color: 'var(--dsw-alias-state-warn-primary)' },
      key: { color: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
      punct: { color: 'var(--dsw-alias-label-secondary)' },
      tag: { color: 'var(--dsw-alias-state-error-primary)' },
    }
    function highlightLine(raw, lineNo) {
      const span = (style, text, key) => h('span', { key, style }, text)
      // Full-line comment.
      if (/^\s*#/u.test(raw)) {
        return h('div', { key: lineNo, style: { ...HL.comment, minHeight: LINE_HEIGHT } }, raw || ' ')
      }
      let code = raw
      let comment = ''
      const commentAt = raw.indexOf(' #')
      if (commentAt !== -1) { code = raw.slice(0, commentAt); comment = raw.slice(commentAt) }
      const tokenRe = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\b(?:true|false|null|yes|no)\b)|(-?\b\d+(?:\.\d+)?\b)|([\w@.\/-]+)(:)|(!!?[A-Za-z][\w.]*)/gu
      const nodes = []
      let last = 0
      let match
      let i = 0
      while ((match = tokenRe.exec(code)) !== null) {
        if (match.index > last) nodes.push(code.slice(last, match.index))
        if (match[1]) nodes.push(span(HL.string, match[1], `s${i}`))
        else if (match[2]) nodes.push(span(HL.bool, match[2], `b${i}`))
        else if (match[3]) nodes.push(span(HL.number, match[3], `n${i}`))
        else if (match[4] !== undefined) {
          nodes.push(span(HL.key, match[4], `k${i}`))
          nodes.push(span(HL.punct, match[5], `p${i}`))
        } else if (match[6]) nodes.push(span(HL.tag, match[6], `t${i}`))
        last = match.index + match[0].length
        i += 1
      }
      nodes.push(code.slice(last))
      if (comment) nodes.push(span(HL.comment, comment, 'c'))
      // Every source line must own a 20px line box even when it is empty;
      // an empty <div> has zero height and shifts all later lines away from
      // the textarea (and caret) underneath.
      return h('div', { key: lineNo, style: { minHeight: LINE_HEIGHT } }, raw === '' ? ' ' : nodes)
    }

    function Icon({ size = 20 }) {
      // Simple document+pencil glyph, inherits current colour.
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true },
        h('path', { d: 'M4 4h11l5 5v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z' }),
        h('path', { d: 'M14 4v6h6' }),
        h('path', { d: 'M7 13h7M7 17h5' }))
    }

    function EditorPage(props) {
      const t = (key) => (props.t ? props.t(key) : (DICT.en[key] ?? key))
      const [text, setText] = useState('')
      const [baseline, setBaseline] = useState('')
      const [history, setHistory] = useState([])
      const [status, setStatus] = useState('loading')
      const [notice, setNotice] = useState('')
      const [path, setPath] = useState('cordis.patch.yml')
      const [scrollbar, setScrollbar] = useState({ width: 0, height: 0 })
      const taRef = useRef(null)
      const preRef = useRef(null)
      const gutterRef = useRef(null)

      const load = useCallback(async () => {
        setStatus('loading')
        try {
          const result = await api('/read')
          setText(result.text ?? '')
          setBaseline(result.text ?? '')
          setHistory([])
          setPath(result.path ?? 'cordis.patch.yml')
          setStatus('ready')
        } catch (error) {
          setNotice(`${t('loadFailed')}: ${error.message}`)
          setStatus('error')
        }
      }, [])

      useEffect(() => { void load() }, [load])

      const dirty = text !== baseline

      // The highlight layer and gutter must scroll inside exactly the
      // textarea's client box. Otherwise, when a scrollbar appears, their
      // maximum scrollTop is smaller and the bottom lines drift apart.
      const measureScrollbars = useCallback(() => {
        const ta = taRef.current
        if (!ta) return
        const width = ta.offsetWidth - ta.clientWidth
        const height = ta.offsetHeight - ta.clientHeight
        setScrollbar((prev) => (prev.width === width && prev.height === height ? prev : { width, height }))
      }, [])

      useEffect(() => {
        if (status !== 'ready') return
        measureScrollbars()
        const ta = taRef.current
        const observer = typeof ResizeObserver === 'function' && ta ? new ResizeObserver(measureScrollbars) : null
        observer?.observe(ta)
        window.addEventListener('resize', measureScrollbars)
        return () => {
          observer?.disconnect()
          window.removeEventListener('resize', measureScrollbars)
        }
      }, [status, text, measureScrollbars])

      const pushHistory = useCallback((value) => {
        setHistory((prev) => [...prev.slice(-49), value])
      }, [])

      const onChange = (event) => {
        const next = event.target.value
        pushHistory(text)
        setText(next)
      }

      const doReset = () => {
        pushHistory(text)
        setText(baseline)
        setNotice('')
      }

      const doUndo = () => {
        setHistory((prev) => {
          if (prev.length === 0) return prev
          const last = prev[prev.length - 1]
          setText(last)
          return prev.slice(0, -1)
        })
        setNotice('')
      }

      const doSave = async () => {
        try {
          const result = await api('/save', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text }),
          })
          setBaseline(text)
          setNotice(`${t('saved')}${result.validated === false ? ' (YAML 未校验)' : ''}`)
        } catch (error) {
          setNotice(`${t('saveFailed')}: ${error.message}`)
        }
      }

      const doRestart = async () => {
        // User-initiated, high-risk action: confirm inline (no alert/confirm dialogs).
        if (!props.confirm || !(await props.confirm(t('confirmRestart')))) return
        try {
          await api('/restart', { method: 'POST' })
          setNotice(t('restartScheduled'))
        } catch (error) {
          setNotice(`${t('restartFailed')}: ${error.message}`)
        }
      }

      const syncScroll = useCallback(() => {
        if (preRef.current && taRef.current) {
          preRef.current.scrollTop = taRef.current.scrollTop
          preRef.current.scrollLeft = taRef.current.scrollLeft
        }
        if (gutterRef.current && taRef.current) {
          gutterRef.current.scrollTop = taRef.current.scrollTop
        }
      }, [])

      // Keep the layers aligned after programmatic text changes (reset / undo)
      // and after scrollbar geometry changes.
      useEffect(() => { syncScroll() }, [text, scrollbar, status, syncScroll])

      const highlightedLines = text.split('\n').map((line, idx) => highlightLine(line, idx))

      return h('div', { className: 'pfe-page', style: styles.page },
        h('div', { style: styles.toolbar },
          h('button', { style: styles.btn, onClick: doReset, disabled: status !== 'ready', title: t('reset') }, t('reset')),
          h('button', { style: styles.btn, onClick: doUndo, disabled: history.length === 0, title: t('undo') }, t('undo')),
          h('span', { style: styles.spacer }),
          h('span', { style: { ...styles.badge, opacity: dirty ? 1 : 0.35 } }, dirty ? t('dirty') : ''),
          h('button', { style: { ...styles.btn, ...styles.btnPrimary }, onClick: doSave, disabled: status !== 'ready', title: t('save') }, t('save')),
          h('button', { style: { ...styles.btn, ...styles.btnDanger }, onClick: doRestart, title: t('restart') }, t('restart')),
        ),
        h('div', { style: styles.meta },
          h('span', { style: styles.path }, `${t('pathLabel')}: ${path}`),
          notice ? h('span', { style: styles.notice }, notice) : null,
        ),
        status === 'loading'
          ? h('div', { style: styles.center }, t('loading'))
          : h('div', { style: styles.editorWrap },
              h('div', { ref: gutterRef, 'aria-hidden': true,
                style: { ...styles.gutter, bottom: scrollbar.height, paddingBottom: 12 + scrollbar.height } },
                text.split('\n').map((_, idx) => h('div', { key: idx, style: styles.gutterLine }, String(idx + 1)))),
              h('div', { ref: preRef, 'aria-hidden': true,
                style: { ...styles.pre, right: scrollbar.width, bottom: scrollbar.height } },
                highlightedLines),
              h('textarea', {
                ref: taRef, value: text, onChange, onScroll: syncScroll,
                spellCheck: false, style: styles.textarea, 'aria-label': t('title'),
              }),
            )
      )
    }

    const styles = {
      page: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, boxSizing: 'border-box',
        padding: '16px', gap: '10px', color: 'var(--dsw-alias-label-primary)' },
      toolbar: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      btn: { border: '0.5px solid var(--dsw-alias-border-l2)', borderRadius: 'var(--dsw-radius-sm, 6px)',
        background: 'var(--dsw-alias-interactive-bg)', color: 'var(--dsw-alias-label-primary)',
        padding: '6px 14px', fontSize: '13px', lineHeight: '20px', cursor: 'pointer' },
      btnPrimary: { background: 'var(--dsw-alias-state-business-primary)', color: 'var(--dsw-alias-state-business-primary-foreground)' },
      btnDanger: { background: 'var(--dsw-alias-state-error-tertiary)', color: 'var(--dsw-alias-state-error-primary)' },
      spacer: { flex: 1 },
      badge: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', padding: '0 6px' },
      meta: { display: 'flex', justifyContent: 'space-between', gap: '12px', fontSize: '12px',
        color: 'var(--dsw-alias-label-tertiary)', minHeight: '18px' },
      path: { fontFamily: 'var(--ds-font-family-code, monospace)', overflowWrap: 'anywhere' },
      notice: { color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere' },
      center: { flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
        color: 'var(--dsw-alias-label-secondary)' },
      editorWrap: { position: 'relative', flex: 1, minHeight: 0, border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md, 8px)', overflow: 'hidden', background: 'var(--dsw-alias-bg-body)' },
      // Line-number gutter: fixed to the left, scrolls vertically with the
      // editor. Visually separated by colour + right border.
      gutter: { position: 'absolute', left: 0, top: 0, bottom: 0, width: '48px', boxSizing: 'border-box',
        overflow: 'hidden', padding: '12px 8px 12px 0', textAlign: 'right',
        borderRight: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-elevated, transparent)',
        color: 'var(--dsw-alias-label-tertiary)', userSelect: 'none',
        fontFamily: 'var(--ds-font-family-code, monospace)', fontSize: '13px', lineHeight: `${LINE_HEIGHT}px` },
      gutterLine: { height: LINE_HEIGHT },
      // Highlight layer shares the textarea's viewport box; its left padding
      // is widened to clear the gutter. Scrollbar stays hidden here — the
      // textarea above owns the visible, draggable scrollbars.
      pre: { position: 'absolute', inset: 0, margin: 0, padding: '12px 12px 12px 60px', boxSizing: 'border-box',
        fontFamily: 'var(--ds-font-family-code, monospace)', fontSize: '13px',
        lineHeight: `${LINE_HEIGHT}px`, whiteSpace: 'pre', overflow: 'hidden',
        pointerEvents: 'none', color: 'var(--dsw-alias-label-primary)' },
      // Text area owns the native scrollbars (right + bottom), which are now
      // visible and draggable. Text is transparent; the caret and selection
      // sit exactly over the highlight layer. Left padding clears the gutter.
      textarea: { position: 'absolute', inset: 0, boxSizing: 'border-box', resize: 'none',
        margin: 0, padding: '12px 12px 12px 60px', border: 'none', outline: 'none', background: 'transparent',
        color: 'transparent', caretColor: 'var(--dsw-alias-label-primary)',
        fontFamily: 'var(--ds-font-family-code, monospace)', fontSize: '13px', lineHeight: `${LINE_HEIGHT}px`,
        whiteSpace: 'pre', overflow: 'auto', tabSize: 2 },
    }

    // ---- inline confirmation state shared with the editor via a tiny bus ----
    const confirmListeners = new Set()
    function confirm(message) {
      return new Promise((resolve) => {
        // The inline confirmation bar is registered by WithConfirm on mount.
        // Without a mounted page there is no safe way to ask, so decline.
        const handler = confirmListeners.values().next().value
        if (handler) handler(message, resolve)
        else resolve(false)
      })
    }

    function WithConfirm(injected) {
      // Provide an inline confirm bar rather than a blocking dialog.
      const [pending, setPending] = useState(null)
      useEffect(() => {
        const handler = (message, resolve) => setPending({ message, resolve })
        confirmListeners.add(handler)
        return () => confirmListeners.delete(handler)
      }, [])
      const answer = (value) => {
        pending?.resolve(value)
        setPending(null)
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
        h(EditorPage, { ...injected, confirm }),
        pending ? h('div', { style: { ...styles.toolbar, padding: '10px 16px', borderTop: '0.5px solid var(--dsw-alias-border-l2)' } },
          h('span', { style: { flex: 1, fontSize: '13px' } }, pending.message),
          h('button', { style: styles.btn, onClick: () => answer(false) }, '取消'),
          h('button', { style: { ...styles.btn, ...styles.btnDanger }, onClick: () => answer(true) }, '确定')) : null
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // Register dictionaries so labels follow the host locale; fall back to
        // the inline DICT when a locale service is unavailable in this profile.
        if (ctx.locale?.register) {
          ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'profile-editor: locale')
        }
        const t = (key) => {
          if (ctx.locale?.bind) {
            try { const bound = ctx.locale.bind(NS); if (bound) return bound(key) } catch { /* fall through */ }
          }
          const lang = (ctx.locale?.getLocale?.()?.active ?? 'en')
          const langBase = String(lang).toLowerCase().startsWith('zh') ? 'zh' : 'en'
          return (DICT[langBase] ?? DICT.en)[key] ?? key
        }

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({ t }),
        }, WithConfirm))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 8,
          locale: NS,
          label: () => t('panel'),
        }, function PanelIcon({ size }) {
          return h('span', { style: { display: 'inline-flex', width: size, height: size } }, h(Icon, { size }))
        }))
      },
    }
  },
})
