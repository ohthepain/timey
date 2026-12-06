const ignored = 'script, style, template, iframe, object, embed';
const structure =
  'address, article, aside, blockquote, caption, code, dd, div, dl, dt, em, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, i, li, main, nav, ol, p, pre, s, section, small, strong, sub, sup, table, tbody, td, th, thead, tfoot, tr, u, ul';
const printTag = new Map([
  ['a', printableLink],
  ['br', () => '<br>'],
  ['hr', () => '<hr>'],
  ['img', printableImage],
]);

export async function downloadInvestigationReport(title, source) {
  const [markup] = await Promise.all([childrenMarkup(source), loadPdfScripts()]);
  const heading = '<h1>' + window.timeyEscapeHTML(title) + '</h1>';
  const document = { info: { title }, content: window.htmlToPdfmake(heading + markup) };
  const filename = title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'Investigation report';
  await window.pdfMake.createPdf(document).download(filename + '.pdf');
}

async function loadPdfScripts() {
  await Promise.all([import('pdfmake/build/pdfmake.min.js'), import('html-to-pdfmake/browser.js')]);
  await import('pdfmake/build/vfs_fonts.js');
}

async function childrenMarkup(node) {
  return (await Promise.all([...node.childNodes].map(printMarkup))).join('');
}

function printMarkup(node) {
  if (node.nodeType === Node.TEXT_NODE) return window.timeyEscapeHTML(node.data);
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  return (printTag.get(node.localName) ?? printElement)(node);
}

async function printElement(node) {
  if (node.matches(ignored)) return '';
  const content = await childrenMarkup(node);
  if (!node.matches(structure)) return content;
  const tag = node.localName;
  return '<' + tag + cellSpans(node) + '>' + content + '</' + tag + '>';
}

function cellSpans(node) {
  if (!node.matches('td, th')) return '';
  return ['colspan', 'rowspan']
    .map((name) => {
      const span = Number(node.getAttribute(name));
      return Number.isInteger(span) && span > 1 && span <= 30 ? ' ' + name + '="' + span + '"' : '';
    })
    .join('');
}

async function printableLink(node) {
  const content = await childrenMarkup(node);
  const url = node.href;
  if (!/^(?:https?:|mailto:)/i.test(url)) return content;
  return '<a href="' + window.timeyEscapeHTML(url) + '">' + content + '</a>';
}

function retainedImage(image) {
  const url = URL.parse(image.src);
  return url?.origin === location.origin && url.pathname === '/api/report-evidence';
}

async function printableImage(image) {
  const alt = window.timeyEscapeHTML(image.alt);
  if (!retainedImage(image)) return alt;
  try {
    await image.decode();
    const scale = Math.min(1, 960 / image.naturalWidth, 1200 / image.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    return '<img src="' + canvas.toDataURL() + '" width="' + Math.max(1, Math.floor(canvas.width / 2)) + '">';
  } catch {
    return alt;
  }
}
