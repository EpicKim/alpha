import type { AgentMessage, AgentTool } from '@mariozechner/pi-agent-core'
import { Type } from '@mariozechner/pi-ai'
import { Inbox } from './live-agent'
import { forkContext } from './team-context'
import { spawnSpec, spawnSubagent, type Execute, type StartSubagent } from './subagents'

type Turn = Execute
interface Member {
  id: string; owner: string; inbox: Inbox; recipient: () => string; history: () => AgentMessage[]
  memberId?: string; turn?: Turn; tail?: Promise<unknown>
}
type Build = (id: string, context: AgentMessage[], inbox: Inbox, tools: AgentTool[]) => { history: Member['history']; turn: Turn }
const target = Type.String({ minLength: 1 })
const text = Type.String({ minLength: 1, maxLength: 65536 })
const followParams = Type.Object({ agent_id: target, task: text })
const sendParams = Type.Object({ agent_id: target, message: text })
const receipt = (value: string) => ({ content: [{ type: 'text' as const, text: value }], details: {} })

// Addresses and transcripts belong to one root execution, never a global registry.
export function teamTools(root: Omit<Member, 'owner'>, scope: string, lifetime: AbortSignal,
  start: (recipient: string) => StartSubagent, build: () => Build, redact: (s: string) => string,
  { workflowMailbox, messaging = true }: { workflowMailbox?: AgentTool; messaging?: boolean } = {}) {
  let serial = 0
  const members = new Map<string, Member>()
  function toolsFor(self: Member, callScope: string, factory: () => Build): AgentTool[] {
    const lookup = (id: string) => {
      lifetime.throwIfAborted()
      const member = members.get(id)
      if (!member || member.recipient() !== self.recipient()) throw new Error('Unknown agent_id in this team or model context.')
      return member
    }
    const dispatch = (owner: string, run: Execute, target?: string) => spawnSubagent(callScope, lifetime, record => {
      record.agentAddress = target ?? self.id + '/' + record.subagentId
      record.memberId = members.get(record.agentAddress)?.memberId ?? record.subagentId
      return start(owner)(record)
    }, run, redact,
      report => self.inbox.trackReport(report, lifetime, owner))
    const spawn: AgentTool<typeof spawnSpec.parameters> = { ...spawnSpec, async execute(call, args, signal) {
      if (members.size >= 65) throw new Error('Team member limit reached.')
      const base = args.name?.trim().normalize('NFC') ?? `helper-${++serial}`
      if (!/^[\p{L}\p{N}_-]{1,48}$/u.test(base)) throw new Error('Use a short name made of letters, numbers, hyphens or underscores.')
      let address = self.id + '/' + base
      for (let n = 2; members.has(address); n++) address = self.id + '/' + base + '-' + n
      const owner = self.recipient(), make = factory()
      return dispatch(owner, (task, abort, activity, delta, id, turns) => {
        const inbox = new Inbox()
        const member: Member = { id: address, memberId: id, owner: self.id, inbox, recipient: () => owner, history: () => [] }
        const child = make(address, forkContext(self.history(), turns), inbox, toolsFor(member, address, () => make))
        const turn: Turn = (...args) => inbox.runTeamTurn(args[1], () => child.turn(...args))
        Object.assign(member, { history: child.history, turn })
        members.set(address, member)
        const job = turn(task, abort, activity, delta, id, turns)
        member.tail = job.catch(() => {})
        return job
      }, address).execute(call, args, signal).then(() => {
        return { content: [{ type: 'text', text: '已在后台启动 subagent：' + address }], details: { agent_id: address } }
      })
    } }
    const follow: AgentTool<typeof followParams> = {
      name: 'followup_task', label: '继续委派', parameters: followParams,
      description: 'Give an existing child agent a new task and trigger another turn on its retained conversation.',
      async execute(call, { agent_id, task }, signal) {
        const m = lookup(agent_id)
        if (m.owner !== self.id || !m.turn) throw new Error('Only the parent can assign a follow-up task.')
        await dispatch(self.recipient(), (...args) => {
          const job = m.tail!.then(() => { args[1].throwIfAborted(); return m.turn!(...args) })
          m.tail = job.catch(() => {})
          return job
        }, m.id).execute(call, { task }, signal)
        return receipt('Task queued: ' + m.id)
      },
    }
    const send: AgentTool<typeof sendParams> = {
      name: 'send_message', label: '向队友发消息', parameters: sendParams,
      description: 'Send a legible message to a running teammate without starting a new task or triggering a turn.',
      async execute(_call, { agent_id, message }, signal) {
        signal?.throwIfAborted()
        if (!message?.trim()) throw new Error('Please provide a message.')
        const m = lookup(agent_id)
        if (m === self || !m.inbox.postTeamMessage(`Message Type: MESSAGE\nTask name: ${m.id}\nSender: ${self.id}\nPayload:\n${message}`, self.recipient())) throw new Error('Recipient is not running.')
        return receipt('Message posted: ' + m.id)
      },
    }
    if (!messaging) return [spawn, follow]
    if (!workflowMailbox) return [spawn, follow, send]
    // Preserve the workflow schema: only discovery-enabled mailboxes accept {}.
    const routed: AgentTool = { ...workflowMailbox,
      description: send.description + ' For team addresses starting with / supply agent_id and message. ' + workflowMailbox.description,
      async execute(call, args, signal, update) {
        if (args && typeof args === 'object' && 'agent_id' in args && typeof args.agent_id === 'string' && args.agent_id.startsWith('/')) {
          if (!('message' in args) || typeof args.message !== 'string') throw new Error('Please provide a message.')
          return send.execute(call, { agent_id: args.agent_id, message: args.message }, signal, update)
        }
        return workflowMailbox.execute(call, args, signal, update)
      },
    }
    return [spawn, follow, routed]
  }
  const member = { ...root, owner: '' }
  members.set(member.id, member)
  return toolsFor(member, scope, build)
}
