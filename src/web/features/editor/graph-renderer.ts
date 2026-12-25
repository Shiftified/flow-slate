import cytoscape from 'cytoscape';
import type { ChangeKind, FlowGraph, GraphNode } from '../../../core/graph.js';
import type { Box, GraphLayout } from './graph-layout.js';
import { edgePaint, nodePaint } from './graph-symbols.js';

export type GraphMode = 'before' | 'after' | 'compare';
export type GraphSide = 'before' | 'after';
export type Scene = {
  graph: FlowGraph;
  present: FlowGraph;
  layout: GraphLayout;
  changes: ReadonlyMap<string, ChangeKind>;
  edgeChanges: ReadonlyMap<string, ChangeKind>;
  eligible: ReadonlySet<string>;
  collapsed: ReadonlySet<string>;
  side: GraphSide;
};
type Point = cytoscape.Position;
type Camera = { zoom: number; center: Point; fitted?: true };
type Branch = NonNullable<GraphNode['branch']>;
type BranchLabel = (branch: Branch) => string;
const branchKinds: readonly Branch[] = ['true', 'false', 'case', 'default'];
const defaultMinZoom = 0.15;
const absoluteMinZoom = 0.01;
const maxZoom = 2.8;
const center = (box: Box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
function focusBox(layout: GraphLayout | undefined, id: string): Box | undefined {
  const box = layout?.boxes.get(id);
  if (!box) return undefined;
  const header = layout?.labels.get(id)?.header;
  return header ? { ...box, height: header } : box;
}
function edgeRoute(
  points: Point[],
  source: Box,
  target: Box,
  basis: 'node-position' | 'endpoints' = 'node-position',
) {
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) throw Error('An execution edge has no drawable route.');
  const sourceCenter = center(source);
  const targetCenter = center(target);
  const start = basis === 'endpoints' ? first : sourceCenter;
  const end = basis === 'endpoints' ? last : targetCenter;
  const x = end.x - start.x;
  const y = end.y - start.y;
  const squared = x * x + y * y;
  if (!squared || points.length < 2) throw Error('An execution edge has no drawable route.');
  const bends =
    points.length > 2
      ? points.slice(1, -1)
      : [{ x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 }];
  return {
    distances: bends
      .map((point) => -((point.x - start.x) * y - (point.y - start.y) * x) / Math.sqrt(squared))
      .join(' '),
    weights: bends
      .map((point) => ((point.x - start.x) * x + (point.y - start.y) * y) / squared)
      .join(' '),
    start: `${first.x - sourceCenter.x}px ${first.y - sourceCenter.y}px`,
    end: `${last.x - targetCenter.x}px ${last.y - targetCenter.y}px`,
  };
}
function branchRoute(source: Box, target: Box, header: number) {
  const start = { x: center(source).x, y: source.y + header };
  const end = { x: center(target).x, y: target.y };
  const y = (start.y + end.y) / 2;
  const points =
    start.x === end.x ? [start, end] : [start, { x: start.x, y }, { x: end.x, y }, end];
  // Branch edges need the manual endpoint basis because their node bounds overlap.
  return edgeRoute(points, source, target, 'endpoints');
}

const styles: NonNullable<cytoscape.CytoscapeOptions['style']> = [
  {
    selector: 'node',
    style: {
      shape: 'round-rectangle',
      'corner-radius': '7px',
      width: 'data(width)',
      height: 'data(height)',
      padding: '0px',
      'background-color': 'data(body)',
      'border-width': 2,
      'border-color': 'data(marker)',
      label: 'data(label)',
      'text-wrap': 'wrap',
      'text-overflow-wrap': 'whitespace',
      'text-max-width': 'data(labelWidth)',
      'text-valign': 'center',
      'text-halign': 'left-inside',
      'text-margin-x': 46,
      'font-size': 14,
      'font-family': '"Segoe UI", sans-serif',
      'line-height': 1.2,
      color: '#162942',
      'min-zoomed-font-size': 6,
      'background-image': 'data(icon)',
      'background-width': 'data(width)',
      'background-height': 'data(iconHeight)',
      'background-position-x': 0,
      'background-position-y': '50%',
      'background-fit': 'none',
      'overlay-opacity': 0,
      'z-index-compare': 'manual',
      'z-index': (element: cytoscape.NodeSingular | cytoscape.EdgeSingular) =>
        Number(element.data('layer')),
    },
  },
  {
    selector: 'node[structural="yes"]',
    style: {
      'text-valign': 'top',
      'text-margin-y': (element: cytoscape.NodeSingular | cytoscape.EdgeSingular) =>
        Number(element.data('titleMargin')),
      'font-weight': 600,
      'background-fill': 'linear-gradient',
      'background-gradient-direction': 'to-bottom',
      'background-gradient-stop-colors': (
        element: cytoscape.NodeSingular | cytoscape.EdgeSingular,
      ) => [
        String(element.data('headerFill')),
        String(element.data('headerFill')),
        String(element.data('separator')),
        String(element.data('body')),
        String(element.data('body')),
      ],
      'background-gradient-stop-positions': (
        element: cytoscape.NodeSingular | cytoscape.EdgeSingular,
      ) => String(element.data('stops')).split(' '),
      'background-position-y': 0,
    },
  },
  {
    selector: 'node[kind="branch"]',
    style: {
      'font-weight': 400,
      'font-size': 13,
    },
  },
  {
    selector: 'node[empty="yes"]',
    style: {
      'border-style': 'dashed',
      color: '#637387',
      opacity: 0.78,
    },
  },
  { selector: 'node.hovered', style: { 'background-color': '#ebf3fc', 'border-color': '#2886de' } },
  { selector: 'node.chosen', style: { 'background-color': '#cfe4fa', 'border-color': '#0f6cbd' } },
  {
    selector: 'node[structural="yes"].hovered',
    style: {
      'background-gradient-stop-colors': (
        element: cytoscape.NodeSingular | cytoscape.EdgeSingular,
      ) => [
        '#ebf3fc',
        '#ebf3fc',
        '#b4d6fa',
        String(element.data('body')),
        String(element.data('body')),
      ],
    },
  },
  {
    selector: 'node[structural="yes"].chosen',
    style: {
      'background-gradient-stop-colors': (
        element: cytoscape.NodeSingular | cytoscape.EdgeSingular,
      ) => [
        '#cfe4fa',
        '#cfe4fa',
        '#77b7f7',
        String(element.data('body')),
        String(element.data('body')),
      ],
    },
  },
  {
    selector: 'node[ghost="yes"]',
    style: { opacity: 0.2, 'border-style': 'dashed', events: 'no' },
  },
  {
    selector: 'edge',
    style: {
      width: 1.8,
      'curve-style': 'segments',
      'edge-distances': 'node-position',
      'segment-distances': 'data(distances)',
      'segment-weights': 'data(weights)',
      'source-endpoint': 'data(start)',
      'target-endpoint': 'data(end)',
      'target-arrow-shape': 'triangle',
      'arrow-scale': 0.8,
      'line-color': 'data(marker)',
      'target-arrow-color': 'data(marker)',
      'target-label': 'data(statusLabel)',
      'target-text-offset': 24,
      'font-size': 15,
      'font-weight': 700,
      'font-family': '"Segoe UI Symbol", "Segoe UI", sans-serif',
      'min-zoomed-font-size': 7,
      color: 'data(marker)',
      'text-background-opacity': 0,
      'text-border-width': 0,
      'z-index-compare': 'manual',
      'z-index': (element: cytoscape.NodeSingular | cytoscape.EdgeSingular) =>
        Number(element.data('layer')),
      'overlay-opacity': 0,
    },
  },
  {
    selector: 'edge[statusKind="failure"]',
    style: { 'line-style': 'dashed', 'line-dash-pattern': [9, 4] },
  },
  {
    selector: 'edge[statusKind="timeout"]',
    style: { 'line-style': 'dashed', 'line-dash-pattern': [4, 4] },
  },
  {
    selector: 'edge[statusKind="skip"], edge[statusKind="unknown"]',
    style: { 'line-style': 'dotted' },
  },
  {
    selector: 'edge[statusKind="mixed"]',
    style: { 'line-style': 'dashed', 'line-dash-pattern': [9, 3, 2, 3] },
  },
  {
    selector: 'edge[grouping="yes"]',
    style: {
      width: 1.3,
      // Cytoscape 3.35 accepts the endpoints basis; its edge style type omits it.
      'edge-distances': 'endpoints' as cytoscape.Css.Edge['edge-distances'],
      'target-arrow-shape': 'none',
      'line-color': '#8d9cb1',
      'line-style': 'dashed',
      'line-dash-pattern': [3, 3],
    },
  },
  {
    selector: 'edge[hasLabel="yes"]',
    style: {
      'text-background-color': '#ffffff',
      'text-background-opacity': 1,
      'text-background-padding': '3px',
      'text-background-shape': 'roundrectangle',
      'text-border-width': 1,
      'text-border-opacity': 0.7,
      'text-border-color': 'data(marker)',
    },
  },
  {
    selector: 'edge[ghost="yes"]',
    style: {
      opacity: 0.16,
      'target-label': '',
      'text-background-opacity': 0,
      'text-border-width': 0,
      events: 'no',
    },
  },
];

export class GraphRenderer {
  private readonly views: cytoscape.Core[];
  private readonly observer: ResizeObserver;
  private readonly sizes: Point[] = [];
  private scenes: Scene[] = [];
  private mode: GraphMode | null = null;
  private syncing = false;
  private readonly cameras = new Map<GraphMode, Camera>();
  private readonly branchLabels = new Map<Branch, string>();
  private selected: string | null = null;
  private minZoom = defaultMinZoom;
  private clampZoom(zoom: number) {
    return Math.max(this.minZoom, Math.min(maxZoom, zoom));
  }
  constructor(
    hosts: HTMLDivElement[],
    private choose: (id: string, side: GraphSide) => void,
    private toggle: (id: string) => void,
  ) {
    this.views = hosts.map((container) =>
      cytoscape({
        container,
        style: styles,
        elements: [],
        layout: { name: 'preset', fit: false },
        autoungrabify: true,
        autounselectify: true,
        boxSelectionEnabled: false,
        minZoom: defaultMinZoom,
        maxZoom,
        wheelSensitivity: 5,
      }),
    );
    this.observer = new ResizeObserver(() => {
      if (!this.resizeViews() || !this.mode) return;
      const camera = this.cameras.get(this.mode);
      if (camera && !camera.fitted) this.moveCamera(camera);
      else this.fit();
    });
    for (const host of hosts) this.observer.observe(host);
    this.views.forEach((view, index) => {
      view.on('viewport', () => {
        const size = this.sizes[0];
        if (this.syncing || !this.mode || !size?.x || !size.y) return;
        if (index !== 0 && this.mode !== 'compare') return;
        const zoom = view.zoom();
        const pan = view.pan();
        this.cameras.set(this.mode, {
          zoom,
          center: { x: (size.x / 2 - pan.x) / zoom, y: (size.y / 2 - pan.y) / zoom },
        });
        if (this.mode === 'compare') this.setViewport(zoom, pan, view);
      });
      view.on('tap', 'node', (event) => {
        const node = event.target as cytoscape.NodeSingular;
        const scene = this.scenes[index];
        const box = scene?.layout.boxes.get(node.id());
        if (!scene || !box || node.data('ghost') === 'yes' || node.data('kind') === 'branch')
          return;
        const header = Number(node.data('header'));
        if (header && event.position.y > box.y + header) return;
        if (
          header &&
          this.mode !== 'compare' &&
          scene.eligible.has(node.id()) &&
          event.position.x > box.x + box.width - 34
        )
          this.toggle(node.id());
        else this.choose(node.id(), scene.side);
      });
      let hovered: cytoscape.NodeSingular | undefined;
      const hover = (next?: cytoscape.NodeSingular) => {
        if (hovered === next) return;
        hovered?.removeClass('hovered');
        hovered = next;
        hovered?.addClass('hovered');
      };
      view.on('mousemove', 'node', (event) => {
        const node = event.target as cytoscape.NodeSingular;
        const box = this.scenes[index]?.layout.boxes.get(node.id());
        const header = Number(node.data('header'));
        const interactive = box && node.data('ghost') !== 'yes' && node.data('kind') !== 'branch';
        hover(interactive && (!header || event.position.y <= box.y + header) ? node : undefined);
      });
      view.on('mouseout', 'node', () => hover());
    });
  }

  private resizeViews() {
    let changed = false;
    this.views.forEach((view, index) => {
      const host = view.container();
      const size = { x: host?.clientWidth ?? 0, y: host?.clientHeight ?? 0 };
      const previous = this.sizes[index];
      if (previous?.x === size.x && previous.y === size.y) return;
      this.sizes[index] = size;
      if (size.x && size.y) {
        view.resize();
        changed = true;
      }
    });
    return changed;
  }

  private setViewport(zoom: number, pan: Point, source?: cytoscape.Core) {
    this.syncing = true;
    const count = this.mode === 'compare' ? 2 : 1;
    for (const view of this.views.slice(0, count)) {
      if (view === source) continue;
      const previous = view.pan();
      if (view.zoom() !== zoom || previous.x !== pan.x || previous.y !== pan.y)
        view.viewport({ zoom, pan });
    }
    this.syncing = false;
  }

  private moveCamera(camera: Camera) {
    if (!this.mode) return;
    this.cameras.set(this.mode, camera);
    const size = this.sizes[0];
    if (!size?.x || !size.y) return;
    const { zoom, center } = camera;
    this.setViewport(zoom, { x: size.x / 2 - center.x * zoom, y: size.y / 2 - center.y * zoom });
  }

  private controlsCorner(): Point | undefined {
    const host = this.views[this.mode === 'compare' ? 1 : 0]?.container();
    const tools = host?.closest('.graph-canvases')?.querySelector('.graph-viewport-controls');
    if (!host || !tools) return undefined;
    const canvas = host.getBoundingClientRect();
    const controls = tools.getBoundingClientRect();
    if (!controls.width || !controls.height) return undefined;
    return { x: controls.left - canvas.left - 6, y: controls.top - canvas.top - 6 };
  }

  setScenes(
    mode: GraphMode,
    scenes: Scene[],
    branchLabel: BranchLabel,
    selected: string | null,
    anchorId: string | null,
  ) {
    const oldBox =
      anchorId && mode === this.mode ? focusBox(this.scenes[0]?.layout, anchorId) : undefined;
    this.mode = mode;
    this.scenes = scenes;
    scenes.forEach((scene, index) => {
      const view = this.views[index] as cytoscape.Core;
      const presentNodes = new Map(scene.present.nodes.map((node) => [node.id, node]));
      const present = new Set(presentNodes.keys());
      const presentParents = new Set(
        scene.present.nodes.map((item) => item.parent).filter(Boolean),
      );
      const presentEdges = new Set(scene.present.edges.map((edge) => edge.id));
      const byId = new Map(scene.graph.nodes.map((node) => [node.id, node]));
      const layers = new Map<string, number>();
      const layer = (node: GraphNode) => {
        const pending: GraphNode[] = [];
        let current: GraphNode | undefined = node;
        while (current && !layers.has(current.id)) {
          pending.push(current);
          current = current.parent ? byId.get(current.parent) : undefined;
        }
        let value = current ? (layers.get(current.id) ?? 0) : -3;
        for (const ancestor of pending.reverse()) {
          value += 3;
          layers.set(ancestor.id, value);
        }
        return value;
      };
      const elements: cytoscape.ElementDefinition[] = scene.graph.nodes.map((node) => {
        const box = scene.layout.boxes.get(node.id) as Box;
        const label = scene.layout.labels.get(node.id);
        const actual = presentNodes.get(node.id) ?? node;
        const structural = node.kind === 'container' || node.kind === 'branch';
        const header = label?.header ?? 0;
        const width = box.width - 2;
        const height = box.height - 2;
        const disclosure =
          mode !== 'compare' && scene.eligible.has(node.id)
            ? scene.collapsed.has(node.id)
              ? 'expand'
              : 'collapse'
            : null;
        const change = scene.changes.get(node.id) ?? 'unchanged';
        const empty =
          structural &&
          present.has(node.id) &&
          !scene.collapsed.has(node.id) &&
          !presentParents.has(node.id);
        return {
          group: 'nodes',
          position: center(box),
          data: {
            id: node.id,
            kind: node.kind,
            semanticParent: node.parent,
            structural: structural ? 'yes' : 'no',
            width,
            height,
            header,
            label:
              node.branch && !node.name ? branchLabel(node.branch) : (label?.label ?? node.name),
            labelWidth: label?.labelWidth ?? 140,
            titleMargin: (header + (label?.lines ?? 1) * 17) / 2,
            layer: layer(node) + 2,
            change,
            empty: empty ? 'yes' : 'no',
            ghost: present.has(node.id) ? 'no' : 'yes',
            ...nodePaint(actual, width, header, disclosure, change, empty),
            stops: [0, Math.max(0, header - 1), header, header, height]
              .map((stop) => `${(stop / height) * 100}%`)
              .join(' '),
          },
        };
      });
      for (const edge of scene.graph.edges) {
        const grouping = edge.kind === 'entry' && byId.get(edge.target)?.kind === 'branch';
        if (edge.kind !== 'execution' && !grouping) continue;
        const source = scene.layout.boxes.get(edge.source) as Box;
        const target = scene.layout.boxes.get(edge.target) as Box;
        const route = grouping
          ? branchRoute(source, target, scene.layout.labels.get(edge.source)?.header ?? 0)
          : edgeRoute(scene.layout.routes.get(edge.id) ?? [], source, target);
        const sourceLayer = layer(byId.get(edge.source) as GraphNode);
        const targetLayer = layer(byId.get(edge.target) as GraphNode);
        const change = grouping ? 'unchanged' : (scene.edgeChanges.get(edge.id) ?? 'unchanged');
        elements.push({
          group: 'edges',
          data: {
            id: edge.id,
            source: edge.source,
            target: edge.target,
            grouping: grouping ? 'yes' : 'no',
            ...route,
            ...edgePaint(edge.statuses, change),
            ghost: presentEdges.has(edge.id) ? 'no' : 'yes',
            layer: grouping ? sourceLayer + 3 : Math.min(sourceLayer, targetLayer) + 1,
          },
        });
      }
      view.batch(() => {
        view.elements().remove();
        view.add(elements);
        view.elements().panify();
      });
    });
    this.resizeViews();
    const camera = this.cameras.get(mode);
    const nextBox = anchorId ? focusBox(scenes[0]?.layout, anchorId) : undefined;
    if (camera && oldBox && nextBox) {
      const oldAnchor = center(oldBox);
      const nextAnchor = center(nextBox);
      this.moveCamera({
        zoom: camera.zoom,
        center: {
          x: camera.center.x + nextAnchor.x - oldAnchor.x,
          y: camera.center.y + nextAnchor.y - oldAnchor.y,
        },
      });
    } else if (camera && !camera.fitted && this.showsAnyNode(camera)) this.moveCamera(camera);
    else this.fit();
    this.selected = null;
    this.present(branchLabel, selected);
  }

  // An edit can move the whole layout away from a camera saved before it.
  private showsAnyNode({ zoom, center }: Camera) {
    const size = this.sizes[0];
    if (!size?.x || !size.y) return true;
    const x = size.x / 2 / zoom;
    const y = size.y / 2 / zoom;
    return [...(this.scenes[0]?.layout.boxes.values() ?? [])].some(
      (box) =>
        box.x < center.x + x &&
        box.x + box.width > center.x - x &&
        box.y < center.y + y &&
        box.y + box.height > center.y - y,
    );
  }

  present(branchLabel: BranchLabel, selected: string | null) {
    let localeChanged = false;
    for (const branch of branchKinds) {
      const label = branchLabel(branch);
      if (label === this.branchLabels.get(branch)) continue;
      this.branchLabels.set(branch, label);
      localeChanged = true;
    }
    if (!localeChanged && selected === this.selected) return;
    this.scenes.forEach((scene, index) => {
      const view = this.views[index] as cytoscape.Core;
      view.batch(() => {
        if (selected !== this.selected) {
          if (this.selected) view.getElementById(this.selected).removeClass('chosen');
          if (selected) view.getElementById(selected).addClass('chosen');
        }
        if (localeChanged) {
          for (const node of scene.graph.nodes) {
            if (node.branch && !node.name) {
              view.getElementById(node.id).data('label', this.branchLabels.get(node.branch));
            }
          }
        }
      });
    });
    this.selected = selected;
  }

  focus(id: string): boolean {
    const layout = this.scenes[0]?.layout;
    const header = focusBox(layout, id);
    if (!header || !this.mode) return false;
    const label = layout?.labels.get(id);
    const box = label?.header ? { ...header, width: Math.min(header.width, label.width) } : header;
    if (this.resizeViews() && this.cameras.get(this.mode)?.fitted) this.fit();
    const camera = this.cameras.get(this.mode);
    const size = this.sizes[0];
    const readableZoom = 0.8;
    if (camera && camera.zoom >= 0.6 && size?.x && size.y) {
      const { zoom, center } = camera;
      const left = (box.x - center.x) * zoom + size.x / 2;
      const top = (box.y - center.y) * zoom + size.y / 2;
      const right = left + box.width * zoom;
      const bottom = top + box.height * zoom;
      const corner = this.controlsCorner();
      const inView = left >= 8 && top >= 8 && right <= size.x - 8 && bottom <= size.y - 8;
      if (inView && (!corner || right <= corner.x || bottom <= corner.y)) {
        this.moveCamera(camera);
        return true;
      }
    }
    this.moveCamera({ zoom: Math.max(readableZoom, camera?.zoom ?? 1), center: center(box) });
    return true;
  }

  fit() {
    this.resizeViews();
    const view = this.views[0];
    const size = this.sizes[0];
    if (!view?.nodes().length || !size?.x || !size.y) return;
    const padding = 30;
    const bounds = view.elements().boundingBox();
    const graphCenter = { x: (bounds.x1 + bounds.x2) / 2, y: (bounds.y1 + bounds.y2) / 2 };
    const rawFit = Math.min((size.x - 2 * padding) / bounds.w, (size.y - 2 * padding) / bounds.h);
    this.minZoom = Math.max(absoluteMinZoom, Math.min(defaultMinZoom, rawFit));
    for (const candidate of this.views) candidate.minZoom(this.minZoom);
    let zoom = this.clampZoom(rawFit);
    let cameraCenter = graphCenter;

    const corner = this.controlsCorner();
    if (corner) {
      const { x: right, y: bottom } = corner;
      const thresholdX = graphCenter.x + (right - size.x / 2) / zoom;
      const thresholdY = graphCenter.y + (bottom - size.y / 2) / zoom;
      for (const box of this.scenes[0]?.layout.boxes.values() ?? []) {
        if (box.x + box.width <= thresholdX || box.y + box.height <= thresholdY) continue;
        const leftZoom = (right - padding) / bounds.w;
        const topZoom = (bottom - padding) / bounds.h;
        if (Math.max(leftZoom, topZoom) <= 0) break;
        const keepLeft = leftZoom >= topZoom;
        zoom = this.clampZoom(Math.min(zoom, Math.max(leftZoom, topZoom)));
        cameraCenter = {
          x: graphCenter.x + (keepLeft ? (size.x - padding - right) / (2 * zoom) : 0),
          y: graphCenter.y + (keepLeft ? 0 : (size.y - padding - bottom) / (2 * zoom)),
        };
        break;
      }
    }
    this.moveCamera({ zoom, center: cameraCenter, fitted: true });
  }
  reset() {
    const view = this.views[0];
    if (!view?.nodes().length) return;
    this.resizeViews();
    const bounds = view.elements().boundingBox();
    this.moveCamera({
      zoom: 1,
      center: { x: (bounds.x1 + bounds.x2) / 2, y: (bounds.y1 + bounds.y2) / 2 },
    });
  }
  zoom(factor: number) {
    const camera = this.mode ? this.cameras.get(this.mode) : undefined;
    if (!camera) return;
    this.resizeViews();
    this.moveCamera({ center: camera.center, zoom: this.clampZoom(camera.zoom * factor) });
  }
  dispose() {
    this.observer.disconnect();
    for (const view of this.views) view.destroy();
    this.scenes = [];
  }
}
