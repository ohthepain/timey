import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { reviewPage } from './design-review-page.mjs';

const kinds = new Set(['navigate', 'write', 'delete', 'payment', 'email']);
function geometry(edit) {
  const values = {};
  for (const key of ['width', 'height', 'padding', 'margin'])
    if (Number.isFinite(edit[key])) values[key] = edit[key] + 'px';
  const offset = (n) => (Number.isFinite(n) ? n : 0);
  values.translate = offset(edit.x) + 'px ' + offset(edit.y) + 'px';
  return values;
}
function demoStyles(edits = {}) {
  const styles = {};
  for (const [path, edit] of Object.entries(edits)) {
    if (!/^body( > [a-z][a-z0-9]*:nth-child\(\d+\))+$/.test(path)) continue;
    const target = path.replace(/^body > h1/, ':scope > h2').replace(/^body/, ':scope');
    styles[target.replace(/^:scope > (main|ul|section|output):nth-child\(\d+\)/, ':scope > $1')] = geometry(edit);
  }
  return styles;
}
function sampleComponent(simulated = []) {
  if (simulated.includes('playback')) return 'transport';
  if (simulated.includes('tempo')) return 'tempo';
}
function demonstration(versions, id) {
  const version = versions.find((item) => item.id === id);
  if (!version?.html || [version.discarded, version.status === 'failed'].some(Boolean))
    throw Error('Choose a ready version.');

  return {
    id,
    component: sampleComponent(version.simulated),
    styles: demoStyles(version.edits),
    ...sampleLayout(version.design),
  };
}
function demoAccent(accent) {
  return typeof accent === 'string' && /^#[a-f0-9]{6}$/i.test(accent) ? accent : '#315da0';
}
function sampleLayout({ accent, layout, buttonSize, sections = [], actions = [], icons } = {}) {
  return {
    accent: demoAccent(accent),
    layout: ['columns', 'row'].includes(layout) ? layout : 'stack',
    buttonSize: ['large', 'compact'].includes(buttonSize) ? buttonSize : 'medium',
    sectionCount: Math.min(sections.length, 30),
    icons: icons === 'symbols',
    actions: actions
      .map((item) => item.kind)
      .filter((kind) => kinds.has(kind))
      .slice(0, 30),
  };
}

function sharedVersions(session, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 8) throw Error('Choose one to eight versions to share.');
  return [...new Set(ids)].map((id) => demonstration(session.design.versions, id));
}
function snapshot(session, { ids, minutes }, actor) {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) throw Error('Choose an expiry within seven days.');
  const versions = sharedVersions(session, ids);
  return {
    id: randomUUID(),
    actor,
    versions,
    sessionId: session.id,
    expires: Date.now() + minutes * 60000,
    feedback: [],
  };
}

function active(share) {
  return share && !share.revoked && Date.now() < share.expires;
}
function annotation(box) {
  if (!box) return null;
  const { x, y, width, height } = box;
  if (![x, y, width, height].every((v) => Number.isFinite(v) && v >= 0 && v <= 100)) throw Error();
  if (Math.max(x + width, y + height) > 100.01) throw Error();
  return { x, y, width, height };
}

function validText(value, limit) {
  return typeof value === 'string' && value.length <= limit;
}
async function readBody(req) {
  let body = '';
  for await (const part of req.setEncoding('utf8')) {
    body += part;
    if (body.length > 12000) throw Error();
  }
  return JSON.parse(body);
}
async function readFeedback(req) {
  const { id, element, comment, preferred, box } = await readBody(req);
  if (![validText(comment, 1500), validText(element, 80)].every(Boolean)) throw Error();
  if (!comment.trim() && preferred !== true) throw Error();
  return { id, comment, preferred: preferred === true, element, box: annotation(box), at: Date.now() };
}

async function feedback(req, share) {
  const entry = await readFeedback(req);
  if (!active(share) || share.feedback.length >= 200) throw Error();
  if (!share.versions.some((v) => v.id === entry.id)) throw Error();
  share.feedback.push(entry);
}

function headers(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function configuredOrigin(port) {
  if (!process.env.FACTORY_REVIEW_ORIGIN) return 'http://127.0.0.1:' + port;
  const url = new URL(process.env.FACTORY_REVIEW_ORIGIN);
  if (
    ![
      url.protocol === 'https:',
      url.origin === process.env.FACTORY_REVIEW_ORIGIN,
      process.env.FACTORY_REVIEW_PORT,
    ].every(Boolean)
  )
    throw Error('Set the dedicated HTTPS review origin and local review port.');
  return url.origin;
}

export class DesignShares {
  links = new Map();
  async action(session, input, actor) {
    if (input.command === 'revoke') {
      const link = [...this.links.values()].find(
        (entry) => entry.sessionId === session.id && entry.id === input.shareId
      );
      if (!link) throw Error('Choose an existing link.');
      link.revoked = true;
      link.revokedBy = actor;
      return;
    }
    const share = snapshot(session, input, actor);
    this.ready ??= this.listen().catch((error) => {
      this.close();
      throw error;
    });
    await this.ready;
    this.links.set(randomBytes(32).toString('hex'), share);
  }
  list(sessionId) {
    return [...this.links]
      .filter(([, s]) => s.sessionId === sessionId)
      .map(([token, s]) => ({
        id: s.id,
        actor: s.actor,
        expires: s.expires,
        revoked: s.revoked,
        revokedBy: s.revokedBy,
        feedback: s.feedback,
        ids: s.versions.map((v) => v.id),
        url: active(s) ? this.origin + '/#' + token : null,
      }));
  }
  async listen() {
    this.server = createServer((req, res) => {
      headers(res);
      this.handle(req, res).catch(() => res.writeHead(403).end());
    });
    this.server.listen(Number(process.env.FACTORY_REVIEW_PORT || 0), '127.0.0.1');
    await once(this.server, 'listening');
    this.origin = configuredOrigin(this.server.address().port);
    this.server.unref();
  }
  authorize(req) {
    if (req.url !== '/review') throw Error();
    const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization)?.[1];
    const share = this.links.get(token);
    if (!active(share)) throw Error();
    return share;
  }
  async handle(req, res) {
    if (req.method + ' ' + req.url === 'GET /') return reviewPage(res);
    const share = this.authorize(req);
    if (req.method === 'POST') await feedback(req, share);
    else if (req.method !== 'GET') throw Error();
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ versions: share.versions, remaining: share.expires - Date.now() }));
  }
  close() {
    this.links.clear();
    this.server?.close();
    this.ready = null;
  }
}
