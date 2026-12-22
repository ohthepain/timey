type Rect = { x: number; y: number; width: number; height: number };
type ScreenElement = Rect & {
  id: number;
  role: string;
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
  'img',
  'svg:not([data-component="ScoreView"] > svg)',
  '[inert]',
  '[aria-hidden="true"]',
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
const labels = new Set(
  'Good Early Late Missed Exercises Home Modules Sequence Dev Admin Slave INT Metronome EXT MIDI Login Account Kick Snare Tempo Save Cancel Open Close Settings Home Methods Users Practice Play Pause Stop Edit Delete Add Remove Next Previous Back Menu Copy Search Submit Start Record Help File View Select Apply Done Options'.split(
    ' '
  )
);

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
function safeLabel(el: Element, role: string) {
  if (el.childNodes.length !== 1 || !(el.firstChild instanceof Text)) return role;
  const text = el.firstChild.data.trim();
  return labels.has(text) ? text : role;
}
function describe(el: Element, rect: Rect, id: number, masks: Rect[]): ScreenElement {
  const role = roleOf(el);
  const label = masks.some((mask) => overlaps(mask, rect)) ? role : safeLabel(el, role);
  return {
    ...rect,
    id,
    role,
    label,
    component: componentOf(el),
    hovered: el.matches(':hover'),
    selected: el.matches('[aria-selected=true],[aria-pressed=true],[aria-checked=true],details[open]'),
  };
}
function paintText(ctx: CanvasRenderingContext2D, el: Element, style: CSSStyleDeclaration) {
  for (const node of el.childNodes) if (node instanceof Text) paintNode(ctx, node, style);
}
function paintNode(ctx: CanvasRenderingContext2D, node: Text, style: CSSStyleDeclaration) {
  const text = node.data.trim();
  if (!text) return;
  const range = document.createRange();
  range.selectNodeContents(node);
  const box = range.getBoundingClientRect();
  if (!labels.has(text) && !node.parentElement?.hasAttribute('data-screen-title')) {
    obscure(ctx, box);
    return;
  }
  ctx.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = style.color;
  ctx.fillText(text, box.x, box.y + box.height / 2, box.width);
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
  const text = mark.textContent || '';
  if (!labels.has(text) && !/^[\uE000-\uF8FF0-9]{1,4}$/.test(text)) return;
  ctx.font = style.font;
  ctx.fillText(text, mark.x.baseVal.getItem(0).value, mark.y.baseVal.getItem(0).value);
}
function paintShape(ctx: CanvasRenderingContext2D, mark: SVGGraphicsElement, style: CSSStyleDeclaration) {
  const shape = scoreShape(mark);
  if (style.fill !== 'none') ctx.fill(shape);
  if (style.stroke !== 'none') ctx.stroke(shape);
}
function scoreShape(mark: SVGGraphicsElement) {
  const shape = new Path2D(mark.getAttribute('d') ?? '');
  if (mark instanceof SVGRectElement)
    shape.rect(mark.x.baseVal.value, mark.y.baseVal.value, mark.width.baseVal.value, mark.height.baseVal.value);
  return shape;
}
function paintScore(ctx: CanvasRenderingContext2D, svg: SVGSVGElement, box: Rect) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(box.x, box.y, box.width, box.height);
  ctx.clip();
  for (const mark of svg.querySelectorAll<SVGGraphicsElement>('path,rect,text'))
    if (!mark.closest(privateRegion)) scoreMark(ctx, mark);
  ctx.restore();
}
function paint(ctx: CanvasRenderingContext2D, el: Element, box: Rect) {
  if (el instanceof SVGSVGElement) return paintScore(ctx, el, box);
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
  paintText(ctx, el, style);
  ctx.restore();
}
function exposed(el: Element, box: Rect) {
  // VexFlow disables pointer events on its SVG, so hit testing returns the score container.
  const hitTarget = el instanceof SVGSVGElement ? el.parentElement : el;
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
function paintPage(ctx: CanvasRenderingContext2D, masks: Rect[]) {
  const elements: ScreenElement[] = [];
  for (const el of document.querySelectorAll('body, body *:not(svg *)')) {
    const box = exposedBounds(el, ctx);
    if (!box) continue;
    paint(ctx, el, box);
    if (!el.matches(selector)) continue;
    const element = describe(el, box, elements.length + 1, masks);
    elements.push(element);
  }
  return elements;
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
      'Timey titles and notation are included. Other unverified text, dynamic URL segments, query parameters, fragments, media and private fields are omitted.',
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
    elements: capture.elements.filter((el) => !overlaps(el, rect)),
    omissions: [...new Set([...capture.omissions, 'Manually masked areas and their component details are omitted.'])],
  };
}
