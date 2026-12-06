import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mergeScriptCovs } from '@bcoe/v8-coverage';

function sourceMapFrom(source) {
  const encoded = source.match(/\/\/[#@] sourceMappingURL=data:application\/json[^,]*;base64,([^\s]+)/)?.[1];
  return encoded ? JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) : undefined;
}

function factorySourceFile(root, path) {
  if (/^\/[\w-]+\.m?js$/.test(path)) return join(root, 'scripts/factory-ui', path.slice(1));
}

function viteSourceFile(root, path) {
  const file = path.startsWith('/@fs/') ? resolve('/', path.slice('/@fs/'.length)) : resolve(root, '.' + path);
  const repoPath = relative(root, file);
  if (/^(src|domain)\/.+\.[cm]?[jt]sx?$/.test(repoPath) && !repoPath.split('/').includes('node_modules')) return file;
}

const sourceFiles = new Map([
  ['factory', factorySourceFile],
  ['vite', viteSourceFile],
]);

function sourceFile(root, origins, url) {
  const address = URL.parse(url);
  if (!address) return;
  const getFile = sourceFiles.get(origins.get(address.origin));
  return getFile?.(root, decodeURIComponent(address.pathname));
}

function scriptCoverage(file, { source, functions, scriptId }) {
  if (!existsSync(file)) return;
  const entry = { url: pathToFileURL(file).href, source, functions, scriptId };
  if (readFileSync(file, 'utf8') === source) return entry;
  const sourceMap = sourceMapFrom(source);
  if (sourceMap) return { ...entry, sourceMap };
}

function beforeMethod(target, method, before) {
  const invoke = target[method].bind(target);
  target[method] = async (...args) => {
    await before();
    return invoke(...args);
  };
}

export function browserCoverage(root, output) {
  if (!output) return;
  const origins = new Map();
  const pages = new Map();
  const scripts = new Map();

  function reportError(error) {
    console.warn('Browser coverage collection failed: ' + error.message);
  }

  function start(page) {
    if (!pages.has(page)) {
      pages.set(
        page,
        page.coverage
          .startJSCoverage({ resetOnNavigation: false })
          .then(() => true)
          .catch((error) => {
            reportError(error);
            return false;
          })
      );
    }
    return pages.get(page);
  }

  function merge(coverage) {
    const bySource = scripts.get(coverage.url) ?? new Map();
    scripts.set(coverage.url, bySource);
    const previous = bySource.get(coverage.source);
    if (previous) coverage.functions = mergeScriptCovs([previous, coverage]).functions;
    bySource.set(coverage.source, coverage);
  }

  function collect(script) {
    if (!script.source) return;
    const file = sourceFile(root, origins, script.url);
    if (!file) return;
    const coverage = scriptCoverage(file, script);
    if (coverage) merge(coverage);
  }

  async function stop(page) {
    const started = await pages.get(page);
    pages.delete(page);
    if (!started || page.isClosed()) return;
    try {
      const observed = await page.coverage.stopJSCoverage();
      observed.forEach(collect);
    } catch (error) {
      reportError(error);
    }
  }

  async function checkpoint(page) {
    if (page.url() !== 'about:blank') await stop(page);
    await start(page);
  }

  function watchContext(context) {
    context.on('page', (page) => {
      // Capture the departing document before Chromium can discard its counters.
      beforeMethod(page, 'goto', () => checkpoint(page));
      beforeMethod(page, 'reload', () => checkpoint(page));
      beforeMethod(page, 'close', () => stop(page));
      void start(page);
    });
    beforeMethod(context, 'close', () => Promise.all(context.pages().map(stop)));
  }

  return {
    addOrigin(origin, kind) {
      origins.set(origin, kind);
    },
    watch(browser) {
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (...args) => {
        const context = await newContext(...args);
        watchContext(context);
        return context;
      };
    },
    checkpoint,
    async save() {
      await Promise.all([...pages.keys()].map(stop));
      const result = [...scripts.values()].flatMap((bySource) => [...bySource.values()]);
      if (!result.length) return;
      try {
        mkdirSync(output, { recursive: true });
        writeFileSync(join(output, 'browser-' + randomUUID() + '.json'), JSON.stringify({ result }));
      } catch (error) {
        reportError(error);
      }
    },
  };
}
