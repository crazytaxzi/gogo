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
      method: 'POST', redirect: 'error', cache: 'no-store', credentials: 'omit',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(payload)
    })
    const data = await response.json()
    if (!response.ok) {
      if (response.status === 401 || data.error === 'FORBIDDEN') throw Error('Open the latest local Control Center link.')
      throw Error(data.error || 'Request failed')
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
  if (!iso) return 'No observation'
  const seconds = Math.floor((Date.now() - Date.parse(iso)) / 1000)
  if (seconds < -2) return 'Check clock'
  if (seconds < 60) return Math.max(0, seconds) + 's ago'
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago'
  return Math.floor(seconds / 3600) + 'h ago'
}

function renderOverview({ machine, heart, tools, memory, updatedAt, uptimeSeconds }) {
  const game = machine === 'GamePC'
  const { service, internet, peer } = heart.evidence
  const count = tools.filter(tool => tool.enabled && !tool.conflict).length
  const ram = Math.round(100 * (1 - memory.availableBytes / memory.totalBytes))
  for (const [pc, local] of [['game', game], ['stream', !game]]) {
    $(pc + 'Status').textContent = local ? 'Local  ·  RAM ' + ram + '%' : 'Peer status unknown'
    $(pc + 'Age').textContent = local ? 'Updated ' + age(updatedAt) : 'No snapshot'
  }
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
    row.append(label, game ? cell : unknown, game ? unknown : cell)
    $('health').append(row)
  }
  $('observed').textContent = machine + '  ·  Last service observation  ·  ' +
    (heart.observedAt ? heart.observedAt.replace('T', ' ').slice(0, 19) + ' UTC' : 'None recorded')
}

function start() {
  const request = connect()
  let snapshot
  let busy = false
  const nav = { Overview: $('homeNav'), Toolbox: $('toolsNav'), Activity: $('activityNav') }

  function page(name) {
    for (const [key, button] of Object.entries(nav)) {
      if (name === key) button.setAttribute('aria-current', 'page')
      else button.removeAttribute('aria-current')
    }
    $('title').textContent = name
    $('overview').hidden = name !== 'Overview'
    $('tools').hidden = name !== 'Toolbox'
    $('events').hidden = name === 'Toolbox'
    $('eventsTitle').textContent = name === 'Overview' ? 'Recent activity' : 'Activity log'
    $('viewAll').hidden = name !== 'Overview'
    if (snapshot) activity()
  }

  function activity() {
    const { activity, machine } = snapshot
    const recent = !$('overview').hidden
    const entries = activity.filter(e => matches($('query').value, e.action, e.detail, e.at, machine))
    const log = $('log')
    log.replaceChildren()
    for (const { at, action, detail } of entries.slice(0, recent ? 3 : entries.length)) {
      const row = element('div', '', 'entry')
      const time = element('time', (recent ? at.slice(11,19) : at.slice(0,19).replace('T',' ')) + ' UTC')
      time.dateTime = at
      time.title = at
      row.append(time, element('strong', machine, machine === 'GamePC' ? 'game' : 'stream'),
        element('span', [action, detail].filter(Boolean).join(' · ')))
      log.append(row)
    }
    if (!entries.length) log.append(element('p', activity.length ? 'No matching activity.' : 'No activity recorded.'))
  }

  function catalog() {
    const { machine, tools } = snapshot
    const list = $('catalog')
    $('toolsTitle').textContent = machine + ' tools'
    list.replaceChildren()
    for (const { title, description, id, enabled, revision, conflict } of tools) {
      if (!matches($('search').value, title, id, description)) continue
      const row = element('article', '')
      const text = element('div', '')
      text.append(element('strong', title), element('code', id), element('p', description))
      row.append(text)
      if (conflict) row.append(element('strong', 'Conflict', 'bad'))
      else {
        const action = enabled ? 'disable' : 'enable'
        const button = element('button', enabled ? 'Disable' : 'Enable')
        button.setAttribute('aria-label', button.textContent + ' ' + id)
        button.dataset.tool = id
        button.onclick = () => refresh({ action, id, expectedRevision: revision })
        row.append(element('span', enabled ? 'Enabled' : 'Disabled', enabled ? 'good' : 'unknown'), button)
      }
      list.append(row)
    }
    if (!list.childElementCount) list.append(element('p', tools.length ? 'No matching tools.' : 'No tools registered.'))
  }

  function incident(previousId) {
    const { heart, machine } = snapshot
    const { revision, incidentId, state, held, requested, evidence } = heart
    $('incident').hidden = !incidentId
    if (incidentId !== previousId) showDetails(false)
    if (!incidentId) return
    $('warning').textContent = machine + ' · ' + state.toLowerCase().replaceAll('_', ' ')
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
      incident(previousId)
      catalog()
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
      $('refresh').removeAttribute('aria-busy')
    }
  }

  for (const [name, button] of Object.entries(nav)) button.onclick = () => page(name)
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
    if (snapshot) $(snapshot.machine === 'GamePC' ? 'gameAge' : 'streamAge').textContent = 'Updated ' + age(snapshot.updatedAt)
  }, 1000)
  refresh()
}

start()
