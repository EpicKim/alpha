---
name: create-workflow
description: 创建工作流。新建、复制或改编 Alpha 工作流时，设计 subagent 的固定分工与交接，并用 create_workflow 提交。
---

用户只想讨论方案时直接回复。需要提交时，把工作流 JSON 对象作为 `create_workflow` 的 `workflow` 参数，在本轮最后单独调用。工作流主 Agent 按固定分工派工并负责交接；不要把主 Agent 另列为执行者。下面是一个保存两步流程的例子。

```json
{
  "name": "整理会议纪要",
  "text": "创建整理和核对纪要的两步流程。",
  "subagents": [
    {"agent": "pi", "agentAlias": "整理", "reasoningEffort": "low", "prompt": "从会议记录提取决定和待办，交付纪要初稿。"},
    {"agent": "pi", "agentAlias": "核对", "reasoningEffort": "medium", "prompt": "对照会议记录核对初稿中的负责人和日期，交付定稿。"}
  ],
  "edges": [{"source": 0, "target": 1}]
}
```

按用户列出的执行步骤安排 subagent，写明各自接收的材料、职责和要交付的结果，保留顺序、约束和交付物。编号如果是验收要求，把它写进对应 subagent 的指令。自行规划时，独立步骤可并行。subagent 沿用当前模型，每步按难度选 low、medium、high、xhigh 或 max。角色简称最多三个字，未指定职责可省略 agentAlias；用户指定的别名原文放在 userAlias。需要反复审查修复时加 `"loop": {}` 并写清完成标准，用户指定轮数时才填 maxIterations（1 至 50）。

连线表示主 Agent 应把哪个 subagent 的结果交给谁，source 和 target 是从 0 开始的 subagents 数组下标，不能成环。只有一个 subagent 时 edges 填空数组。默认上一步成功后继续；condition 也可填 failure、always 或 contains，contains 需填 value。可用 label 命名连线。

action 默认 save；用户要求保存并运行时填 save_and_run。复杂任务需要多个相互依赖的阶段且只运行一次时填 run_once。可用 description 描述流程，input 提供本次任务，sourceRunIds 引用当前对话已有的运行。用户要求公开时填 `"public": true`；默认保存到当前工作区，未选工作区时保存为公有。仅当流程依赖特定项目文件、脚本或约定时填写 projectDependency。
