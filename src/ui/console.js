'use strict'

const $ = id => document.getElementById(id)

function connect() {
  const fragment = new URLSearchParams(location.hash.slice(1))
  let token = fragment.get('token')
  history.replaceState(null, '', location.pathname)
  try {
    if (token !== null) sessionStorage.setItem('token', token)
    else token = sessionStorage.getItem('token')
  } catch { /* Private browsing may restrict storage. */ }

  return async (path, payload) => {
    if (!token) throw Error('Open the local Control Center link for this session.')
    const response = await fetch(path, {
      method: payload === undefined ? 'GET' : 'POST', redirect: 'error', cache: 'no-store', credentials: 'omit',
      headers: { ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }), Authorization: 'Bearer ' + token },
      body: JSON.stringify(payload)
    })
    const data = await response.json()
    if (!response.ok) {
      if (response.status === 401 || data.error === 'FORBIDDEN') throw Error('Open the latest local Control Center link.')
      throw Object.assign(Error(data.error || 'Request failed'), { code: data.error })
    }
    return data
  }
}

function matches(query, ...values) {
  return values.join(' ').toLowerCase().includes(query.trim().toLowerCase())
}

function decisions(heart) {
  if (!heart.incidentId) return []
  if (heart.held) return ['release']
  return heart.requested ? ['hold'] : ['hold', 'help']
}

function element(tag, label, classes = '') {
  const node = document.createElement(tag)
  node.textContent = label
  node.className = classes
  return node
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const use = document.createElementNS(svg.namespaceURI, 'use')
  use.setAttribute('href', '#' + name)
  svg.setAttribute('aria-hidden', 'true')
  svg.append(use)
  return svg
}

function age(iso) {
  const observed = Date.parse(iso)
  if (!Number.isFinite(observed)) return 'No observation'
  const elapsed = (Date.now() - observed) / 1000
  const seconds = Math.floor(elapsed)
  if (elapsed < -2) return 'Check clock'
  if (seconds < 60) return Math.max(0, seconds) + 's ago'
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago'
  if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ago'
  return Math.floor(seconds / 86400) + 'd ago'
}

function placement({ localName, peerName, localSide }) {
  return localSide === 'left' ? [localName, peerName] : [peerName, localName]
}

function renderAges({ settings, heart, updatedAt }) {
  const { localSide } = settings.values
  $(localSide + 'Age').textContent = 'Snapshot ' + age(updatedAt)
  $('observed').textContent = 'Last service observation · ' + age(heart.observedAt)
  $('observed').title = heart.observedAt ?? ''
}

function renderOverview(status) {
  const { heart, tools, memory, uptimeSeconds, settings } = status
  const { localName, localSide, serverTitle } = settings.values
  const [left, right] = placement(settings.values)
  $('brandTitle').textContent = serverTitle
  document.title = serverTitle + ' / Control Center / ' + localName
  $('localLabel').textContent = localName
  $('localLabel').className = localSide
  $('localLabel').title = status.machine
  $('leftName').textContent = $('leftHealth').textContent = left
  $('rightName').textContent = $('rightHealth').textContent = right
  const localLeft = localSide === 'left'
  const { service, internet, peer } = heart.evidence
  const count = tools.filter(tool => tool.enabled && !tool.conflict).length
  const ram = Math.round(100 * (1 - memory.availableBytes / memory.totalBytes))
  for (const side of ['left', 'right']) {
    const local = side === localSide
    $(side + 'Status').textContent = local ? 'Local · RAM ' + ram + '%' : 'Peer status unknown'
    if (!local) $(side + 'Age').textContent = 'No snapshot'
  }
  renderAges(status)
  $('linkStatus').textContent = peer === null ? 'Peer link unknown' : peer ? 'Peer observed' : 'Peer unreachable'
  $('line').className = peer === true ? 'linked' : ''
  $('toolCount').textContent = count + ' of ' + tools.length + ' tools enabled'
  $('health').replaceChildren()
  const rows = [
    ['chip', 'MCP service', service, 'Running', 'Down'],
    ['cloud', 'Internet', internet, 'Online', 'Offline'],
    ['link', 'Peer link', peer, 'Reachable', 'Unreachable'],
    ['case', 'Toolbox', !tools.some(t => t.conflict), count + ' enabled', 'Conflict'],
    ['terminal', 'System uptime', null, '', '', Math.floor(uptimeSeconds / 3600) + 'h ' + Math.floor(uptimeSeconds % 3600 / 60) + 'm']
  ]
  for (const [glyph, name, value, good, bad, other] of rows) {
    const row = element('tr', '')
    const label = element('th', name)
    label.scope = 'row'
    label.prepend(icon(glyph))
    const unknown = element('td', 'Unknown', 'unknown')
    const cell = element('td', other ?? (value === null ? 'Unknown' : value ? good : bad),
      other ? 'neutral' : value === null ? 'unknown' : value ? 'good' : 'bad')
    row.append(label, localLeft ? cell : unknown, localLeft ? unknown : cell)
    $('health').append(row)
  }
}

const recoveryIds = ['inspect-status', 'verify-local-service', 'verify-provider-route', 'verify-peer', 'confirm-recovery']

function portableConfig(document) {
  const hasKeys = (value, keys) => value && typeof value === 'object' &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
  if (!hasKeys(document, ['profile', 'recovery', 'version']) || document.version !== 2 ||
      !hasKeys(document.profile, ['localSide', 'compact', 'searchLimit']) ||
      !hasKeys(document.recovery, ['steps'])) return false
  const { localSide, compact, searchLimit } = document.profile
  const { steps } = document.recovery
  return ['left', 'right'].includes(localSide) && typeof compact === 'boolean' &&
    Number.isInteger(searchLimit) && searchLimit >= 1 && searchLimit <= 50 &&
    Array.isArray(steps) && steps.length > 0 && steps.every(step => recoveryIds.includes(step)) &&
    new Set(steps).size === steps.length
}

function toolbox(request, refresh) {
  const prefix = '/api/toolbox/'
  const manifestLimit = 2 * 1024 * 1024
  const fields = ['toolTitle', 'toolDescription', 'toolTags']
  let handlers = []
  let machine
  let inspection
  let origin
  let review
  let stale = false
  let busy = false

  function message(text) {
    $('toolMessage').textContent = text
  }

  function active() {
    const { current, selected } = inspection ?? {}
    return current && !current.conflict && !current.deleted && current.revision === selected?.revision
  }

  function update() {
    const current = inspection?.current
    const selected = inspection?.selected
    const creating = inspection?.creating === true
    const installed = active()
    const handler = handlers.find(item => item.id === selected?.handler)
    const locked = Boolean(review?.pending)
    const editable = !busy && !stale && !locked && (creating || installed)
    $('toolId').readOnly = !creating
    for (const field of fields) $(field).readOnly = !editable
    $('toolHandler').disabled = !editable
    $('reviewTool').disabled = !editable
    $('reloadTool').hidden = !current
    $('reloadTool').disabled = busy || locked
    $('toolVersion').disabled = busy || locked
    $('moreToolVersions').disabled = busy || locked
    $('compareVersion').disabled = busy || !selected || selected.revision === current?.revision
    $('chooseBranch').hidden = !current?.conflict || !inspection.branches.some(item => item.revision === selected?.revision)
    $('chooseBranch').disabled = busy || stale || locked
    $('toolLifecycle').hidden = !installed
    $('disableTool').hidden = !selected?.enabled
    $('enableTool').hidden = Boolean(selected?.enabled)
    for (const id of ['disableTool', 'enableTool', 'deleteTool']) $(id).disabled = busy || stale || locked
    $('toolTest').hidden = !(installed && selected.enabled && handler?.readOnly)
    $('runToolTest').disabled = busy || stale || locked
    $('toolTestNotice').hidden = !(installed && selected.enabled && handler && !handler.readOnly)
    $('toolTestNotice').textContent = $('toolTestNotice').hidden ? '' :
      'This handler writes to the target. Review definition validates its metadata and schema.'
    $('applyTool').disabled = busy || !review || (stale && !locked && review.action !== 'import')
    $('applyTool').textContent = locked ? 'Retry same operation' : 'Apply reviewed change'
    $('cancelToolReview').disabled = busy || locked
    for (const id of ['newTool', 'closeTool', 'importToolbox']) $(id).disabled = busy || locked
    $('exportToolbox').disabled = busy
  }

  function isStale(code) {
    return ['STALE_REVISION', 'CONFLICT', 'DELETED', 'TOOL_DISABLED', 'TOOL_NOT_FOUND'].includes(code)
  }

  async function task(work) {
    if (busy) return
    busy = true
    update()
    try { return await work() }
    catch (error) {
      if (inspection && isStale(error.code)) {
        stale = true
        message('The saved definition changed. Reload the saved revision to continue. Your draft is still visible.')
      } else message('Toolbox request failed. ' + error.message)
    } finally {
      busy = false
      update()
    }
  }

  function clearReview(restoreFocus = false) {
    const from = review?.from
    $('toolReview').hidden = true
    $('toolChanges').textContent = ''
    review = undefined
    if (restoreFocus) from?.focus()
  }

  function markReview(action, args, title, changes, from) {
    review = { action, args, from, operationId: crypto.randomUUID() }
    $('toolReviewHeading').textContent = title + ' · ' + machine
    $('toolChanges').textContent = changes
    $('toolReview').hidden = false
    $('toolReviewHeading').focus()
    message('')
  }

  function format(value) {
    return value === undefined ? '—' : JSON.stringify(value, null, 2)
  }

  function formatDiff(changes) {
    return changes.map(({ field, before, after }) =>
      field + '\nBefore\n' + format(before) + '\nAfter\n' + format(after)).join('\n\n')
  }

  function schema() {
    const handler = handlers.find(item => item.id === $('toolHandler').value)
    $('toolSchemaText').textContent = format(handler?.inputSchema)
  }

  function options(menu, entries, value) {
    menu.replaceChildren()
    for (const [key, label] of entries) {
      const option = element('option', label)
      option.value = key
      menu.append(option)
    }
    menu.value = value
  }

  function revisionOptions() {
    const { current, selected, revisions, branches, nextOffset } = inspection
    const versions = new Map(revisions.map(item => [item.revision, item]))
    if (current) versions.set(current.revision, current)
    if (selected) versions.set(selected.revision, selected)
    for (const branch of branches) versions.set(branch.revision, branch)
    const entries = [...versions].map(([revision, row]) => {
      const state = row.conflict ? 'Conflicted' : row.deleted ? 'Deleted' : row.enabled ? 'Enabled' : 'Disabled'
      const kind = revision === current?.revision ? 'Current' :
        branches.some(item => item.revision === revision) ? 'Branch' : 'Saved'
      return [revision, kind + ' · ' + state + ' · ' + revision.slice(0, 12)]
    })
    options($('toolVersion'), entries, selected?.revision ?? '')
    $('moreToolVersions').hidden = nextOffset == null
  }

  function render(data) {
    inspection = data
    const { selected, current, creating } = data
    $('toolEditor').hidden = false
    $('toolHeading').textContent = creating ? 'New tool' : 'Definition · ' + current.id
    $('toolRevision').textContent = creating ? 'Target · ' + machine :
      'Target · ' + machine + ' · Revision ' + selected.revision
    $('toolHistory').hidden = Boolean(creating)
    if (!creating) revisionOptions()
    $('toolId').value = selected?.id ?? ''
    $('toolTitle').value = selected?.title ?? ''
    $('toolDescription').value = selected?.description ?? ''
    $('toolTags').value = selected?.tags ? JSON.stringify(selected.tags) : ''
    options($('toolHandler'), handlers.map(item => [item.id, item.title + ' (' + item.id + ')']),
      selected?.handler ?? handlers[0]?.id ?? '')
    schema()
    if (selected?.inputSchema) $('toolSchemaText').textContent = format(selected.inputSchema)
    for (const id of ['toolTestResult', 'toolComparison']) {
      $(id).hidden = true
      $(id).textContent = ''
    }
    $('toolArgs').value = '{}'
    clearReview()
    update()
  }

  async function open(id, from) {
    return task(async () => {
      if (review?.pending) return
      if (!handlers.length) handlers = await request(prefix + 'handlers')
      const data = id ? await request(prefix + 'inspect', { id }) : { creating: true }
      if (id && !data.current) throw Error('Definition unavailable.')
      origin = from
      stale = false
      render(data)
      $('toolHeading').focus()
      message('')
    })
  }

  function observe(snapshot) {
    machine = snapshot.machine
    $('toolMachine').textContent = 'Physical target · ' + machine
    if (!inspection?.current || inspection.current.deleted) return
    const current = snapshot.tools.find(row => row.id === inspection.current.id)
    if (current?.revision !== inspection.current.revision) {
      stale = true
      message('The saved definition changed. Reload the saved revision to continue. Your draft is still visible.')
      update()
    }
  }

  $('newTool').onclick = () => open(null, $('newTool'))
  $('closeTool').onclick = () => {
    const id = inspection?.current?.id
    inspection = undefined
    stale = false
    $('toolEditor').hidden = true
    $('toolTestResult').textContent = ''
    clearReview()
    message('')
    const button = id && Array.from($('catalog').querySelectorAll('button')).find(item => item.dataset.tool === id)
    const opener = button || origin || $('newTool')
    opener.focus()
  }
  $('reloadTool').onclick = () => open(inspection.current.id, origin)
  $('toolVersion').onchange = () => task(async () => {
    const { current, revisions, nextOffset } = inspection
    const revision = $('toolVersion').value
    const data = await request(prefix + 'inspect', { id: current.id,
      ...(revision !== current.revision ? { revision } : {}) })
    if (data.current.revision === current.revision) {
      data.revisions = revisions
      data.nextOffset = nextOffset
    }
    stale = false
    render(data)
  })
  $('moreToolVersions').onclick = () => task(async () => {
    const { current, revisions, nextOffset } = inspection
    const page = await request(prefix + 'inspect', { id: current.id, offset: nextOffset })
    if (page.current.revision !== current.revision) throw Object.assign(Error('STALE_REVISION'), { code: 'STALE_REVISION' })
    inspection.revisions = [...revisions, ...page.revisions]
    inspection.nextOffset = page.nextOffset
    revisionOptions()
    if (!page.nextOffset) $('toolVersion').focus()
  })
  $('toolDefinition').oninput = () => {
    if (review?.action === 'edit' || review?.action === 'create') clearReview()
    update()
  }
  $('toolHandler').onchange = schema
  $('toolDefinition').onsubmit = event => {
    event.preventDefault()
    if ($('reviewTool').disabled) return
    return task(async () => {
      const current = inspection.current
      const definition = {
        id: $('toolId').value, title: $('toolTitle').value, description: $('toolDescription').value,
        handler: $('toolHandler').value
      }
      const tags = $('toolTags').value.trim()
      if (tags) {
        try { definition.tags = JSON.parse(tags) } catch { /* Validate the parsed JSON below. */ }
        if (!Array.isArray(definition.tags) || definition.tags.some(tag => typeof tag !== 'string')) {
          throw Error('Enter a JSON array of strings for tags.')
        }
      }
      const diff = await request(prefix + 'diff', { id: definition.id, definition,
        ...(current && { beforeRevision: current.revision }) })
      if (!diff.changes.length) {
        message('No definition changes to apply.')
        return
      }
      markReview(current ? 'edit' : 'create',
        current ? { ...definition, expectedRevision: current.revision } : definition,
        current ? 'Review definition edits' : 'Review new definition', formatDiff(diff.changes), $('reviewTool'))
    })
  }
  $('compareVersion').onclick = () => task(async () => {
    const { current, selected } = inspection
    const diff = await request(prefix + 'diff',
      { id: current.id, beforeRevision: current.revision, afterRevision: selected.revision })
    $('toolComparison').textContent = formatDiff(diff.changes) || 'No differences between the selected revisions.'
    $('toolComparison').hidden = false
    $('toolComparison').focus()
  })
  $('chooseBranch').onclick = () => {
    const { current, selected } = inspection
    markReview('resolve', { id: current.id, expectedRevision: current.revision, choice: selected.revision },
      'Review conflict resolution', current.id + '\nSelected · ' + selected.revision +
      '\nResult · ' + (selected.deleted ? 'Deleted' : selected.enabled ? 'Enabled' : 'Disabled'), $('chooseBranch'))
    update()
  }
  const lifecycle = [
    ['disableTool', 'disable', 'Review comment-disable', 'The definition will be disabled. Its manifest row will begin with #.'],
    ['enableTool', 'enable', 'Review restored enablement', 'The definition will be enabled on this installation.'],
    ['deleteTool', 'delete', 'Review deletion', 'The definition will be deleted and its revision history retained.']
  ]
  for (const [button, action, title, detail] of lifecycle) $(button).onclick = () => {
    const { id, revision } = inspection.current
    markReview(action, { id, expectedRevision: revision }, title, id + '\n' + detail, $(button))
    update()
  }
  $('toolTest').onsubmit = event => {
    event.preventDefault()
    if ($('runToolTest').disabled) return
    return task(async () => {
      $('toolTestResult').hidden = true
      $('toolTestResult').textContent = ''
      let args
      try { args = JSON.parse($('toolArgs').value) } catch { /* Show the same message for any invalid argument object. */ }
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Enter a JSON object for test arguments.')
      const { id, revision } = inspection.current
      const { result } = await request(prefix + 'test', { id, expectedRevision: revision, args })
      $('toolTestResult').textContent = format(result)
      $('toolTestResult').hidden = false
      message('Read-only test completed on ' + machine + '.')
    })
  }
  $('exportToolbox').onclick = () => task(async () => {
    const { manifest } = await request(prefix + 'export')
    const blob = new Blob([manifest], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = element('a')
    link.href = url
    link.download = 'MCP-Toolbox.txt'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    message('Toolbox manifest exported.')
  })
  $('importToolbox').onchange = () => {
    const file = $('importToolbox').files[0]
    $('importToolbox').value = ''
    if (!file) return
    return task(async () => {
      if (file.size > manifestLimit) throw Error('Choose a toolbox manifest up to 2 MiB.')
      const manifest = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      const { revision, changes } = await request(prefix + 'preview-import', { manifest })
      const lines = changes.map(({ id, before, after }) =>
        id + ' · ' + (before ? 'Enabled' : 'Disabled') + ' → ' + (after ? 'Enabled' : 'Disabled'))
      if (!lines.length) {
        message('The manifest matches the toolbox. No changes to apply.')
        return
      }
      markReview('import', { manifest, expectedRevision: revision }, 'Review toolbox import', lines.join('\n'), $('importToolbox'))
    })
  }
  $('cancelToolReview').onclick = () => {
    clearReview(true)
    update()
  }
  $('applyTool').onclick = () => {
    if ($('applyTool').disabled) return
    return task(async () => {
      const { action, args, from, operationId } = review
      let receipt
      try {
        const saved = action === 'import'
          ? await request(prefix + 'import', { args, operationId })
          : await request(prefix + 'action', { action, args, operationId })
        receipt = saved.receipt
      } catch (error) {
        if (!error.code || ['OPERATION_UNKNOWN', 'INTERNAL_ERROR', 'WRITE_IN_PROGRESS'].includes(error.code)) {
          review.pending = true
          message('The outcome is unconfirmed. Retry the same operation ID ' + operationId + '.')
          return
        }
        clearReview()
        if (action === 'import' && error.code === 'STALE_REVISION') {
          message('The toolbox changed after review. Choose the manifest again to review it against the latest revisions.')
          $('importToolbox').focus()
          return
        }
        throw error
      }
      clearReview()
      message('Saved on ' + receipt.target + ' · Receipt ' + receipt.operationId)
      const id = args.id ?? inspection?.current?.id
      if (id) {
        try {
          const data = await request(prefix + 'inspect', { id })
          stale = false
          render(data)
        } catch (error) {
          inspection = undefined
          $('toolEditor').hidden = true
          message('Saved on ' + receipt.target + ' · Receipt ' + receipt.operationId + '. Reload to inspect the definition.')
        }
      }
      await refresh()
      if (!$('toolEditor').hidden) $('toolHeading').focus()
      else from?.focus()
    })
  }

  return { open, observe }
}

function start() {
  const request = connect()
  const toolsEditor = toolbox(request, refresh)
  let snapshot
  let busy = false
  let editingRevision
  let configuration
  let review
  let reviewingFrom
  const form = $('preferences')
  const fields = ['localName', 'peerName', 'peerId', 'serverTitle', 'localSide', 'searchLimit', 'endpoint']
  const editorFields = [...fields, 'compactMode', 'tunnelReference', 'oauthReference', 'recoverySteps']
  const nav = { Overview: $('homeNav'), Toolbox: $('toolsNav'), Activity: $('activityNav'), Settings: $('settingsNav') }

  function writeDraft(profile) {
    for (const key of fields) $(key).value = profile[key]
    $('compactMode').checked = profile.compact
    $('tunnelReference').value = profile.providerRefs.tunnel
    $('oauthReference').value = profile.providerRefs.oauth
    $('recoverySteps').value = profile.recovery.steps.join('\n')
    preview()
  }

  function draft() {
    const values = Object.fromEntries(fields.map(key => [key, $(key).value]))
    return { ...values, version: 2, peerId: values.peerId.trim(),
      searchLimit: $('searchLimit').valueAsNumber, compact: $('compactMode').checked,
      providerRefs: { tunnel: $('tunnelReference').value, oauth: $('oauthReference').value },
      recovery: { steps: $('recoverySteps').value.split('\n').map(step => step.trim()).filter(Boolean) } }
  }

  function settingsMessage(message, focus = false) {
    $('settingsMessage').textContent = message
    if (focus) $('settingsMessage').focus()
  }

  function loadSettings() {
    editingRevision = configuration.revision
    writeDraft(configuration.values)
    closeReview()
    updateEditor()
  }

  function updateEditor() {
    $('routingId').textContent = snapshot.machine
    form.hidden = !configuration
    $('configDocuments').hidden = !configuration
    if (configuration) {
      $('configNotices').textContent = configuration.notices.join(' ')
      $('startupDocument').textContent = configuration.documents['MCP-Startup.json']
      $('recoveryDocument').textContent = configuration.documents['MCP-Recovery.md']
    }
    const stale = configuration && editingRevision !== configuration.revision
    const unavailable = busy || !configuration
    for (const id of [...editorFields, 'cancelSettings', 'previewSettings', 'exportConfig']) $(id).disabled = unavailable
    for (const id of ['saveSettings', 'importConfig']) $(id).disabled = unavailable || stale
    $('restoreSettings').disabled = unavailable || stale || !configuration?.previous
    $('applyConfig').disabled = unavailable || stale || !review || (review.recoveryChanged && !$('reviewRecovery').checked)
    $('cancelReview').disabled = busy
    $('reviewRecovery').disabled = busy
    if (stale) settingsMessage('Settings changed elsewhere. Cancel edits to load the latest saved values before saving again.')
  }

  function preview() {
    const values = draft()
    const names = placement(values)
    $('previewTitle').textContent = values.serverTitle.trim() || 'Server title required'
    $('previewLeft').textContent = names[0].trim() || 'Display name required'
    $('previewRight').textContent = names[1].trim() || 'Display name required'
    $('previewConnection').textContent = (values.compact ? 'Compact MCP interface' : 'Standard MCP interface') +
      ' · ' + (Number.isInteger(values.searchLimit) ? values.searchLimit + ' default search results' : 'Search limit required') +
      ' · Expected peer ID ' + (values.peerId || 'unset')
  }

  function showPreview(open) {
    $('settingsPreview').hidden = !open
    $('previewSettings').setAttribute('aria-expanded', String(open))
    if (open) preview()
  }

  function closeReview(restoreFocus = false) {
    review = undefined
    $('reviewRecovery').checked = false
    $('configReview').hidden = true
    $('reviewChanges').textContent = ''
    $('reviewRecoveryDocument').textContent = ''
    if (restoreFocus) reviewingFrom?.focus()
  }

  function stageReview(kind, candidate, payload, trigger) {
    closeReview()
    const { values, documents } = candidate
    const recoveryChanged = JSON.stringify(values.recovery.steps) !== JSON.stringify(configuration.values.recovery.steps)
    review = { kind, payload, recoveryChanged }
    reviewingFrom = $(trigger)
    const labels = {
      localName: 'Local display name', peerName: 'Peer display name', localSide: 'Local position',
      serverTitle: 'MCP server title', peerId: 'Expected peer ID', searchLimit: 'Default search results',
      compact: 'Compact interface', endpoint: 'Provider MCP endpoint',
      providerRefs: 'Provider references', recovery: 'Recovery steps'
    }
    const display = (key, value) => key === 'providerRefs' ?
      'Tunnel: ' + (value.tunnel || 'unset') + '\nOAuth: ' + (value.oauth || 'unset') :
      key === 'recovery' ? value.steps.map((step, index) => (index + 1) + '. ' + step).join('\n') :
      typeof value === 'boolean' ? (value ? 'On' : 'Off') : value === '' ? 'Unset' : String(value)
    const changes = Object.entries(labels).flatMap(([key, label]) => {
      const before = display(key, configuration.values[key])
      const after = display(key, values[key])
      return before === after ? [] : [label + '\nCurrent\n' + before + '\nProposed\n' + after]
    })
    $('configReviewHeading').textContent = { edit: 'Review configuration edits', restore: 'Review last good settings',
      import: 'Review portable settings import' }[kind]
    $('reviewSummary').textContent = changes.length ? 'Confirm these changes to activate the reviewed configuration.' :
      'The reviewed values match the active configuration.'
    $('reviewChanges').textContent = changes.join('\n\n')
    $('reviewRecoveryRow').hidden = !recoveryChanged
    $('reviewProcedure').hidden = !recoveryChanged
    $('reviewRecoveryDocument').textContent = recoveryChanged ? documents['MCP-Recovery.md'] : ''
    $('configReview').hidden = false
    $('configReviewHeading').focus()
  }

  function configError(error) {
    return {
      INVALID_INPUT: 'Configuration is invalid. Check the field requirements and use unique recovery step IDs.',
      REVIEW_REQUIRED: 'Review and acknowledge the recovery procedure before applying the changes.',
      STALE_REVISION: 'Settings changed elsewhere. Refresh and cancel edits to load the latest saved values.',
      NO_LAST_GOOD: 'There is no last good revision to restore.',
      BODY_TOO_LARGE: 'The configuration exceeds the size limit.',
      INVALID_PORTABLE_FILE: 'Choose a valid version 2 portable settings JSON file of up to 4 KB.'
    }[error.code] || 'Configuration request unconfirmed. Refresh to check the saved revision.'
  }

  async function configTask(task) {
    if (!snapshot || !configuration || busy) return
    busy = true
    updateEditor()
    try {
      await task()
    } catch (error) {
      if (error.code === 'STALE_REVISION') await fetchConfiguration()
      settingsMessage(configError(error), true)
    } finally {
      busy = false
      updateEditor()
    }
  }

  async function prepareReview(kind, input, trigger) {
    if (!configuration || busy || editingRevision !== configuration.revision) return
    closeReview()
    await configTask(async () => {
      const payload = { revision: editingRevision, ...await input() }
      const candidate = await request('/api/config/preview', payload)
      stageReview(kind, candidate, kind === 'restore' ? { revision: payload.revision } : payload, trigger)
    })
  }

  async function applyReview() {
    if (!configuration || $('applyConfig').disabled || !review) return
    let saved = false
    await configTask(async () => {
      const { kind, payload } = review
      const path = { edit: '/api/config', restore: '/api/config/restore', import: '/api/config/import' }[kind]
      const body = kind === 'restore' ? payload : { ...payload, reviewRecovery: $('reviewRecovery').checked }
      configuration = await request(path, body)
      loadSettings()
      showPreview(false)
      saved = true
    })
    if (saved) {
      await refresh()
      if (snapshot && editingRevision === configuration?.revision) {
        settingsMessage('Configuration saved. ' + configuration.notices.join(' '), true)
      }
    }
  }

  async function fetchConfiguration() {
    try {
      configuration = await request('/api/config')
      if (editingRevision === undefined) loadSettings()
    } catch (error) {
      configuration = undefined
      editingRevision = undefined
      closeReview()
      settingsMessage('Configuration unavailable. Refresh to retry. ' + error.message)
    }
  }

  function page(name) {
    for (const [key, button] of Object.entries(nav)) {
      if (name === key) button.setAttribute('aria-current', 'page')
      else button.removeAttribute('aria-current')
    }
    $('title').textContent = name
    $('overview').hidden = name !== 'Overview'
    $('tools').hidden = name !== 'Toolbox'
    $('settings').hidden = name !== 'Settings'
    $('events').hidden = name !== 'Overview' && name !== 'Activity'
    $('eventsTitle').textContent = name === 'Overview' ? 'Recent activity' : 'Activity log'
    $('viewAll').hidden = name !== 'Overview'
    if (snapshot) activity()
  }

  function activity() {
    const { activity, machine, settings } = snapshot
    const { localName, localSide } = settings.values
    const recent = !$('overview').hidden
    const entries = activity.filter(e => matches($('query').value, e.action, e.detail, e.at, machine, localName))
    const log = $('log')
    log.replaceChildren()
    for (const { at, action, detail } of entries.slice(0, recent ? 3 : entries.length)) {
      const row = element('div', '', 'entry')
      const time = element('time', (recent ? at.slice(11,19) : at.slice(0,19).replace('T',' ')) + ' UTC')
      time.dateTime = at
      time.title = at
      row.append(time, element('strong', localName, localSide),
        element('span', [action, detail].filter(Boolean).join(' · ')))
      log.append(row)
    }
    if (!entries.length) log.append(element('p', activity.length ? 'No matching activity.' : 'No activity recorded.'))
  }

  function catalog() {
    const { tools, settings } = snapshot
    const list = $('catalog')
    $('toolsTitle').textContent = settings.values.localName + ' tools'
    list.replaceChildren()
    for (const { title, description, id, enabled, conflict } of tools) {
      if (!matches($('search').value, title, id, description)) continue
      const row = element('article', '')
      const text = element('div', '')
      text.append(element('strong', title), element('code', id), element('p', description))
      row.append(text)
      const button = element('button', 'Inspect')
      button.type = 'button'
      button.setAttribute('aria-label', 'Inspect ' + id)
      button.dataset.tool = id
      button.onclick = () => toolsEditor.open(id, button)
      const state = conflict ? 'Conflict' : enabled ? 'Enabled' : 'Disabled'
      row.append(element('span', state, conflict ? 'bad' : enabled ? 'good' : 'unknown'), button)
      list.append(row)
    }
    if (!list.childElementCount) list.append(element('p', tools.length ? 'No matching tools.' : 'No tools registered.'))
  }

  function incident(previousId) {
    const { heart, settings } = snapshot
    const { revision, incidentId, state, held, requested, evidence } = heart
    $('incident').hidden = !incidentId
    if (incidentId !== previousId) {
      showDetails(false)
      $('incidentProcedure').open = false
    }
    const pinned = heart.recoveryProcedure
    $('incidentProcedure').hidden = !incidentId || !pinned
    $('incidentProcedureText').textContent = pinned?.markdown ?? ''
    $('incidentProcedureDigest').textContent = pinned?.digest ?? ''
    if (!incidentId) return
    $('warning').textContent = settings.values.localName + ' · ' + state.toLowerCase().replaceAll('_', ' ')
    const down = Object.entries(evidence).filter(([,v]) => v === false).map(([key]) => key)
    $('summary').textContent = held ? 'Operator hold active.' : requested ? 'Assistance requested.' :
      down.length ? 'Unavailable · ' + down.join(', ') : 'Waiting for healthy observations.'
    $('evidence').textContent = 'Incident ' + incidentId + ' · Revision ' + revision + ' · Last observed ' +
      (heart.observedAt?.slice(0, 19).replace('T', ' ') ?? 'unknown') + ' UTC. Requesting assistance records a local decision. It does not start a repair.'
    const [action, help] = decisions(heart)
    $('hold').textContent = held ? 'Release hold' : 'Take over'
    $('hold').onclick = () => refresh({ action, incidentId, revision })
    $('help').hidden = !help
    $('help').onclick = () => refresh({ action: help, incidentId, revision })
  }

  function showDetails(open) {
    $('details').hidden = !open
    $('expand').setAttribute('aria-expanded', String(open))
    $('expand').textContent = open ? 'Hide incident' : 'View incident'
  }

  async function refresh(change) {
    if (busy) return
    busy = true
    $('refresh').setAttribute('aria-busy', 'true')
    if (snapshot) updateEditor()
    $('notice').textContent = change ? 'Saving decision…' : 'Refreshing…'
    let result = ''
    try {
      if (change) {
        try {
          await request('/api/action', { ...change, operationId: crypto.randomUUID() })
          result = 'Saved.'
        } catch (err) {
          result = 'Could not confirm change. ' + err.message
        }
      }
      const previousId = snapshot?.heart.incidentId
      snapshot = await request('/api/status', {})
      const tool = document.activeElement.dataset.tool
      renderOverview(snapshot)
      await fetchConfiguration()
      incident(previousId)
      catalog()
      toolsEditor.observe(snapshot)
      activity()
      $('content').hidden = false
      if (tool) Array.from($('catalog').querySelectorAll('button')).find(b => b.dataset.tool === tool)?.focus({ preventScroll: true })
      $('notice').textContent = result
    } catch (err) {
      snapshot = null
      $('content').hidden = true
      $('notice').textContent = result + ' Local status unavailable. ' + err.message
    } finally {
      busy = false
      if (snapshot) updateEditor()
      $('refresh').removeAttribute('aria-busy')
    }
  }

  for (const [name, button] of Object.entries(nav)) button.onclick = () => page(name)
  form.onsubmit = event => {
    event.preventDefault()
    return prepareReview('edit', () => ({ values: draft(), reviewRecovery: false }), 'saveSettings')
  }
  form.oninput = () => {
    preview()
    closeReview()
    updateEditor()
  }
  $('previewSettings').onclick = () => showPreview($('settingsPreview').hidden)
  $('cancelSettings').onclick = () => {
    loadSettings()
    showPreview(false)
    settingsMessage('Draft discarded. Showing saved values.')
  }
  $('restoreSettings').onclick = () => {
    if ($('restoreSettings').disabled) return
    return prepareReview('restore', () => ({ values: configuration.previous, reviewRecovery: false }), 'restoreSettings')
  }
  $('importConfig').onchange = () => {
    const file = $('importConfig').files[0]
    $('importConfig').value = ''
    if (!file) return
    return prepareReview('import', async () => {
      let document
      try {
        if (file.size <= 4096) document = JSON.parse(await file.text())
      } catch { /* The same message covers malformed and unreadable files. */ }
      if (!portableConfig(document)) {
        throw Object.assign(Error('Invalid portable settings file'), { code: 'INVALID_PORTABLE_FILE' })
      }
      return { document, reviewRecovery: false }
    }, 'importConfig')
  }
  $('exportConfig').onclick = () => configTask(async () => {
    const exported = await request('/api/config/export')
    if (!portableConfig(exported)) throw Error('Invalid portable settings')
    const blob = new Blob([JSON.stringify(exported, null, 2) + '\n'], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = element('a')
    link.href = url
    link.download = 'MCP-Settings.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    settingsMessage('Portable settings exported.')
  })
  $('reviewRecovery').onchange = updateEditor
  $('applyConfig').onclick = applyReview
  $('cancelReview').onclick = () => {
    closeReview(true)
    updateEditor()
  }
  $('viewAll').onclick = () => page('Activity')
  $('openTools').onclick = () => page('Toolbox')
  $('menu').onclick = () => {
    const closed = document.body.classList.toggle('collapsed')
    $('menu').setAttribute('aria-expanded', String(!closed))
    $('menu').setAttribute('aria-label', closed ? 'Expand sidebar' : 'Collapse sidebar')
  }
  $('density').onchange = () => document.body.classList.toggle('compact', $('density').value === 'compact')
  $('filter').onclick = () => {
    const input = $('query')
    input.hidden = !input.hidden
    $('filter').setAttribute('aria-expanded', String(!input.hidden))
    if (!input.hidden) input.focus()
    else { input.value = ''; activity() }
  }
  $('query').oninput = activity
  $('search').oninput = catalog
  $('expand').onclick = () => showDetails($('details').hidden)
  $('refresh').onclick = () => refresh()
  setInterval(() => {
    if (snapshot) renderAges(snapshot)
  }, 1000)
  refresh()
}

start()
