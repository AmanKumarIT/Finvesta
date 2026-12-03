/**
 * @file Referral network canvas.
 *
 * A real interactive graph built on React Flow (@xyflow/react): the FULL
 * downline is laid out top-down with d3-hierarchy and rendered as custom node
 * cards. Pan, cursor-anchored zoom, fit-to-view, minimap and keyboard
 * navigation are provided by the library — replacing the old hand-rolled SVG
 * that only ever showed three generations.
 */
import { useMemo, useState, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  Controls,
  MiniMap,
  Panel,
  Handle,
  Position,
  useReactFlow,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { hierarchy, tree } from 'd3-hierarchy';
import { ArrowLeft, CheckCircle2, Crown, Info, Lock, Network, Search, ShieldAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ErrorState, Spinner, StatusBadge, useCoreTheme } from '@/components/system';
import { useAuth } from '../features/auth/AuthProvider';
import useMediaQuery from '@/lib/useMediaQuery';
import Rs from '../lib/rupee';
import { useDownlineTree } from '../features/referrals/api/useDownlineTree';
import { formatMoney, getInitials } from '../features/referrals/model/formatters';
import { LEVEL_STYLES, levelStyle } from '../features/referrals/model/levelStyles';
import { memberBadge } from '../features/referrals/model/networkInsights';
import NodeCard from '../features/referrals/components/NodeCard';

const NODE_W = 176; // keep in step with NodeCard's w-[176px]
const NODE_H = 84;
const X_GAP = 28;
const Y_GAP = 70;

// React Flow theme — its built-in widgets read these CSS variables, so the
// controls, minimap and attribution pick up the app tokens (and Noir for core).
const FLOW_THEME = {
  '--xy-background-color': 'var(--background)',
  '--xy-edge-stroke': 'var(--border-strong)',
  '--xy-controls-button-background-color': 'var(--elevated)',
  '--xy-controls-button-background-color-hover': 'var(--overlay)',
  '--xy-controls-button-color': 'var(--muted-foreground)',
  '--xy-controls-button-color-hover': 'var(--foreground)',
  '--xy-controls-button-border-color': 'var(--border)',
  '--xy-controls-box-shadow': 'var(--shadow-card)',
  '--xy-minimap-background-color': 'var(--surface)',
  '--xy-minimap-mask-background-color': 'color-mix(in oklab, var(--background) 70%, transparent)',
  '--xy-minimap-mask-stroke-color': 'var(--border-strong)',
  '--xy-minimap-node-stroke-color': 'transparent',
  '--xy-attribution-background-color': 'color-mix(in oklab, var(--surface) 80%, transparent)',
};

const EDGE_STYLE = { stroke: 'color-mix(in oklab, var(--primary) 32%, transparent)', strokeWidth: 1.5 };

// Swatches for the legend's depth ramp (shallow → deep).
const LEGEND_RAMP = [1, 4, 8, 13, 17].map((l) => LEVEL_STYLES[l].bg);

// Custom React Flow node
function MemberNode({ data, selected }) {
  return (
    <>
      <Handle type="target" position={Position.Top} isConnectable={false} className="!h-1 !w-1 !border-0 !bg-transparent" />
      <NodeCard
        name={data.full_name}
        level={data.level}
        referralCode={data.referral_code}
        principalBalance={data.principal_balance}
        isActive={data.is_active}
        isRoot={data.isRoot}
        directCount={data.directCount}
        status={data.status}
        selected={selected}
      />
      <Handle type="source" position={Position.Bottom} isConnectable={false} className="!h-1 !w-1 !border-0 !bg-transparent" />
    </>
  );
}

const nodeTypes = { member: MemberNode };

// Layout: full hierarchy -> React Flow nodes + edges
function buildFlow(roots, referralCode) {
  const rootData = {
    id: '__you__',
    isRoot: true,
    full_name: 'You',
    referral_code: referralCode,
    level: 0,
    directCount: roots.length,
    children: roots,
  };

  const root = hierarchy(rootData, (d) => d.children || []);
  tree().nodeSize([NODE_W + X_GAP, NODE_H + Y_GAP])(root);

  const nodes = [];
  const edges = [];
  root.each((n) => {
    nodes.push({
      id: n.data.id,
      type: 'member',
      position: { x: n.x, y: n.y },
      // Controlled nodes never get `measured` written back, so without these
      // the MiniMap skips every node and renders empty.
      initialWidth: NODE_W,
      initialHeight: NODE_H,
      data: {
        full_name: n.data.full_name,
        level: n.data.isRoot ? 0 : n.data.level,
        referral_code: n.data.referral_code,
        principal_balance: n.data.wallet?.principal_balance,
        is_active: n.data.is_active,
        isRoot: Boolean(n.data.isRoot),
        directCount: n.data.directCount,
        status: n.data.isRoot ? null : memberBadge(n.data),
      },
      ariaLabel: n.data.isRoot
        ? 'You, the root of your referral network'
        : `${n.data.full_name}, level ${n.data.level}, ${memberBadge(n.data).aria}`,
    });
    if (n.parent) {
      edges.push({
        id: `${n.parent.data.id}->${n.data.id}`,
        source: n.parent.data.id,
        target: n.data.id,
        type: 'smoothstep',
        style: EDGE_STYLE,
      });
    }
  });
  return { nodes, edges };
}

const miniMapNodeColor = (node) => (node.data?.isRoot ? 'var(--brand-sun)' : 'var(--primary)');

// Legend
function LegendContent() {
  return (
    <div className="space-y-4 text-xs">
      <p className="eyebrow">Legend</p>
      <ul className="space-y-2">
        <li className="flex items-center gap-2 text-muted-foreground">
          <span className="flex size-5 items-center justify-center rounded-full bg-brand-sun text-primary-foreground">
            <Crown className="size-3" aria-hidden="true" />
          </span>
          You (root)
        </li>
        <li className="flex items-center gap-2 text-muted-foreground">
          <span className="flex size-5 items-center justify-center rounded-full bg-success-soft text-success">
            <CheckCircle2 className="size-3" aria-hidden="true" />
          </span>
          Active member
        </li>
        <li className="flex items-center gap-2 text-muted-foreground">
          <span className="flex size-5 items-center justify-center rounded-full bg-neutral-soft text-subtle-foreground">
            <Lock className="size-3" aria-hidden="true" />
          </span>
          Locked member
        </li>
        <li className="flex items-center gap-2 text-muted-foreground">
          <span className="flex size-5 items-center justify-center rounded-full bg-danger-soft text-danger">
            <ShieldAlert className="size-3" aria-hidden="true" />
          </span>
          ID Inactive
        </li>
      </ul>
      <div>
        <div className="flex h-2 overflow-hidden rounded-full" aria-hidden="true">
          {LEGEND_RAMP.map((bg) => (
            <span key={bg} className={cn('flex-1', bg)} />
          ))}
        </div>
        <div className="mt-1.5 flex justify-between text-2xs text-subtle-foreground">
          <span>L1</span>
          <span>Deeper levels darker</span>
        </div>
      </div>
    </div>
  );
}

// Full-screen state wrapper
function CanvasState({ children }) {
  return (
    <div className="safe-pt safe-pb flex h-dvh items-center justify-center bg-background px-4 text-foreground">
      {children}
    </div>
  );
}

// Canvas
function ReferralCanvas() {
  const navigate = useNavigate();
  const { roots, nodeMap, data, isLoading, isError } = useDownlineTree();
  const { fitView } = useReactFlow();
  const [selectedId, setSelectedId] = useState(null);
  const isWide = useMediaQuery('(min-width: 1024px)');

  const { nodes: layoutNodes, edges } = useMemo(
    () => buildFlow(roots, data?.referral_code),
    [roots, data?.referral_code],
  );

  const onNodeClick = useCallback(
    (_evt, node) => {
      setSelectedId(node.id);
      fitView({ nodes: [{ id: node.id }], duration: 500, maxZoom: 1.25, padding: 0.6 });
    },
    [fitView],
  );

  const [search, setSearch] = useState('');
  const jumpToMember = useCallback(() => {
    const term = search.trim().toLowerCase();
    if (!term) return;
    const match = Object.values(nodeMap).find(
      (n) => (n.full_name || '').toLowerCase().includes(term) || (n.referral_code || '').toLowerCase().includes(term),
    );
    if (match) {
      setSelectedId(match.id);
      fitView({ nodes: [{ id: match.id }], duration: 500, maxZoom: 1.25, padding: 0.6 });
    }
  }, [search, nodeMap, fitView]);

  const selected = selectedId && selectedId !== '__you__' ? nodeMap[selectedId] : null;

  // The flow is controlled without onNodesChange, so React Flow never marks a
  // clicked node selected on its own — mirror selectedId so the card shows it.
  const nodes = useMemo(
    () => layoutNodes.map((n) => (n.id === selectedId ? { ...n, selected: true } : n)),
    [layoutNodes, selectedId],
  );

  if (isLoading) {
    return (
      <CanvasState>
        <div className="flex flex-col items-center gap-3">
          <Spinner className="size-6" label="Loading your network" />
          <p className="text-sm text-muted-foreground">Loading your network…</p>
        </div>
      </CanvasState>
    );
  }

  if (isError) {
    return (
      <CanvasState>
        <div className="surface w-full max-w-sm px-6 pb-6">
          <ErrorState compact title="Couldn't load your network." className="pb-4" />
          <Button onClick={() => navigate('/referrals')} variant="secondary" className="w-full">
            <ArrowLeft aria-hidden="true" />
            Back to Network
          </Button>
        </div>
      </CanvasState>
    );
  }

  const selectedStyle = selected ? levelStyle(selected.level) : null;

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
      <header className="safe-pt relative z-10 shrink-0 border-b border-border bg-surface">
        <div className="flex flex-col gap-2.5 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-5 sm:py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => navigate('/referrals')}
              aria-label="Back to network"
              className="shrink-0"
            >
              <ArrowLeft className="size-5" aria-hidden="true" />
            </Button>
            <span className="hidden size-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary sm:flex">
              <Network className="size-[1.125rem]" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h1 className="truncate font-display text-lg leading-tight font-medium tracking-tight text-foreground sm:text-xl">
                Referral Network Canvas
              </h1>
              <p className="mt-0.5 text-2xs leading-snug text-muted-foreground sm:text-xs">
                Scroll or pinch to zoom • Drag to pan • Click a member for details
              </p>
            </div>
          </div>

          <div className="flex min-w-0 items-center gap-2">
            <form
              onSubmit={(e) => { e.preventDefault(); jumpToMember(); }}
              className="relative min-w-0 flex-1 sm:w-64 sm:flex-none"
              role="search"
            >
              <label htmlFor="canvas-member-search" className="sr-only">Find member on canvas</label>
              <Search
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-subtle-foreground"
                aria-hidden="true"
              />
              <input
                id="canvas-member-search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Find member…"
                aria-label="Find member on canvas"
                className="h-10 w-full min-w-0 rounded-lg border border-input bg-inset pr-3 pl-9 text-base text-foreground transition-[border-color,box-shadow] outline-none placeholder:text-subtle-foreground hover:border-border-strong focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/20 sm:text-sm"
              />
            </form>
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="secondary" size="icon" aria-label="Show legend" className="lg:hidden">
                  <Info className="size-4" aria-hidden="true" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-60">
                <LegendContent />
              </PopoverContent>
            </Popover>
          </div>
        </div>
      </header>

      <div className="relative min-h-0 flex-1">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          // Wide screens open fitted to the whole tree. Below lg a whole-tree
          // fit shrinks the cards to unreadable specks, so open at a readable
          // zoom with "You" top-centre instead (Fit view still shows all).
          fitView={isWide}
          defaultViewport={isWide ? undefined : {
            x: (typeof window !== 'undefined' ? window.innerWidth : 360) / 2 - (NODE_W / 2) * 0.8,
            y: 28,
            zoom: 0.8,
          }}
          colorMode="dark"
          minZoom={0.2}
          maxZoom={2}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable
          onNodeClick={onNodeClick}
          onlyRenderVisibleElements
          aria-label="Referral network canvas"
          style={FLOW_THEME}
        >
          <Background gap={28} color="var(--border-strong)" />
          <MiniMap
            pannable
            zoomable
            nodeColor={miniMapNodeColor}
            maskColor="color-mix(in oklab, var(--background) 70%, transparent)"
            style={isWide ? { width: 200, height: 140 } : { width: 120, height: 84 }}
            className="!overflow-hidden !rounded-xl !border !border-border"
          />
          <Controls
            showInteractive={false}
            // Target `button`, not `.react-flow__controls-button`: Tailwind turns
            // the underscores in an arbitrary selector into spaces, so the old
            // selector never matched and the buttons stayed 26px.
            className="!overflow-hidden !rounded-xl !border !border-border [&_button]:!size-11 lg:[&_button]:!size-9 [&_button]:!p-3 lg:[&_button]:!p-2.5 [&_button_svg]:!max-h-4 [&_button_svg]:!max-w-4 lg:[&_button_svg]:!max-h-3.5 lg:[&_button_svg]:!max-w-3.5"
          />
          <Panel position="top-left" className="hidden lg:block">
            <div className="surface w-56 p-4">
              <LegendContent />
            </div>
          </Panel>
        </ReactFlow>
      </div>

      <footer className="safe-pb shrink-0 border-t border-border bg-surface">
        {selected ? (
          <div className="mx-auto flex w-full max-w-4xl items-center gap-3 px-4 py-3 sm:px-6">
            <span
              aria-hidden="true"
              className={cn(
                'flex size-10 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-white',
                selectedStyle.bg,
              )}
            >
              {getInitials(selected.full_name)}
            </span>
            <div className="min-w-0 flex-1">
              <p className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground">
                <span className="truncate">{selected.full_name}</span>
                <span className="shrink-0 text-xs font-normal text-muted-foreground">· L{selected.level}</span>
              </p>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">{selected.email}</p>
            </div>
            <div className="flex shrink-0 flex-col items-end gap-1.5 text-right sm:flex-row sm:items-center sm:gap-4">
              <p className="num text-sm font-semibold text-foreground sm:text-base">
                {Rs}{formatMoney(selected.wallet?.principal_balance)}
              </p>
              {/* Same effective state as the card and the detail dialog. */}
              {memberBadge(selected).aria === 'ID inactive' ? (
                <StatusBadge status="ID inactive" label="ID Inactive" variant="danger" icon={ShieldAlert} />
              ) : selected.is_active ? (
                <StatusBadge status="active" label="Active" />
              ) : (
                <StatusBadge status="inactive" label="Locked" icon={Lock} />
              )}
            </div>
          </div>
        ) : (
          <p className="mx-auto max-w-4xl px-4 py-3.5 text-center text-xs text-muted-foreground sm:text-sm">
            {roots.length === 0 ? 'No referrals yet — share your code to grow your network.' : 'Click any member to see their details.'}
          </p>
        )}
      </footer>
    </div>
  );
}

export default function InfiniteReferralTree() {
  // Full-screen route outside Layout: keep the Noir theme for core members on
  // a direct load; otherwise leave whatever the member shell already set.
  const { user } = useAuth();
  useCoreTheme(user?.is_core_member ? true : undefined);
  return (
    <ReactFlowProvider>
      <ReferralCanvas />
    </ReactFlowProvider>
  );
}
