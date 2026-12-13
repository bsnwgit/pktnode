import { useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { api, NodeSummary, NodeStatus, GroupInfo } from '../api/client'
import { useAuth } from '../store/auth'
import HelpButton from '../components/HelpButton'

const STATUS_STYLES: Record<string, string> = {
  online:        'bg-green-900/40 text-green-400 border border-green-700/40',
  offline:       'bg-red-900/40 text-red-400 border border-red-700/40',
  stale:         'bg-yellow-900/40 text-yellow-400 border border-yellow-700/40',
  pending:       'bg-gray-800 text-white border border-gray-700',
  decommissioned:'bg-gray-800 text-white border border-gray-700',
}

const STATUS_FILTERS: Array<{ value: NodeStatus | ''; label: string; gapBefore?: boolean }> = [
  { value: '',       label: 'All' },
  { value: 'online', label: 'Online' },
  { value: 'offline',label: 'Offline' },
  { value: 'stale',  label: 'Stale' },
  { value: 'pending',label: 'Pending' },
  { value: 'decommissioned', label: 'Decommissioned', gapBefore: true },
]

function fmtRelative(ts: string | null): string {
  if (!ts) return 'never'
  const utc = ts.includes('T') || ts.endsWith('Z') ? ts : ts.replace(' ', 'T') + 'Z'
  const diffSec = Math.max(0, (Date.now() - new Date(utc).getTime()) / 1000)
  if (diffSec < 60) return 'just now'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`
  return `${Math.floor(diffSec / 86400)}d ago`
}

function fmtBytes(gb: number | null): string {
  if (gb === null || gb === undefined) return '—'
  return `${gb.toFixed(0)} GB`
}

export default function Nodes() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const [searchParams, setSearchParams] = useSearchParams()
  const statusFilter = (searchParams.get('status') as NodeStatus | null) ?? ''
  const [q, setQ] = useState('')
  const [nodes, setNodes] = useState<NodeSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [groups, setGroups] = useState<GroupInfo[]>([])
  const [assigningGroup, setAssigningGroup] = useState(false)
  const [latestAgentVersion, setLatestAgentVersion] = useState<string | null>(null)
  const [pushingUpdate, setPushingUpdate] = useState(false)
  const [checkingInBulk, setCheckingInBulk] = useState(false)
  const canAct = user?.role === 'admin' || user?.role === 'analyst'

  const load = async () => {
    setLoading(true)
    try {
      setNodes(await api.getNodes({ status: statusFilter || undefined, q: q || undefined }))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load(); setSelected(new Set()) }, [statusFilter])
  useEffect(() => { if (canAct) api.getGroups().then(setGroups).catch(() => {}) }, [canAct])
  useEffect(() => { if (canAct) api.getLatestAgentVersion().then(r => setLatestAgentVersion(r.version)).catch(() => {}) }, [canAct])

  const outdatedCount = nodes.filter(n =>
    n.status !== 'decommissioned' && latestAgentVersion && n.agent_version && n.agent_version !== latestAgentVersion
  ).length

  const pushUpdateToSelected = async () => {
    const targets = nodes.filter(n => selected.has(n.id))
    if (targets.length === 0) return
    const names = targets.map(n => n.display_name || n.hostname).join(', ')
    if (!confirm(
      `Push the agent update to ${targets.length} node${targets.length === 1 ? '' : 's'}?\n\n${names}\n\n` +
      'Each agent downloads the current release and restarts itself on its next check-in.'
    )) return
    setPushingUpdate(true)
    try {
      await api.pushAgentUpdate({ node_ids: [...selected] })
      setSelected(new Set())
    } finally {
      setPushingUpdate(false)
    }
  }

  const pushUpdateToAllOutdated = async () => {
    if (outdatedCount === 0) return
    if (!confirm(
      `Push the agent update to all ${outdatedCount} outdated node${outdatedCount === 1 ? '' : 's'}?\n\n` +
      'Each agent downloads the current release and restarts itself on its next check-in.'
    )) return
    setPushingUpdate(true)
    try {
      await api.pushAgentUpdate({ all: true, outdated_only: true })
    } finally {
      setPushingUpdate(false)
    }
  }

  const deletePermanently = async (id: number, hostname: string) => {
    if (!confirm(
      `Permanently delete ${hostname}?\n\n` +
      'This removes the node and ALL of its history — metrics, commands, and alerts included. ' +
      'This cannot be undone.'
    )) return
    await api.deleteNode(id)
    await load()
  }

  const selectableNodes = nodes.filter(n => n.status !== 'decommissioned')
  const allSelected = selectableNodes.length > 0 && selectableNodes.every(n => selected.has(n.id))

  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(selectableNodes.map(n => n.id)))
  }

  const toggleOne = (id: number) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const bulkPowerAction = async (action: 'reboot' | 'shutdown') => {
    const targets = nodes.filter(n => selected.has(n.id))
    if (targets.length === 0) return
    const names = targets.map(n => n.display_name || n.hostname).join(', ')
    if (!confirm(
      `${action === 'reboot' ? 'Reboot' : 'Shut down'} ${targets.length} node${targets.length === 1 ? '' : 's'}?\n\n` +
      `${names}\n\n` +
      `This will ${action} each node the next time it checks in. ` +
      'Any unsaved work on those machines will be lost. Make sure that\'s intended.'
    )) return
    await Promise.all(targets.map(n => api.queueCommand(n.id, action, {})))
    setSelected(new Set())
  }

  const checkinNowBulk = async () => {
    const targets = nodes.filter(n => selected.has(n.id))
    if (targets.length === 0) return
    setCheckingInBulk(true)
    try {
      const results = await Promise.allSettled(targets.map(n => api.checkinNow(n.id)))
      const failed = results.filter(r => r.status === 'rejected').length
      if (failed > 0) {
        alert(`${failed} of ${targets.length} node${targets.length === 1 ? '' : 's'} couldn't be reached — likely offline or on an agent build that predates this feature.`)
      }
      setTimeout(() => { load() }, 3000)
    } finally {
      setCheckingInBulk(false)
    }
  }

  const bulkAssignGroup = async (groupName: string) => {
    const targets = nodes.filter(n => selected.has(n.id) && !n.tags.includes(groupName))
    setAssigningGroup(true)
    try {
      await Promise.all(targets.map(n => api.updateNode(n.id, { tags: [...n.tags, groupName] })))
      setSelected(new Set())
      await load()
    } finally {
      setAssigningGroup(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <h1 className="text-xl font-bold text-white">Nodes</h1>
          <HelpButton title="Nodes — How It Works">
            <p>Every enrolled agent is a node here. Status is computed live from the last check-in time against the offline/stale thresholds in Settings → Data — enroll new machines under Settings → Enrollment.</p>
            <p><span className="text-gray-300 font-medium">Decommissioned</span> nodes are hidden from every other tab — they keep their metrics/command/alert history but drop out of the live-asset view. Delete permanently from there when you're done reviewing.</p>
          </HelpButton>
        </div>
        <div className="flex items-center gap-2">
          {canAct && latestAgentVersion && (
            <div className="flex items-center gap-2 text-xs text-white">
              <span>Latest agent: <span className="font-mono">v{latestAgentVersion}</span></span>
              {outdatedCount > 0 && (
                <button
                  onClick={pushUpdateToAllOutdated}
                  disabled={pushingUpdate}
                  className="text-xs bg-blue-600/20 text-blue-300 hover:bg-blue-600/30 rounded-lg px-3 py-1.5 transition-colors disabled:opacity-50"
                >
                  Update {outdatedCount} outdated agent{outdatedCount === 1 ? '' : 's'}
                </button>
              )}
            </div>
          )}
          <input
            value={q}
            onChange={e => setQ(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && load()}
            placeholder="Search hostname…"
            className="bg-gray-800 border border-gray-700 rounded-lg px-3 py-1.5 text-sm text-white focus:outline-hidden focus:ring-1 focus:ring-blue-500"
          />
        </div>
      </div>

      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-1 bg-gray-900 border border-gray-800 rounded-xl p-1 w-fit overflow-x-auto">
          {STATUS_FILTERS.map(f => (
            <div key={f.value} className="flex items-center">
              {f.gapBefore && <div className="w-px self-stretch bg-gray-700 mx-2" />}
              <button
                onClick={() => setSearchParams(f.value ? { status: f.value } : {})}
                className={`text-sm px-4 py-1.5 rounded-lg whitespace-nowrap transition-colors ${
                  statusFilter === f.value ? 'bg-blue-600/20 text-blue-300 font-medium' : 'text-white hover:text-white'
                }`}
              >
                {f.label}
              </button>
            </div>
          ))}
        </div>

        {canAct && selected.size > 0 && (
          <div className="flex items-center gap-3 bg-gray-900 border border-gray-800 rounded-xl px-4 py-2">
            <span className="text-sm text-white">{selected.size} selected</span>
            <button onClick={() => bulkPowerAction('reboot')} className="text-xs text-white hover:text-white underline">Reboot</button>
            <button onClick={() => bulkPowerAction('shutdown')} className="text-xs text-red-400 hover:text-red-300 underline">Shut Down</button>
            <button onClick={pushUpdateToSelected} disabled={pushingUpdate} className="text-xs text-blue-300 hover:text-blue-200 underline disabled:opacity-50">Update Agent</button>
            <button onClick={checkinNowBulk} disabled={checkingInBulk}
              title="Ask each selected node to check in right now over its live control channel, instead of waiting for its next scheduled check-in"
              className="text-xs text-white hover:text-white underline disabled:opacity-50">
              {checkingInBulk ? 'Checking in…' : 'Check In Now'}
            </button>
            <select
              value=""
              onChange={e => { if (e.target.value) bulkAssignGroup(e.target.value) }}
              disabled={assigningGroup || groups.length === 0}
              title={groups.length === 0 ? 'No groups created yet — create one in Settings → Groups' : undefined}
              className="text-xs bg-gray-800 border border-gray-700 text-white rounded-lg px-2 py-1 disabled:opacity-50"
            >
              <option value="">Assign to group…</option>
              {groups.map(g => <option key={g.name} value={g.name}>{g.name}</option>)}
            </select>
            <button onClick={() => setSelected(new Set())} className="text-xs text-white hover:text-white">Clear</button>
          </div>
        )}
      </div>

      <div className="bg-gray-900 border border-gray-800 rounded-xl overflow-hidden">
        {loading ? (
          <div className="f-tbl-scroll flex items-center justify-center h-24 text-white text-sm">Loading…</div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-800">
                {canAct && (
                  <th className="px-5 py-3 w-8">
                    <input type="checkbox" checked={allSelected} onChange={toggleAll} disabled={selectableNodes.length === 0} />
                  </th>
                )}
                <th className="px-5 py-3 text-left text-xs font-medium text-white">Hostname</th>
                <th className="px-5 py-3 text-left text-xs font-medium text-white">OS</th>
                <th className="px-5 py-3 text-left text-xs font-medium text-white">IP</th>
                <th className="px-5 py-3 text-left text-xs font-medium text-white hidden md:table-cell">Disk free</th>
                <th className="px-5 py-3 text-left text-xs font-medium text-white hidden lg:table-cell">Agent</th>
                <th className="px-5 py-3 text-left text-xs font-medium text-white">Status</th>
                <th className="px-5 py-3 text-left text-xs font-medium text-white">Last check-in</th>
                <th className="px-5 py-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800/50">
              {nodes.map(n => (
                <tr key={n.id} className="hover:bg-gray-800/30 transition-colors">
                  {canAct && (
                    <td className="px-5 py-3">
                      {n.status !== 'decommissioned' && (
                        <input type="checkbox" checked={selected.has(n.id)} onChange={() => toggleOne(n.id)} />
                      )}
                    </td>
                  )}
                  <td className="px-5 py-3 cursor-pointer" onClick={() => navigate(`/nodes/${n.id}`)}>
                    <p className="text-white font-medium">{n.display_name || n.hostname}</p>
                    {n.current_user && <p className="text-xs text-white">{n.current_user}</p>}
                  </td>
                  <td className="px-5 py-3 text-white text-xs capitalize cursor-pointer" onClick={() => navigate(`/nodes/${n.id}`)}>{n.os_type}{n.os_version ? ` ${n.os_version}` : ''}</td>
                  <td className="px-5 py-3 text-white text-xs font-mono cursor-pointer" onClick={() => navigate(`/nodes/${n.id}`)}>{n.ip_address || '—'}</td>
                  <td className="px-5 py-3 text-white text-xs hidden md:table-cell cursor-pointer" onClick={() => navigate(`/nodes/${n.id}`)}>
                    {n.disk_free_gb !== null && n.disk_total_gb ? `${fmtBytes(n.disk_free_gb)} / ${fmtBytes(n.disk_total_gb)}` : '—'}
                  </td>
                  <td className="px-5 py-3 text-xs hidden lg:table-cell cursor-pointer" onClick={() => navigate(`/nodes/${n.id}`)}>
                    {n.agent_version ? (
                      <span className={`font-mono ${latestAgentVersion && n.agent_version !== latestAgentVersion ? 'text-yellow-400' : 'text-white'}`}>
                        v{n.agent_version}
                        {latestAgentVersion && n.agent_version !== latestAgentVersion && (
                          <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded-full bg-yellow-900/40 text-yellow-400 border border-yellow-700/40 font-sans">outdated</span>
                        )}
                      </span>
                    ) : '—'}
                  </td>
                  <td className="px-5 py-3 cursor-pointer" onClick={() => navigate(`/nodes/${n.id}`)}>
                    <span className={`text-xs px-2 py-0.5 rounded-full capitalize ${STATUS_STYLES[n.status] ?? STATUS_STYLES.pending}`}>{n.status}</span>
                  </td>
                  <td className="px-5 py-3 text-white text-xs cursor-pointer" onClick={() => navigate(`/nodes/${n.id}`)}>{fmtRelative(n.last_checkin_at)}</td>
                  <td className="px-5 py-3 text-right">
                    {(n.status === 'decommissioned' || n.status === 'pending') && user?.role === 'admin' && (
                      <button onClick={() => deletePermanently(n.id, n.display_name || n.hostname)}
                        className="text-xs text-red-400 hover:text-red-300 transition-colors">
                        Delete Permanently
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {nodes.length === 0 && (
                <tr><td colSpan={8} className="px-5 py-8 text-center text-sm text-white">No nodes found</td></tr>
              )}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
