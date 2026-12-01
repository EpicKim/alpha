import { getLanguage, t } from './locale'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  applyNodeChanges,
  Background,
  BackgroundVariant,
  ConnectionLineType,
  Handle,
  MarkerType,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useUpdateNodeInternals,
  useViewport,
  type Edge as FlowEdge,
  type Node as FlowNode,
  type NodeChange,
  type NodeProps,
  type Viewport,
} from '@xyflow/react'
import { ClipboardList, FilePenLine, ListTree, Maximize, Minus, Plus, Repeat2, ScanSearch, Workflow as WorkflowIcon } from 'lucide-react'
import type { Edge, WorkflowSubagent, Workflow } from '../shared/types'
import { workflowSubagentAlias, subagentOptionLabels } from '../shared/agent-alias'
import { RoleIcon } from './ui'
import '@xyflow/react/dist/style.css'
import './canvas.css'

interface CanvasProps {
  workflow: Workflow
  selectedId: string | null
  onSelectNode: (id: string) => void
  onSelectEdge: (id: string) => void
  onMove: (id: string, position: WorkflowSubagent['position']) => void
  onConnect: (source: string, target: string) => void
  mode: 'select' | 'pan'
  viewport?: Viewport
  onViewportChange: (viewport: Viewport) => void
  onAddNode: () => void
}

type CanvasNode = FlowNode<{ node: WorkflowSubagent; vertical: boolean }, 'node'>
const columnScale = 1.65
const rowScale = 0.46
const fitOptions = {
  padding: { top: '30px', left: '26px', right: '26px', bottom: '72px' } as const,
  minZoom: 0.32, maxZoom: 1.12,
}
const portraitFit = {
  ...fitOptions,
  padding: { top: '20px', left: '14px', right: '14px', bottom: '64px' } as const,
}

const nodeIcons = { brief: ClipboardList, research: ScanSearch, outline: ListTree, write: FilePenLine }
const NodeCard = memo(function NodeCard({ id, data, isConnectable }: NodeProps<CanvasNode>) {
  const { node, vertical } = data
  const alias = workflowSubagentAlias(node)
  const Icon = node.icon && nodeIcons[node.icon]
  const updateNodeInternals = useUpdateNodeInternals()
  useEffect(() => { updateNodeInternals(id) }, [id, vertical, updateNodeInternals])
  return (
    <div className="wf-node-card">
      {node.loop && (
        <svg className="wf-self-loop" width="56" height="22" viewBox="0 0 56 22" aria-hidden="true">
          <path d="M5 21V11Q5 3 13 3H43Q51 3 51 11V19" />
          <path d="m47 15 4 5 4-5" />
        </svg>
      )}
      <Handle
        type="target"
        position={vertical ? Position.Top : Position.Left}
        isConnectable={isConnectable}
        aria-label={t('输入连接点', 'Input connection')}
        title={t('输入连接点', 'Input connection')}
      />
      <div className="wf-node-title">
        <span className="wf-node-icon">{Icon ? <Icon size={14} aria-hidden /> : <RoleIcon specialist size={16} />}</span>
        <strong className="wf-node-heading" title={alias}>{alias}</strong>
      </div>
      <p title={node.prompt}>{node.prompt}</p>
      {node.loop && (
        <span className="wf-loop" title={node.loop.maxIterations ? t(`本 subagent 最多复查 ${node.loop.maxIterations} 轮`, `Review this subagent for up to ${node.loop.maxIterations} rounds`) : t('复查至本 subagent 问题清零', 'Review until all issues are resolved')}>
          <Repeat2 size={13} aria-hidden /> {node.loop.maxIterations ? t(`${node.loop.maxIterations} 轮`, `${node.loop.maxIterations} rounds`) : t('复查', 'Review')}
        </span>
      )}
      <Handle
        type="source"
        position={vertical ? Position.Bottom : Position.Right}
        isConnectable={isConnectable}
        aria-label={t('输出连接点', 'Output connection')}
        title={t('拖到下一个 subagent 的输入连接点', 'Drag to the next subagent’s input')}
      />
    </div>
  )
})
const nodeTypes = { node: NodeCard }

function toNode(node: WorkflowSubagent, selectedId: string | null, vertical: boolean): CanvasNode {
  return {
    id: node.id,
    type: 'node',
    position: vertical
      ? { x: node.position.y * columnScale, y: node.position.x * rowScale }
      : node.position,
    targetPosition: vertical ? Position.Top : Position.Left,
    sourcePosition: vertical ? Position.Bottom : Position.Right,
    data: { node, vertical },
    selected: node.id === selectedId,
    ariaLabel: t(`编辑${workflowSubagentAlias(node)}`, `Edit ${workflowSubagentAlias(node)}`),
  }
}

function edgeLabel(edge: Edge) {
  if (edge.label?.trim()) return edge.label.trim()
  if (edge.condition === 'contains') return t(`包含「${edge.value ?? ''}」`, `Contains “${edge.value ?? ''}”`)
  if (edge.condition === 'failure') return t('失败时', 'On failure')
  if (edge.condition === 'always') return t('总是', 'Always')
  return undefined
}

function ViewControls({ vertical }: { vertical: boolean }) {
  const { fitView, zoomIn, zoomOut } = useReactFlow()
  const { zoom } = useViewport()
  return (
    <Panel position="bottom-left" className="wf-view-controls" aria-label={t('画布视图控制', 'Canvas controls')}>
      <button
        type="button"
        title={t('缩小', 'Zoom out')}
        aria-label={t('缩小', 'Zoom out')}
        disabled={zoom <= 0.321}
        onClick={() => void zoomOut({ duration: 160 })}
      >
        <Minus size={15} />
      </button>
      <span className="wf-zoom-value">{Math.round(zoom * 100)}%</span>
      <button
        type="button"
        title={t('放大', 'Zoom in')}
        aria-label={t('放大', 'Zoom in')}
        disabled={zoom >= 1.999}
        onClick={() => void zoomIn({ duration: 160 })}
      >
        <Plus size={15} />
      </button>
      <span className="wf-view-divider" aria-hidden="true" />
      <button
        type="button"
        title={t('适应画布', 'Fit to view')}
        aria-label={t('适应画布', 'Fit to view')}
        onClick={() => void fitView({ ...(vertical ? portraitFit : fitOptions), duration: 240 })}
      >
        <Maximize size={15} />
      </button>
    </Panel>
  )
}

function Graph({
  workflow,
  selectedId,
  onSelectNode,
  onSelectEdge,
  onMove,
  onConnect,
  mode,
  viewport,
  onViewportChange,
  onAddNode,
}: CanvasProps) {
  const language = getLanguage()
  const [vertical, setVertical] = useState(false)
  const [nodes, setNodes] = useState<CanvasNode[]>(() =>
    workflow.subagents.map((node) => toNode(node, selectedId, vertical)),
  )
  const container = useRef<HTMLDivElement>(null)
  const [initialViewport] = useState(viewport)
  const skipInitialFit = useRef(!!initialViewport)
  const { fitView } = useReactFlow<CanvasNode>()
  const subagentCount = workflow.subagents.length
  const selectMode = mode === 'select'

  // Local drag positions stay on the canvas until the completed move is saved.
  useEffect(() => {
    setNodes((previous) => {
      const byId = new Map(previous.map((node) => [node.id, node]))
      return workflow.subagents.map((node) => {
        const old = byId.get(node.id)
        const next = toNode(node, selectedId, vertical)
        return old
          ? { ...old, ...next, position: old.dragging ? old.position : next.position }
          : next
      })
    })
  }, [workflow.subagents, selectedId, vertical, language])

  useEffect(() => {
    if (!container.current || !subagentCount) return
    let timer: ReturnType<typeof setTimeout>
    const observer = new ResizeObserver(([entry]) => {
      const portrait = entry.contentRect.width <= 550
      setVertical(portrait)
      if (skipInitialFit.current) {
        skipInitialFit.current = false
        return
      }
      clearTimeout(timer)
      timer = setTimeout(() => void fitView(portrait ? portraitFit : fitOptions), 70)
    })
    observer.observe(container.current)
    return () => {
      clearTimeout(timer)
      observer.disconnect()
    }
  }, [fitView, subagentCount])

  const changeNodes = useCallback(
    (changes: NodeChange<CanvasNode>[]) => {
      setNodes((current) => applyNodeChanges(changes, current))
      for (const change of changes) {
        if (change.type === 'position' && !change.dragging && change.position) {
          const { x, y } = change.position
          onMove(change.id, vertical ? { x: y / rowScale, y: x / columnScale } : { x, y })
        }
      }
    },
    [onMove, vertical],
  )
  const edges: FlowEdge[] = useMemo(() => {
    const names = subagentOptionLabels(workflow.subagents)
    return workflow.edges.map((edge) => {
      const label = edgeLabel(edge)
      return {
        id: edge.id,
        source: edge.source,
        target: edge.target,
        type: 'smoothstep',
        pathOptions: { borderRadius: 14 },
        interactionWidth: 24,
        ariaLabel: t(`${names.get(edge.source)} 到 ${names.get(edge.target)}${label ? '，' + label : ''}`, `${names.get(edge.source)} to ${names.get(edge.target)}${label ? ', ' + label : ''}`),
        selected: selectedId === edge.id,
        label: label && label.length > 12 ? label.slice(0, 11) + '…' : label,
        labelStyle: { fill: '#526379', fontSize: 11, fontWeight: 500 },
        labelBgStyle: { fill: '#fff', stroke: '#d7e0eb', strokeWidth: 0.8 },
        labelBgPadding: [6, 3],
        labelBgBorderRadius: 4,
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: '#94a6bd' },
      }
    })
  }, [workflow.edges, workflow.subagents, selectedId, language])

  return (
    <div
      ref={container}
      className={`wf-canvas wf-mode-${mode}`}
      aria-label={t('工作流画布', 'Workflow canvas')}
      onKeyDown={(event) => {
        if (!selectMode || event.key !== 'Enter' || !(event.target instanceof Element)) return
        const item = event.target.closest('.react-flow__node, .react-flow__edge')
        const id = item?.getAttribute('data-id')
        if (!item || !id) return
        event.preventDefault()
        if (item.classList.contains('react-flow__node')) onSelectNode(id)
        else onSelectEdge(id)
      }}
    >
      <ReactFlow<CanvasNode>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={changeNodes}
        onNodeClick={(_, node) => {
          if (selectMode) onSelectNode(node.id)
        }}
        onEdgeClick={(_, edge) => {
          if (selectMode) onSelectEdge(edge.id)
        }}
        onConnect={({ source, target }) => {
          if (source && target) onConnect(source, target)
        }}
        isValidConnection={(connection) =>
          connection.source !== connection.target &&
          !workflow.edges.some(
            (edge) => edge.source === connection.source && edge.target === connection.target,
          )
        }
        nodesDraggable={selectMode}
        nodesConnectable={selectMode}
        elementsSelectable={selectMode}
        nodesFocusable={selectMode}
        edgesFocusable={selectMode}
        panOnDrag={selectMode ? [1, 2] : true}
        connectionLineType={ConnectionLineType.SmoothStep}
        connectionRadius={28}
        defaultViewport={initialViewport}
        onMoveEnd={(_, next) => onViewportChange(next)}
        fitView={!initialViewport}
        fitViewOptions={fitOptions}
        minZoom={0.32}
        maxZoom={2}
        zoomOnDoubleClick={false}
        deleteKeyCode={null}
        attributionPosition="top-right"
        ariaLabelConfig={{
          'node.a11yDescription.default': t('按回车编辑 subagent，按空格选择 subagent，再按方向键移动。', 'Press Enter to edit, Space to select, then the arrow keys to move.'),
          'edge.a11yDescription.default': t('按回车编辑连接条件。', 'Press Enter to edit the connection condition.'),
        }}
      >
        <Background variant={BackgroundVariant.Dots} gap={18} size={1.15} color="#c5cdd9" />
        {subagentCount > 0 && (
          <>
            <ViewControls vertical={vertical} />
            <MiniMap<CanvasNode>
              className="wf-mini-map"
              ariaLabel={t('工作流缩略图', 'Workflow minimap')}
              pannable
              zoomable
              nodeColor="#a6b9d2"
              nodeStrokeWidth={0}
              nodeBorderRadius={8}
              maskColor="rgba(224, 231, 240, 0.55)"
            />
          </>
        )}
      </ReactFlow>
      {subagentCount === 0 && (
        <div className="wf-empty">
          <span className="wf-empty-icon">
            <WorkflowIcon size={24} strokeWidth={1.7} />
          </span>
          <strong>{t('添加第一个 subagent', 'Add your first subagent')}</strong>
          <button type="button" onClick={onAddNode}>
            <Plus size={15} /> {t('新建 subagent', 'New subagent')}
          </button>
        </div>
      )}
    </div>
  )
}

export default function Canvas(props: CanvasProps) {
  return (
    <ReactFlowProvider key={props.workflow.id}>
      <Graph {...props} />
    </ReactFlowProvider>
  )
}
