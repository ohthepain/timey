type Rect = { x: number; y: number; width: number; height: number };
type ScreenElement = Rect & {
  id: number;
  role: string;
  actions?: string[];
  label: string;
  component: string;
  hovered: boolean;
  selected: boolean;
};
export type ScreenCapture = {
  image: string;
  width: number;
  height: number;
  url: string;
  scrollX: number;
  scrollY: number;
  revision: string;
  capturedAt: string;
  elements: ScreenElement[];
  omissions: string[];
};

const factoryUI = '.timey-project-chat,[data-factory-ui]';
const privateRegion = [
  'input',
  '[data-credential]',
  '[data-secret]',
  'select',
  'textarea',
  '[contenteditable]',
  '[data-sensitive]',
  '[data-private]',
  '[data-factory-sensitive]',
  '[data-factory-private]',
  '[data-screen-sensitive]',
  'iframe',
  'object',
  'embed',
  'video',
  'canvas',
  'img:not([src^="/assets/chat-icons/"][src$=".png"]),img[srcset]',
  '[inert]',
  '[hidden]',
].join(',');
const semantics: Record<string, string> = {
  button: 'button',
  a: 'link',
  dialog: 'dialog',
  menu: 'menu',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  nav: 'navigation',
  section: 'region',
  main: 'main',
  summary: 'button',
  details: 'group',
  article: 'article',
  header: 'banner',
  footer: 'contentinfo',
  p: 'paragraph',
  li: 'listitem',
};
const roles = new Set([
  ...Object.values(semantics),
  'menuitem',
  'tab',
  'tabpanel',
  'listbox',
  'option',
  'switch',
  'checkbox',
  'toolbar',
  'alertdialog',
  'menuitemcheckbox',
  'menuitemradio',
  'radio',
  'slider',
  'textbox',
  'combobox',
  'group',
]);
const componentRoots = new Map([
  [
    '[data-sidebar-issue-shortcuts],[data-sidebar-issue-with-lock],[data-issue-row],.issue-row,[data-github-issue-row]',
    'SidebarIssueRow',
  ],
  ['.transport-controls', 'Transport'],
  ['.modules-list', 'ModuleList'],
  ['.beat-string-editor', 'BarDefEditor'],
]);
const componentNames = new Set(
  'AddModule AppHeader AuthFeedback AuthForm AuthScreen AuthSession BarDefEditor BeatEditor BeatViewer CopyBeat DefaultCatchBoundary DrumNotePicker FactoryReturnLink GoogleSignIn Ladder LoginButton MethodsAdminPage Metronome MetronomeMidiSettings MidiChannelSelect MidiSelector ModuleList ModuleViewer NotFound PracticeFeedback PracticeSession ProjectChatWindow ScoreView ScreenComposer SettingsModal Speedometer TempoInput TimeyProjectChat Transport TransportControls TransportPrimaryButtons TransportSecondaryButtons UserError UserMenu'.split(
    ' '
  )
);
const selector = [
  'div',
  ...Object.keys(semantics),
  ...componentRoots.keys(),
  '[role]',
  '[data-component]',
  '[data-factory-component]',
].join(',');
function annotatedComponent(el: Element) {
  const root = el.closest('[data-factory-component],[data-component]');
  return root?.getAttribute('data-factory-component') || root?.getAttribute('data-component') || '';
}
function componentOf(el: Element) {
  const name = annotatedComponent(el);
  if (componentNames.has(name)) return name;
  for (const [selector, component] of componentRoots) if (el.closest(selector)) return component;
  return '';
}
function visible(el: Element) {
  if (el.checkVisibility) return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  return !['hidden', 'collapse'].includes(getComputedStyle(el).visibility);
}
function bounds(el: Element, w: number, h: number): Rect | undefined {
  if (!visible(el)) return;
  const b = el.getBoundingClientRect();
  const x = Math.max(0, Math.floor(b.left)),
    y = Math.max(0, Math.floor(b.top));
  const width = Math.min(w, Math.ceil(b.right)) - x,
    height = Math.min(h, Math.ceil(b.bottom)) - y;
  if (width > 0 && height > 0) return { x, y, width, height };
}
function overlaps(a: Rect, b: Rect) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}
function surface(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error('Screen omitted because a safe preview is unavailable.');
  return ctx;
}
function obscure(ctx: CanvasRenderingContext2D, r: Rect) {
  ctx.fillStyle = '#474b50';
  ctx.fillRect(r.x, r.y, r.width, r.height);
}
function roleOf(el: Element) {
  const suggested = el.getAttribute('role') || '';
  return roles.has(suggested) ? suggested : semantics[el.localName] || 'group';
}
const credential =
  /(?:password|passphrase|credentials?|secret|token|api[ _-]?key|access[ _-]?key|authorization)["']?\s*(?:[:=]|\bis\s+)|\b(?:bearer\s+\S+|gh[pousr]_|github_pat_|sk-[\w-]{8}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.)|-----BEGIN [\w ]*PRIVATE KEY-----|:\/\/[^/\s]+:[^/\s]+@/i;

function sidebarActions(el: Element) {
  const row = el.closest('[data-sidebar-issue-shortcuts]');
  if (!row) return;
  return Array.from(row.querySelectorAll('[data-sidebar-issue-chat],[data-sidebar-issue-play]'))
    .filter((child) => !child.closest(privateRegion))
    .map((child) => (child.matches('[data-sidebar-issue-chat]') ? 'Chat' : 'Start or resume issue'));
}

function describe(el: Element, rect: Rect, id: number): ScreenElement {
  return {
    ...rect,
    id,
    role: roleOf(el),
    actions: sidebarActions(el),
    label: '',
    component: componentOf(el),
    hovered: el.matches(':hover'),
    selected: el.matches('[aria-selected=true],[aria-pressed=true],[aria-checked=true],details[open]'),
  };
}

function controlName(el: Element) {
  if (!el.matches('button,a,[role=button],[role=link]')) return '';
  const name = el.getAttribute('aria-label') ?? '';
  return credential.test(name) ? '' : name;
}

function paintNode(ctx: CanvasRenderingContext2D, node: Text, el: Element) {
  const range = document.createRange();
  const words = [];
  for (const match of node.data.matchAll(/\S+/gu)) {
    range.setStart(node, match.index);
    range.setEnd(node, match.index + match[0].length);
    const rect = range.getBoundingClientRect();
    if (!rect.width || !exposed(el, rect)) continue;
    ctx.fillText(match[0], rect.x, rect.y + rect.height / 2, rect.width);
    words.push(match[0]);
  }
  return words.join(' ');
}

function paintText(ctx: CanvasRenderingContext2D, el: Element, style: CSSStyleDeclaration) {
  ctx.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = style.color;
  const labels = [controlName(el)];
  for (const node of el.childNodes) if (node instanceof Text) labels.push(paintNode(ctx, node, el));
  return [...new Set(labels.filter(Boolean))].join(' ');
}
function scoreMark(ctx: CanvasRenderingContext2D, mark: SVGGraphicsElement) {
  const matrix = mark.getScreenCTM();
  if (!matrix || !visible(mark)) return;
  const style = getComputedStyle(mark);
  ctx.setTransform(matrix);
  ctx.fillStyle = style.fill;
  ctx.strokeStyle = style.stroke;
  ctx.lineWidth = parseFloat(style.strokeWidth);
  if (mark instanceof SVGTextElement) paintGlyph(ctx, mark, style);
  else paintShape(ctx, mark, style);
}
function paintGlyph(ctx: CanvasRenderingContext2D, mark: SVGTextElement, style: CSSStyleDeclaration) {
  const text = String(mark.textContent);
  if (!/^[\uE000-\uF8FF0-9]{1,4}$/.test(text)) return;
  ctx.font = style.font;
  const { x, y } = mark.getStartPositionOfChar(0);
  ctx.fillText(text, x, y);
}
function paintShape(ctx: CanvasRenderingContext2D, mark: SVGGraphicsElement, style: CSSStyleDeclaration) {
  const shape = new Path2D(mark.getAttribute('d') ?? '');
  scoreShape(shape, mark);
  if (style.fill !== 'none') ctx.fill(shape);
  if (style.stroke !== 'none') ctx.stroke(shape);
}
function scoreShape(shape: Path2D, mark: SVGGraphicsElement) {
  if (mark instanceof SVGCircleElement)
    shape.arc(mark.cx.baseVal.value, mark.cy.baseVal.value, mark.r.baseVal.value, 0, Math.PI * 2);
  if (mark instanceof SVGRectElement)
    shape.rect(mark.x.baseVal.value, mark.y.baseVal.value, mark.width.baseVal.value, mark.height.baseVal.value);
  drawLines(shape, mark);
}
function drawLines(shape: Path2D, mark: SVGGraphicsElement) {
  if (mark instanceof SVGLineElement) {
    shape.moveTo(mark.x1.baseVal.value, mark.y1.baseVal.value);
    shape.lineTo(mark.x2.baseVal.value, mark.y2.baseVal.value);
  }
  if (mark instanceof SVGPolygonElement) shape.addPath(new Path2D('M' + mark.getAttribute('points') + 'Z'));
  if (mark instanceof SVGPolylineElement) shape.addPath(new Path2D('M' + mark.getAttribute('points')));
}
function paintScore(ctx: CanvasRenderingContext2D, svg: SVGSVGElement, box: Rect) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(box.x, box.y, box.width, box.height);
  ctx.clip();
  for (const mark of svg.querySelectorAll<SVGGraphicsElement>('path,rect,text,circle,line,polyline,polygon'))
    if (!mark.closest(privateRegion)) scoreMark(ctx, mark);
  ctx.restore();
}
function paintIcon(ctx: CanvasRenderingContext2D, el: HTMLImageElement, box: Rect) {
  const asset = el.currentSrc.slice(location.origin.length);
  if (!el.naturalWidth || !/^\/assets\/chat-icons\/[\w-]+\.png$/.test(asset)) return '';
  if (el.currentSrc === location.origin + asset) ctx.drawImage(el, box.x, box.y, box.width, box.height);
  return '';
}
function paint(ctx: CanvasRenderingContext2D, el: Element, box: Rect) {
  if (el instanceof HTMLImageElement) return paintIcon(ctx, el, box);
  if (el instanceof SVGSVGElement) {
    paintScore(ctx, el, box);
    return '';
  }
  return paintBox(ctx, el, box);
}
function paintBox(ctx: CanvasRenderingContext2D, el: Element, box: Rect) {
  const style = getComputedStyle(el);
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(box.x, box.y, box.width, box.height, parseFloat(style.borderTopLeftRadius) || 0);
  ctx.clip();
  ctx.fillStyle = style.backgroundColor;
  ctx.fillRect(box.x, box.y, box.width, box.height);
  ctx.strokeStyle = style.borderTopColor;
  const border = parseFloat(style.borderTopWidth);
  if (border > 0) {
    ctx.lineWidth = border * 2;
    ctx.stroke();
  }
  const text = paintText(ctx, el, style);
  ctx.restore();
  return text;
}
function exposed(el: Element, box: Rect) {
  // VexFlow disables pointer events on its SVG, so hit testing returns the score container.
  const hitTarget = getComputedStyle(el).pointerEvents === 'none' ? el.parentElement : el;
  const points = [
    [0.5, 0.5],
    [0.1, 0.1],
    [0.9, 0.9],
    [0.9, 0.1],
    [0.1, 0.9],
  ];
  return points.some(([x, y]) => {
    const stack = document.elementsFromPoint(box.x + box.width * x, box.y + box.height * y);
    const top = stack.find((candidate) => !candidate.closest(factoryUI));
    return top && hitTarget?.contains(top);
  });
}
export function screenPath(pathname: string) {
  const safePath = pathname.split(/[?#]/, 1)[0];
  if (/^\/auth\/(login|signup|forgot-password|reset-password)$/.test(safePath)) return safePath;
  const segments = safePath.split('/').filter(Boolean);
  const paths = new Set(['methods', 'method', 'module', 'users', 'sequence', 'auth', 'redirect', 'login']);
  const path = segments.map((part, i) => (i === 0 && paths.has(part) ? part : '~'));
  return '/' + path.join('/');
}
function exposedBounds(el: Element, ctx: CanvasRenderingContext2D) {
  if (el.closest(factoryUI + ',' + privateRegion)) return;
  const box = bounds(el, ctx.canvas.width, ctx.canvas.height);
  if (box && exposed(el, box)) return box;
}
const labelBounds = new WeakMap<ScreenElement, Rect[]>();
function appendLabel(records: Map<Element, ScreenElement>, el: Element, box: Rect, text: string) {
  if (!text) return;
  for (let parent: Element | null = el; parent; parent = parent.parentElement) {
    const record = records.get(parent);
    if (!record) continue;
    record.label = (record.label + ' ' + text).trim().slice(0, 512);
    labelBounds.get(record)?.push(box);
  }
}
function credentialContainer(el: Element) {
  if (el.closest(factoryUI + ',' + privateRegion + ',script,style')) return [];
  const root = el.closest('p,li,pre,tr,button,a,div,section') ?? el;
  return [root, ...root.querySelectorAll('*')];
}
function credentialRegions() {
  const regions = new Set<Element>();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!credential.test(String(node.textContent))) continue;
    if (!el) continue;
    credentialContainer(el).forEach((item) => regions.add(item));
  }
  return regions;
}

const targets = new WeakMap<ScreenElement, { node: Element; layer: number }>();
function register(records: Map<Element, ScreenElement>, el: Element, box: Rect) {
  if (!el.matches(selector)) return;
  const record = describe(el, box, records.size + 1);
  records.set(el, record);
  labelBounds.set(record, []);
  let layer = 0;
  for (let node: Element | null = el; node; node = node.parentElement)
    layer = Math.max(layer, Number.parseInt(getComputedStyle(node).zIndex) || 0);
  targets.set(record, { node: el, layer });
}
function screenLayer(element: ScreenElement) {
  return targets.get(element)?.layer ?? 0;
}
export function screenTarget(candidates: ScreenElement[], point: { x: number; y: number }) {
  const stack = document.elementsFromPoint(point.x, point.y).filter((el) => !el.closest(factoryUI));
  for (const el of stack) {
    const hit = candidates.find((candidate) => targets.get(candidate)?.node === el);
    if (hit) return hit;
  }
  return candidates.sort((a, b) => screenLayer(b) - screenLayer(a))[0];
}
function paintPage(ctx: CanvasRenderingContext2D, masks: Rect[]) {
  const records = new Map<Element, ScreenElement>();
  const secrets = credentialRegions();
  secrets.forEach((el) => {
    const box = exposedBounds(el, ctx);
    if (box) masks.push(box);
  });
  document.querySelectorAll('body, body *:not(svg *)').forEach((el) => {
    const box = exposedBounds(el, ctx);
    if (!box || secrets.has(el)) return;
    register(records, el, box);
    appendLabel(records, el, box, paint(ctx, el, box));
  });
  return Array.from(records.values(), (element) => {
    element.label ||= element.role;
    return element;
  });
}
export function captureScreen(): ScreenCapture {
  const width = innerWidth,
    height = innerHeight;
  const ctx = surface(width, height);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  const masks = Array.from(document.querySelectorAll(privateRegion))
    .filter((el) => !el.closest(factoryUI))
    .flatMap((el) => bounds(el, width, height) ?? []);
  const elements = paintPage(ctx, masks);
  for (const box of masks) obscure(ctx, box);
  return {
    width,
    height,
    url: location.origin + screenPath(location.pathname),
    revision: import.meta.env.VITE_FACTORY_REVISION || 'unknown',
    capturedAt: new Date().toISOString(),
    scrollX,
    scrollY,
    image: ctx.canvas.toDataURL('image/png'),
    elements,
    omissions: [
      'Visible text and icons are included. Private fields, detected credentials, dynamic URL segments, query parameters, fragments and media are omitted.',
    ],
  };
}
export async function maskScreen(capture: ScreenCapture, rect: Rect): Promise<ScreenCapture> {
  const ctx = surface(capture.width, capture.height);
  const image = new Image();
  image.src = capture.image;
  await image.decode();
  ctx.drawImage(image, 0, 0);
  obscure(ctx, rect);
  return {
    ...capture,
    image: ctx.canvas.toDataURL('image/png'),
    elements: capture.elements.filter(
      (el) => !overlaps(el, rect) && !labelBounds.get(el)?.some((box) => overlaps(box, rect))
    ),
    omissions: [...new Set([...capture.omissions, 'Manually masked areas and their component details are omitted.'])],
  };
}
