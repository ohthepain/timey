import { randomBytes } from 'node:crypto';

function reviewer() {
  const token = location.hash.slice(1);
  const get = (id) => document.getElementById(id);
  const demo = get('demo'),
    marker = get('marker'),
    selector = get('version'),
    mode = get('mode');
  let versions,
    expiry,
    poll,
    box,
    start,
    element = '';
  function end() {
    clearInterval(poll);
    clearTimeout(expiry);
    document.body.textContent = 'Review unavailable. This link may have expired or been revoked.';
  }
  async function access(body) {
    const response = await fetch('/review', {
      method: body ? 'POST' : 'GET',
      credentials: 'omit',
      headers: { Authorization: 'Bearer ' + token },
      body,
    });
    if (!response.ok) throw Error();
    return response.json();
  }
  function node(tag, text, parent) {
    const child = document.createElement(tag);
    child.textContent = text;
    parent.append(child);
    return child;
  }
  function reset() {
    element = '';
    box = start = null;
    marker.hidden = true;
    get('selection').textContent = '';
    demo.querySelector('[data-picked]')?.removeAttribute('data-picked');
  }
  function operate(kind) {
    const rows = get('rows');
    const changes = {
      write: () => node('li', 'New sample', rows),
      delete: () => rows.lastElementChild?.remove(),
      navigate: () => (demo.querySelector('h2').textContent = 'Next example'),
      payment: () => (get('activity').textContent = 'Payment simulated'),
      email: () => (get('activity').textContent = 'Email simulated'),
    };
    changes[kind]();
  }
  function sampleControls(version) {
    const main = node('main', '', demo);
    if (version.component === 'tempo') {
      const group = node('div', '', main);
      const down = node('button', '−', group);
      const bpm = node('input', '', group);
      bpm.type = 'number';
      bpm.value = '120';
      bpm.setAttribute('aria-label', 'Sample tempo');
      down.onclick = () => bpm.stepDown();
      node('button', '+', group).onclick = () => bpm.stepUp();
    }
    if (version.component === 'transport') {
      const controls = ['Play', 'Record'].map((name, index) => {
        const label = (version.icons ? ['▶ ', '● '][index] : '') + name;
        const button = node('button', label, main);
        button.onclick = () => {
          const stopped = button.textContent === 'Stop';
          for (const item of controls) item.button.textContent = item.label;
          if (!stopped) button.textContent = 'Stop';
        };
        return { label, button };
      });
    }
  }
  function render() {
    reset();
    get('comment').value = '';
    get('result').textContent = '';
    get('preferred').checked = false;
    const version = versions[selector.selectedIndex];
    demo.replaceChildren();
    demo.style.setProperty('--accent', version.accent);
    demo.dataset.layout = version.layout;
    demo.dataset.size = version.buttonSize;
    node('h2', 'Example workspace', demo);
    const sections = node('div', '', demo);
    sections.className = 'sections';
    for (let i = 1; i <= version.sectionCount; i++) {
      const article = node('article', '', sections);
      node('h2', 'Sample section ' + i, article);
      node('p', 'Example content', article);
    }
    sampleControls(version);
    const list = node('ul', '', demo);
    list.id = 'rows';
    node('li', 'Demo record', list);
    sampleActions(version);
    for (const [target, style] of Object.entries(version.styles)) {
      const match = demo.querySelector(target);
      if (match) Object.assign(match.style, style);
    }
  }
  function sampleActions(version) {
    const actions = node('section', '', demo);
    const labels = {
      write: 'Add sample',
      delete: 'Delete sample',
      navigate: 'Continue',
      payment: 'Pay',
      email: 'Send',
    };
    for (const kind of version.actions) {
      const button = node('button', (version.icons ? '● ' : '') + labels[kind], actions);
      button.onclick = () => operate(kind);
    }
    node('output', '', demo).id = 'activity';
  }
  demo.addEventListener(
    'click',
    (event) => {
      if (mode.value === 'Try') return;
      event.stopPropagation();
      event.preventDefault();
      if (mode.value !== 'Select element') return;
      reset();
      const target = event.target;
      target.dataset.picked = '';
      element =
        target.tagName + ' ' + target.textContent.slice(0, 60) + ' #' + [...demo.querySelectorAll('*')].indexOf(target);
      get('selection').textContent = element;
    },
    true
  );
  function position(event) {
    const rect = demo.getBoundingClientRect();
    const clamp = (n) => Math.max(0, Math.min(100, n));
    return {
      x: clamp(((event.clientX - rect.left) * 100) / rect.width),
      y: clamp(((event.clientY - rect.top) * 100) / rect.height),
    };
  }
  demo.onpointerdown = (event) => {
    if (mode.value !== 'Draw box') return;
    reset();
    start = position(event);
    demo.setPointerCapture(event.pointerId);
  };
  demo.onpointermove = (event) => {
    if (!start) return;
    const { x, y } = position(event);
    box = {
      x: Math.min(start.x, x),
      y: Math.min(start.y, y),
      width: Math.abs(x - start.x),
      height: Math.abs(y - start.y),
    };
    marker.hidden = false;
    Object.assign(marker.style, {
      left: box.x + '%',
      top: box.y + '%',
      width: box.width + '%',
      height: box.height + '%',
    });
  };
  demo.onpointerup = (event) => {
    if (!start) return;
    demo.onpointermove(event);
    start = null;
    get('selection').textContent = 'Area selected';
  };
  demo.onpointercancel = reset;
  mode.onchange = () => {
    reset();
    demo.style.touchAction = mode.value === 'Draw box' ? 'none' : 'auto';
  };
  selector.onchange = render;
  get('submit').onclick = async () => {
    const comment = get('comment').value.trim(),
      preferred = get('preferred').checked;
    if (!comment && !preferred) {
      get('result').textContent = 'Add a comment or preference.';
      return;
    }
    try {
      await access(JSON.stringify({ id: selector.value, element, box, comment, preferred }));
      get('result').textContent = 'Feedback sent';
      get('comment').value = '';
      get('preferred').checked = false;
      reset();
    } catch {
      end();
    }
  };
  access()
    .then((data) => {
      versions = data.versions;
      for (const [i, v] of versions.entries())
        node('option', 'Alternative ' + (i + 1) + ' · ' + v.id.slice(0, 8), selector).value = v.id;
      render();
      get('review').hidden = false;
      expiry = setTimeout(end, data.remaining);
      poll = setInterval(() => access().catch(end), 3000);
    })
    .catch(end);
}

export function reviewPage(res) {
  const nonce = randomBytes(18).toString('base64');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy':
      "default-src 'none'; script-src 'nonce-" +
      nonce +
      "'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
 <title>Design review</title><style>
 body{background:#f4f3ff;color:#201c38;font:16px system-ui;max-width:64rem;margin:auto;padding:1rem}
 select,button,textarea{font:inherit;padding:.7rem;border-radius:.5rem;border:1px solid #bdb9d7;margin:.3rem}
 button{color:white;background:var(--accent,#4935ca);border:none;cursor:pointer}
 textarea{display:block;width:95%}
 #screen{position:relative;background:white;border-radius:1rem;margin:1rem 0;overflow:hidden}
 #demo{padding:1rem;min-height:14rem;overflow:hidden}
 #marker,[data-picked]{outline:3px solid #de3646;outline-offset:-3px}
 #marker{position:absolute;pointer-events:none;background:#de364617}
 #demo input{width:4rem;padding:.4rem}
 article{border-left:3px solid var(--accent);padding:1rem}
 .sections{display:grid;gap:1rem}
 [data-layout=columns] .sections{grid-template-columns:repeat(auto-fit,minmax(12rem,1fr))}
 [data-layout=row] :is(.sections,section,main){display:flex}
 [data-size=compact] button{padding:.15rem .35rem}
 [data-size=large] button{padding:1rem 1.5rem}
 </style>
 <main hidden id="review"><h1>Design review</h1>
 <p>This interactive approximation uses sample content. Actions affect this page only.</p>
 <label>Version <select id="version"></select></label>
 <label>Tool <select id="mode"><option>Try</option><option>Select element</option><option>Draw box</option></select></label>
 <div id="screen"><div id="demo"></div><div id="marker" hidden></div></div>
 <output id="selection"></output>
 <label>Comment<textarea maxlength="1500" id="comment"></textarea></label>
 <label><input type="checkbox" id="preferred"> I prefer this alternative</label>
 <button id="submit">Send feedback</button><output id="result"></output></main>
 <script nonce="${nonce}">(${reviewer.toString()})();</script>`);
}
