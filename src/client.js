const inject = ['sessions', 'uiConversation']
const contentSelector = '[data-conversation-content][data-conversation-session]'
const chatNodeSelector = '[data-chat-node-key][data-chat-flow-kind]'
const chatGroupSelector = '[data-chat-group-key]'
const rowSelector = '[data-chat-node-key]:is([data-chat-flow-kind="user"], [data-chat-flow-kind="steering"])'
const actionSelector = '[data-slot="conversation.chat.node"] [data-clock="start"]'
const bubbleSelector = '[data-message-bubble]'
const editLabel = '编辑消息'
const retryLabel = '重试这一轮'

function element(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

function button(text, className) {
  const control = element('button', className, text)
  control.type = 'button'
  return control
}

function editIcon() {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', 'm10.6 3.3 2.1 2.1M3 13l.6-2.7L11 2.8a1.5 1.5 0 0 1 2.2 2.2l-7.5 7.4L3 13Z')
  svg.append(path)
  return svg
}

function retryIcon() {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const arc = document.createElementNS(ns, 'path')
  arc.setAttribute('d', 'M21 12a9 9 0 1 1-9-9c2.5 0 4.9 1 6.7 2.7L21 8')
  const head = document.createElementNS(ns, 'path')
  head.setAttribute('d', 'M21 3v5h-5')
  svg.append(arc, head)
  return svg
}

function apply(ctx) {
  const { sessions, uiConversation } = ctx
  if (typeof sessions.retainInfo !== 'function' || typeof uiConversation.binding !== 'function') return
  ctx.effect(() => mountEditor(sessions, uiConversation), 'history-message-editor: message actions')
}

function mountEditor(sessions, conversation) {
  const lifetime = new AbortController()
  const { signal } = lifetime
  const style = element('style')
  style.dataset.dshHistoryEditorStyle = ''
  style.textContent = stylesheet
  document.head.append(style)

  const toasts = element('div', 'dsh-history-toast-layer')
  document.body.append(toasts)
  let toast = null
  let toastTimer = 0

  function hideToast() {
    clearTimeout(toastTimer)
    toastTimer = 0
    toast?.remove()
    toast = null
  }

  function notify(text) {
    if (!toast) {
      toast = element('div', 'dsh-history-toast')
      toast.setAttribute('role', 'status')
      toast.addEventListener('click', hideToast)
      toasts.append(toast)
    }
    toast.textContent = text
    clearTimeout(toastTimer)
    toastTimer = setTimeout(hideToast, 6000)
  }

  const controls = new Map()
  const watched = new Map()
  const queueConfirm = new Map()
  let shadowed = new Set()
  let frame = 0
  let editor = null
  let operation = null

  function isMain(sessionId) {
    return (sessions.retainInfo(sessionId).getSnapshot().retainedBy.mainView ?? 0) > 0
  }

  function watch(binding) {
    const initial = binding.eventSource.getSnapshot()
    const record = { revision: initial.revision, ranges: replacementRanges(initial.entries), dispose: null }
    record.dispose = binding.eventSource.subscribe(() => {
      const window = binding.eventSource.getSnapshot()
      if (window.revision === record.revision) return
      const { change } = window
      const rebuild = window.revision !== record.revision + 1 || change.kind === 'replace'
      record.revision = window.revision
      if (rebuild) {
        record.ranges = replacementRanges(window.entries)
        requestSweep()
      } else if (change.kind === 'append' || change.kind === 'prepend') {
        const additions = replacementRanges(change.entries)
        if (additions.length) {
          record.ranges.push(...additions)
          requestSweep()
        }
      }
    })
    watched.set(binding, record)
  }

  function syncVisibility() {
    const nextShadowed = new Set()
    const visited = new Set()
    for (const host of document.querySelectorAll(contentSelector)) {
      const id = host.dataset.conversationSession
      const binding = id && sessions.binding(id)
      if (!binding || !isMain(id)) continue
      visited.add(binding)
      if (!watched.has(binding)) watch(binding)
      const { ranges } = watched.get(binding)
      if (!ranges.length) continue
      const chat = conversation.binding(binding).target('chat').getSnapshot()
      if (!chat) continue
      for (const row of host.querySelectorAll(chatNodeSelector)) {
        if (row.closest(contentSelector) !== host) continue
        const node = chat.nodes.get(row.dataset.chatNodeKey)
        if (node && wasReplaced(ranges, node.anchorSeq)) nextShadowed.add(row)
      }
      for (const group of host.querySelectorAll(chatGroupSelector)) {
        const rows = [...group.querySelectorAll(chatNodeSelector)]
        if (rows.length && rows.every(row => nextShadowed.has(row))) nextShadowed.add(group)
      }
    }
    for (const [binding, record] of watched) {
      if (visited.has(binding)) continue
      record.dispose()
      watched.delete(binding)
    }
    for (const row of shadowed) {
      if (!nextShadowed.has(row)) row.removeAttribute('data-dsh-history-shadowed')
    }
    for (const row of nextShadowed) {
      if (!shadowed.has(row)) row.setAttribute('data-dsh-history-shadowed', '')
    }
    shadowed = nextShadowed
  }

  function recordsFor(row) {
    const host = row.closest(contentSelector)
    const sessionId = host?.dataset.conversationSession
    if (!sessionId || !isMain(sessionId)) return
    const binding = sessions.binding(sessionId)
    if (!binding || binding.session.getSnapshot().subagent) return
    const chat = conversation.binding(binding).target('chat').getSnapshot()
    const node = chat?.nodes.get(row.dataset.chatNodeKey)
    if (node?.kind !== row.dataset.chatFlowKind || !node?.data.messageId ||
        node.data.source?.kind !== 'user' || !Array.isArray(node.data.content)) return
    return { sessionId, binding, node }
  }

  function placeForm(draft, row, actions) {
    const bubble = row.querySelector(bubbleSelector)
    if (draft.bubble !== bubble) {
      draft.bubble?.removeAttribute('data-dsh-history-edit-hidden')
      draft.bubble = bubble
      draft.bubble?.setAttribute('data-dsh-history-edit-hidden', '')
    }
    if (draft.row !== row) {
      draft.row?.removeAttribute('data-dsh-history-editing')
      draft.row = row
    }
    row.setAttribute('data-dsh-history-editing', '')
    if (draft.form.parentElement !== actions.parentElement) {
      actions.before(draft.form)
    }
  }

  function endEdit(focus = false) {
    if (!editor) return
    const draft = editor
    editor = null
    draft.bubble?.removeAttribute('data-dsh-history-edit-hidden')
    draft.row?.removeAttribute('data-dsh-history-editing')
    draft.form.remove()
    if (focus) controls.get(draft.row)?.control.focus({ preventScroll: true })
  }

  function sweep() {
    frame = 0
    if (editor && !isMain(editor.sessionId)) endEdit()
    syncVisibility()
    for (const [row, entry] of controls) {
      const sessionId = row.closest(contentSelector)?.dataset.conversationSession
      if (!row.isConnected || !entry.control.isConnected || !entry.retry.isConnected ||
          sessionId !== entry.sessionId || row.dataset.chatNodeKey !== entry.key ||
          !isMain(sessionId) || shadowed.has(row)) {
        entry.control.remove()
        entry.retry.remove()
        controls.delete(row)
      }
    }
    for (const row of document.querySelectorAll(rowSelector)) {
      if (controls.has(row) || shadowed.has(row)) continue
      const actions = row.querySelector(actionSelector)
      const record = actions && recordsFor(row)
      if (!record) continue
      const reason = findBlockReason(record.node)
      const control = button('', 'dsh-history-edit-trigger')
      control.setAttribute('aria-label', editLabel)
      control.title = reason || editLabel
      if (reason) control.setAttribute('aria-disabled', 'true')
      control.append(editIcon())
      control.addEventListener('click', () => {
        const current = recordsFor(row)
        if (current && !findBlockReason(current.node) && !operation) openEditor(current, row, actions)
      })
      const retry = button('', 'dsh-history-retry-trigger')
      retry.setAttribute('aria-label', retryLabel)
      retry.title = reason || '重试这一轮：覆盖此条及后续对话并重新生成'
      if (reason) retry.setAttribute('aria-disabled', 'true')
      retry.append(retryIcon())
      retry.addEventListener('click', () => {
        const current = recordsFor(row)
        if (!current || findBlockReason(current.node)) return
        if (!operation) void retryRound(current, retry)
      })
      actions.append(control, retry)
      controls.set(row, { control, retry, actions, sessionId: record.sessionId, key: record.node.key })
    }
    if (editor) {
      const entry = [...controls].find(([, entry]) => entry.sessionId === editor.sessionId && entry.key === editor.node.key)
      if (entry) placeForm(editor, entry[0], entry[1].actions)
      refreshChrome(editor)
    }
  }

  function requestSweep() {
    if (!frame) frame = requestAnimationFrame(sweep)
  }

  function affectsPlacement(node) {
    if (!(node instanceof Element)) return false
    // React can replace wrapper/row subtrees. Ignore streaming changes and our own
    // controls; only anchors and their replacement containers need a scan.
    const selector = `${contentSelector}, ${chatNodeSelector}, ${chatGroupSelector}, [data-clock="start"]${editor ? `, ${bubbleSelector}` : ''}`
    return node.matches(selector) || node.querySelector(selector) !== null
  }

  const observer = new MutationObserver(changes => {
    if (changes.some(change => change.type === 'attributes' ||
        [...change.addedNodes, ...change.removedNodes].some(affectsPlacement))) requestSweep()
  })
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-conversation-session', 'data-chat-node-key', 'data-chat-flow-kind'],
  })
  // `list` drives the periodic sweep; a DSH that drops that face still gets a
  // working editor, only without the extra rescan on list changes.
  const unsubscribe = typeof sessions.list?.subscribe === 'function' ? sessions.list.subscribe(() => {
    if (editor && !isMain(editor.sessionId)) endEdit()
    requestSweep()
  }) : () => {}
  requestSweep()

  // Only states the page cannot work around block the action. A running round is
  // not one of them: submitting interrupts it and resends in a single step.
  function unavailable(record) {
    const state = record.binding.session.getSnapshot()
    if (state.openState !== 'open' || state.removed || state.loadingOlder) {
      return '等当前会话的历史加载完成后再试。'
    }
    return ''
  }

  function busy(record) {
    return record.binding.session.getSnapshot().running === true
  }

  function currentHead(binding) {
    return binding.eventSource.getSnapshot().entries.findLast(entry => entry.type === 'event')?.event.seq
  }

  function pristine(draft) {
    return textsEqual(draft.fields.map(field => field.value), draft.initial)
  }

  function syncSave(draft) {
    const idle = draft.save.dataset.busy !== 'busy'
    draft.save.disabled = !idle || pristine(draft)
    draft.form.toggleAttribute('data-pristine', pristine(draft))
  }

  // The footer tells the user what sending costs: a run in progress is stopped
  // first, so the action reads as interrupt-and-resend instead of a plain send.
  // A queued prompt needs one more click, which turns it into a discard.
  function refreshChrome(draft) {
    const interrupting = busy(draft)
    const label = draft.discardQueue
      ? '丢弃并重发'
      : interrupting ? '中断并重发' : '发送'
    const impact = draft.discardQueue
      ? '覆盖此条及后续对话 · 会一并丢弃排队中的输入'
      : interrupting ? '覆盖此条及后续对话 · 发送时先中断当前回复' : '覆盖此条及后续对话'
    if (draft.save.dataset.busy !== 'busy' && draft.save.textContent !== label) draft.save.textContent = label
    if (draft.impact.textContent !== impact) draft.impact.textContent = impact
  }

  function openEditor(record, row, actions) {
    if (editor?.node === record.node && editor.sessionId === record.sessionId) {
      editor.fields[0].focus({ preventScroll: true })
      return
    }
    endEdit()
    const form = element('form', 'dsh-history-editor')
    form.setAttribute('aria-label', editLabel)
    const raw = originalText(record.node.data.content)
    const fields = raw.map((text, index) => {
      const field = element('textarea')
      field.value = text
      field.rows = Math.min(12, Math.max(3, text.split('\n').length))
      field.setAttribute('aria-label', raw.length === 1 ? '消息正文' : `消息正文第 ${index + 1} 段`)
      form.append(field)
      return field
    })
    const status = element('div', 'dsh-history-edit-status')
    status.setAttribute('role', 'status')
    const footer = element('div', 'dsh-history-edit-footer')
    const impact = element('div', 'dsh-history-edit-impact', '覆盖此条及后续对话')
    impact.title = '已执行的工具操作不会回退'
    const bar = element('div', 'dsh-history-edit-buttons')
    const dismiss = button('取消')
    const save = button('发送', 'dsh-history-edit-primary')
    save.setAttribute('aria-label', '发送并重新生成')
    save.title = '覆盖此条及后续对话并重新生成'
    save.type = 'submit'
    bar.append(dismiss, save)
    footer.append(impact, bar)
    form.append(status, footer)
    const draft = {
      ...record, form, fields, status, dismiss, save, impact,
      raw, initial: fields.map(field => field.value),
      row: null, bubble: null, head: currentHead(record.binding), discardQueue: false,
    }
    editor = draft
    placeForm(draft, row, actions)
    status.textContent = unavailable(draft)
    syncSave(draft)
    refreshChrome(draft)
    dismiss.addEventListener('click', () => endEdit(true))
    form.addEventListener('input', () => {
      status.textContent = ''
      syncSave(draft)
    })
    form.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !operation) {
        event.preventDefault()
        event.stopPropagation()
        endEdit(true)
      }
    })
    form.addEventListener('submit', event => {
      event.preventDefault()
      if (!operation && !save.disabled) void submit(draft)
    })
    fields[0].focus({ preventScroll: true })
  }

  function stillEditing(draft) {
    return !signal.aborted && editor === draft && isMain(draft.sessionId) &&
      sessions.binding(draft.sessionId) === draft.binding
  }

  function verifySource(draft) {
    if (!stillEditing(draft)) throw new Error('会话已切换。')
    const reason = unavailable(draft)
    if (reason) throw new Error(reason)
    const contentReason = findBlockReason(draft.node)
    if (contentReason) throw new Error(contentReason)
  }

  async function submit(draft) {
    const { fields, raw, initial, form, status, save, dismiss, binding, node, sessionId } = draft
    const texts = fields.map((field, index) => field.value === initial[index] ? raw[index] : field.value)
    const parts = editedContent(node.data.content, texts)
    // The primary button stays greyed out until the body changes, so this only
    // guards a submit that raced the last input event.
    if (textsEqual(texts, raw)) return
    if (!containsContent(parts)) {
      status.textContent = '消息正文不能为空。'
      return
    }
    // The page never waits for a reply to finish: the host stops whatever is
    // still running before it writes the replacement. The flag below is only a
    // hint about what the page saw, never a gate the host trusts.
    const interrupting = busy(draft)
    const head = currentHead(binding) ?? node.data.seq
    operation = draft
    form.setAttribute('aria-busy', 'true')
    save.dataset.busy = 'busy'
    for (const field of fields) field.readOnly = true
    dismiss.disabled = save.disabled = true
    save.textContent = interrupting ? '中断中…' : '提交中…'
    status.textContent = ''
    let stopped = false
    // Report what actually happens: a reply may still be streaming even when the
    // snapshot said otherwise, and the host is the one that stops it.
    const watch = setInterval(() => {
      if (stopped) return
      if (binding.session.getSnapshot().running) {
        save.textContent = '中断中…'
        status.textContent = '正在中断当前回复…'
        return
      }
      stopped = true
      save.textContent = '提交中…'
      status.textContent = '正在覆盖这条消息…'
      clearInterval(watch)
    }, 200)
    try {
      verifySource(draft)
      const response = await fetch('.' + overridePath, {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId, messageId: node.data.messageId, seq: node.data.seq, head, texts,
          interrupt: interrupting, discardQueue: draft.discardQueue === true,
        }),
      })
      const result = await response.json().catch(() => null)
      if (!response.ok || result?.ok !== true) {
        // A queued prompt the host will not discard on its own: ask again through
        // the action label instead of failing the edit outright.
        if (typeof result?.queued === 'number') {
          draft.discardQueue = true
          refreshChrome(draft)
        }
        throw new Error(result?.error || 'DSH 未确认提交，请查看当前会话状态。')
      }
      if (result?.dropped > 0) notify(`已丢弃 ${result.dropped} 条排队输入。`)
      if (stillEditing(draft)) endEdit()
    } catch (error) {
      if (!stillEditing(draft)) return
      status.textContent = error instanceof Error ? error.message : 'DSH 未确认操作结果。'
    } finally {
      clearInterval(watch)
      operation = null
      form.removeAttribute('aria-busy')
      delete save.dataset.busy
      dismiss.disabled = false
      for (const field of fields) field.readOnly = false
      save.textContent = '发送'
      syncSave(draft)
      refreshChrome(draft)
    }
  }

  async function retryRound(record, control) {
    const reason = unavailable(record)
    if (reason) {
      notify(reason)
      return
    }
    const { binding, node, sessionId } = record
    const interrupting = busy(record)
    const head = currentHead(binding) ?? node.data.seq
    const texts = originalText(node.data.content)
    // The retry trigger has no label to change, so a queued prompt is confirmed
    // by pressing it again within a minute: the first press only reports it.
    const confirmKey = `${sessionId}:${node.key}`
    const discardQueue = (queueConfirm.get(confirmKey) ?? 0) > Date.now() - 60_000
    if (interrupting) notify('正在中断当前回复，然后重试这一轮…')
    operation = { kind: 'retry' }
    control.dataset.busy = 'busy'
    control.setAttribute('aria-busy', 'true')
    control.disabled = true
    try {
      const response = await fetch('.' + overridePath, {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId, messageId: node.data.messageId, seq: node.data.seq, head, texts,
          retry: true, interrupt: interrupting, discardQueue,
        }),
      })
      const result = await response.json().catch(() => null)
      if (!response.ok || result?.ok !== true) {
        if (typeof result?.queued === 'number') queueConfirm.set(confirmKey, Date.now())
        throw new Error(result?.error || 'DSH 未确认提交，请查看当前会话状态。')
      }
      queueConfirm.delete(confirmKey)
      if (result?.dropped > 0) notify(`已丢弃 ${result.dropped} 条排队输入。`)
    } catch (error) {
      if (!signal.aborted) notify(error instanceof Error ? error.message : 'DSH 未确认操作结果。')
    } finally {
      operation = null
      delete control.dataset.busy
      control.removeAttribute('aria-busy')
      control.disabled = false
    }
  }

  return () => {
    lifetime.abort()
    observer.disconnect()
    unsubscribe()
    cancelAnimationFrame(frame)
    endEdit()
    hideToast()
    toasts.remove()
    for (const record of watched.values()) record.dispose()
    for (const row of shadowed) row.removeAttribute('data-dsh-history-shadowed')
    for (const { control, retry } of controls.values()) {
      control.remove()
      retry.remove()
    }
    controls.clear()
    style.remove()
  }
}
