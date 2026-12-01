import type { Workflow } from './types'

export const seedWorkflows: Workflow[] = [
  {
    id: '0d4283ef-2376-417d-9369-20a627d9f5a4',
    name: '写代码',
    description: '',
    updatedAt: '2026-11-21T17:26:17.853Z',
    subagents: [
      {
        id: 'ab1e113c-4171-49bf-96b5-6186ed1ee91f',
        prompt: '先结合项目现状理解用户的需求，然后产生更详细的需求方案。如果实在有问题需要确认，那么就询问用户',
        agent: 'pi',
        agentAlias: '产品',
        reasoningEffort: 'medium',
        position: { x: 0, y: 100 },
      },
      {
        id: 'ca743e3c-abd7-405e-aca6-b59e37b74f2c',
        prompt: '实现需求',
        agent: 'pi',
        agentAlias: '研发',
        reasoningEffort: 'high',
        position: { x: 306, y: 100 },
      },
      {
        id: '4243b7c8-8d69-476b-995d-9cd6a76c5bcd',
        prompt: '看下工作区的改动，确认是否写的代码过度防御了、工程结构是否合理，如果有问题修复好；如果是非核心功能的改动可以轻松过。',
        agent: 'pi',
        agentAlias: '审查员',
        reasoningEffort: 'medium',
        position: { x: 607.5357142857142, y: 100 },
      },
    ],
    edges: [
      {
        id: '47350078-5086-46ce-86e8-f9010e44d369',
        source: 'ab1e113c-4171-49bf-96b5-6186ed1ee91f',
        target: 'ca743e3c-abd7-405e-aca6-b59e37b74f2c',
        condition: 'success',
      },
      {
        id: '7e2a8053-b8d4-4c7a-954c-5d1c36832aed',
        source: 'ca743e3c-abd7-405e-aca6-b59e37b74f2c',
        target: '4243b7c8-8d69-476b-995d-9cd6a76c5bcd',
        condition: 'success',
      },
    ],
  },
]
