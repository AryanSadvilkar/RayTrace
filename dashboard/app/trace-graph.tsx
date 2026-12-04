'use client';

// A graph view of one trace: one node per "Model request #N", connected in
// sequence, each edge annotated with whether the tool call(s) that request
// proposed were actually confirmed executed (real ground truth from
// proxy/execution-correlation.mjs — see raytace-proxy.mjs's readTraces()
// callVerifications), not a text-scanning guess.
//
// Deliberately sequential-only for now: Codex resends the FULL conversation
// history on every turn, so naively drawing an edge for every place a past
// tool result reappears as input would mean O(N^2) near-duplicate edges —
// virtually every call ends up "present" in virtually every later request.
// trace.callVerifications sidesteps that: it's one entry per call keyed by
// the exchange that originally proposed it, so grouping by origin exchange
// gives exactly "what did request N introduce" without needing to reason
// about resend noise at all.
import { useMemo } from 'react';
import { ReactFlow, Background, Controls, MiniMap, Handle, Position, type Node, type Edge, type NodeProps } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { type CallVerification, type SummaryBackend, type Trace, type TraceBlock, type SummaryState } from './types';
import { requestSummaryText } from './graph-summary';
import { completionFailed } from './trace-utils';
import { money, duration } from './request-metrics';
import { useTheme } from './theme';

const NODE_WIDTH = 236;
const NODE_SPACING = 300;

const BACKEND_LABEL: Record<SummaryBackend, string> = { local: 'local', openrouter: 'OpenRouter', rules: 'rules' };

type NodeData = {
  number: number;
  summaryText: string;
  summaryBackend?: SummaryBackend;
  summaryModel?: string;
  failed: boolean | null;
  cost: number | null;
  costEstimated: boolean;
  durationMs: number | null;
  verifiedCount: number;
  totalCalls: number;
  onClick: () => void;
};

function RequestNode({ data }: NodeProps<Node<NodeData>>) {
  const statusClass = data.failed === null ? '' : data.failed ? 'graph-node-fail' : 'graph-node-ok';
  return (
    <button type="button" className={`graph-node ${statusClass}`} onClick={data.onClick}>
      <Handle type="target" position={Position.Left} style={{ opacity: 0 }} />
      <Handle type="source" position={Position.Right} style={{ opacity: 0 }} />
      <div className="graph-node-head">
        <span className="graph-node-num">Request #{data.number}</span>
        <span className="graph-node-badges">
          {data.summaryBackend && (
            <span
              className={`graph-node-backend b-${data.summaryBackend}`}
              title={data.summaryModel ? `Summarized via ${data.summaryBackend} (${data.summaryModel})` : `Summarized via ${data.summaryBackend}`}
            >
              {BACKEND_LABEL[data.summaryBackend]}
            </span>
          )}
          {data.failed !== null && <span className={`graph-node-status ${data.failed ? 'fail' : 'ok'}`}>{data.failed ? 'Failed' : 'OK'}</span>}
        </span>
      </div>
      <p className="graph-node-summary">{data.summaryText}</p>
      <div className="graph-node-meta">
        <span>{money(data.cost, data.costEstimated)}</span>
        <span>{duration(data.durationMs)}</span>
        {data.totalCalls > 0 && <span className={data.verifiedCount === data.totalCalls ? 'graph-node-verified-all' : 'graph-node-verified-partial'}>{data.verifiedCount}/{data.totalCalls} verified</span>}
      </div>
    </button>
  );
}

const nodeTypes = { request: RequestNode };

export function TraceGraph({ trace, blocks, summaries, onSelectStep }: { trace: Trace; blocks: TraceBlock[]; summaries: Record<string, SummaryState>; onSelectStep: (index: number) => void }) {
  const theme = useTheme();
  const { nodes, edges } = useMemo(() => {
    const requestMetricById = new Map((trace.requests || []).map((request) => [request.id, request]));
    const callsByExchangeId = new Map<string, CallVerification[]>();
    for (const call of trace.callVerifications || []) {
      const list = callsByExchangeId.get(call.exchange_id) || [];
      list.push(call);
      callsByExchangeId.set(call.exchange_id, list);
    }

    const graphNodes: Node<NodeData>[] = blocks.map((block, index) => {
      const metric = requestMetricById.get(block.exchangeId);
      const summary = summaries[block.exchangeId];
      const calls = callsByExchangeId.get(block.exchangeId) || [];
      const failed = block.completion ? completionFailed(block.completion) : null;
      return {
        id: block.exchangeId,
        type: 'request',
        position: { x: index * NODE_SPACING, y: 0 },
        data: {
          number: block.number,
          summaryText: requestSummaryText(calls, summary),
          summaryBackend: summary?.status === 'ready' ? summary.backend : undefined,
          summaryModel: summary?.status === 'ready' ? summary.model : undefined,
          failed,
          cost: metric?.cost ?? null,
          costEstimated: metric?.costEstimated ?? false,
          durationMs: metric?.durationMs ?? null,
          verifiedCount: calls.filter((call) => call.verified).length,
          totalCalls: calls.length,
          onClick: () => onSelectStep(block.items[0]?.index ?? 0),
        },
        style: { width: NODE_WIDTH },
      };
    });

    const graphEdges: Edge[] = [];
    for (let i = 0; i < blocks.length - 1; i++) {
      const from = blocks[i];
      const to = blocks[i + 1];
      const calls = callsByExchangeId.get(from.exchangeId) || [];
      const verifiedCount = calls.filter((call) => call.verified).length;
      const allVerified = calls.length > 0 && verifiedCount === calls.length;
      const someVerified = verifiedCount > 0 && verifiedCount < calls.length;
      const label = calls.length ? `${verifiedCount}/${calls.length} verified` : undefined;
      graphEdges.push({
        id: `seq-${from.exchangeId}-${to.exchangeId}`,
        source: from.exchangeId,
        target: to.exchangeId,
        label,
        style: { stroke: allVerified ? '#3d7a5e' : someVerified ? '#8a7233' : calls.length ? '#7a3d45' : 'var(--line)' },
        labelStyle: { fill: 'var(--muted)', fontSize: 10 },
        labelBgStyle: { fill: 'var(--deep)' },
      });
    }
    return { nodes: graphNodes, edges: graphEdges };
  }, [trace, blocks, summaries, onSelectStep]);

  if (!blocks.length) return <div className="graph-empty">No model requests captured for this trace yet.</div>;

  return (
    <div className="graph-canvas">
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView proOptions={{ hideAttribution: true }} colorMode={theme}>
        <Background color={theme === 'dark' ? '#34382e' : '#dce2d2'} gap={24} />
        <Controls showInteractive={false} />
        <MiniMap pannable zoomable style={{ background: 'var(--deep)' }} maskColor={theme === 'dark' ? 'rgba(16,18,15,0.75)' : 'rgba(245,246,239,0.75)'} nodeColor={theme === 'dark' ? '#34382e' : '#dce2d2'} />
      </ReactFlow>
    </div>
  );
}
