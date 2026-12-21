import { globSync, readFileSync, statSync, watch } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { join, resolve } from 'node:path';
import { systemFlowDirectory } from './ui-source.mjs';

const transient = /(?:^|\/)(?:node_modules|\.git)(?:\/|$)|\.(?:tmp|lock)$/;
const gitState = /^(?:HEAD|index|packed-refs|config|MERGE_HEAD)(?:\/|$)/;
const projectFlowMarkdown = /^flow\/.*\.md$/;
const changeEvents = {
  flow: ['flow'],
  inbox: ['flow', 'inbox'],
  sources: ['sources', 'flow'],
  actions: ['actions'],
};

function projectFlowSources(user) {
  const sources = new Map();
  try {
    for (const name of globSync('flow/**/*.md', { cwd: user })) {
      const info = statSync(join(user, name), { bigint: true, throwIfNoEntry: false });
      if (info?.isFile()) sources.set(name, info.ino + ':' + info.ctimeNs);
    }
  } catch {
    return null;
  }
  return sources;
}

function gitDirectory(checkout) {
  const marker = join(checkout, '.git');
  try {
    if (statSync(marker).isDirectory()) return marker;
    const match = /^gitdir: (.+)/.exec(readFileSync(marker, 'utf8').trim());
    if (match) return resolve(checkout, match[1]);
  } catch {
    // The checkout might not have been created yet.
  }
  return null;
}

function commonGitDirectory(git) {
  try {
    return resolve(git, readFileSync(join(git, 'commondir'), 'utf8').trim());
  } catch {
    return git;
  }
}

function sendChanges(response, events) {
  for (const event of events) {
    if (response.write(`event: ${event}\ndata: changed\n\n`)) continue;
    response.destroy();
    break;
  }
  events.clear();
}

function includesIssue({ issue: selected, relatedIssue }, issue) {
  return !issue || !selected || selected === issue || relatedIssue === issue;
}

function changedCheckout(selection, issue, path, relatedIssue) {
  return selection.issue === issue && (selection.checkout !== path || selection.relatedIssue !== relatedIssue);
}

function watchCheckout(path, changed, failed) {
  const worker = new Worker(new URL('./checkout-watcher.mjs', import.meta.url), { workerData: path, execArgv: [] });
  worker.on('message', changed);
  worker.once('error', failed);
  worker.once('exit', failed);
  worker.unref();
  return {
    close() {
      worker.off('message', changed);
      worker.off('exit', failed);
      void worker.terminate();
    },
  };
}

function watchDirectory(path, { recursive, background }, changed, failed) {
  if (background) return watchCheckout(path, changed, failed);
  const watcher = watch(path, { recursive, persistent: false }, (_event, file) => changed(file));
  watcher.on('error', failed);
  return watcher;
}

function startWatcher(watchers, path, target) {
  const identity = directoryIdentity(path);
  if (!identity) return;
  const entry = { identity, handlers: target.handlers };
  function changed(file) {
    if (/\.(?:tmp|lock)$/.test(file)) return;
    for (const handler of entry.handlers) handler(file);
  }
  function failed() {
    if (watchers.get(path) !== entry) return;
    watchers.delete(path);
    entry.watcher.close();
  }
  try {
    entry.watcher = watchDirectory(path, target, changed, failed);
    watchers.set(path, entry);
  } catch {
    // A directory can disappear between stat and watch. The next sync retries.
  }
}

function checkoutFile(name) {
  if (!name) return true;
  if (transient.test(name)) return false;
  return !name.startsWith('.issues/') || name.startsWith('.issues/conversations/');
}

export function createFlowChanges(root, onSourceFileChange, invalidate, options = {}) {
  const streams = new Map();
  const watchers = new Map();
  const pending = new Set();
  const user = join(root, 'user');
  let batch;
  let watcherRelease;
  let projectSources;

  function sourceChanged(name) {
    onSourceFileChange?.(name);
    notify('sources');
  }

  function checkProjectSources() {
    const current = projectFlowSources(user);
    if (!current) return;
    const previous = projectSources ?? current;
    projectSources = current;
    const names = new Set([...previous.keys(), ...current.keys()]);
    for (const name of [...names].filter((name) => previous.get(name) !== current.get(name))) sourceChanged(name);
  }

  function userSourceChanged(name) {
    if (projectFlowMarkdown.test(name)) checkProjectSources();
    else if (!transient.test(name)) sourceChanged(name);
  }

  function change(topic, id) {
    if (topic !== 'actions') invalidate?.(id);
  }
  function notify(topic = 'flow', issue, checkoutIssue) {
    change(topic, checkoutIssue);
    const events = changeEvents[topic];
    for (const [response, selection] of streams) {
      if (!includesIssue(selection, issue)) continue;
      pending.add(response);
      events.forEach((event) => selection.events.add(event));
    }
    if (!pending.size || batch) return;
    batch = setTimeout(flush, 150).unref();
  }

  function flush() {
    batch = null;
    refreshWatchers();
    for (const response of pending) {
      const selection = streams.get(response);
      if (selection) sendChanges(response, selection.events);
    }
    pending.clear();
  }

  function refreshWatchers() {
    if (!watcherRelease) sync();
  }

  function sync() {
    const wanted = new Map();
    function add(path, recursive, changed, background = false) {
      if (!wanted.has(path)) wanted.set(path, { recursive, background, handlers: [] });
      wanted.get(path).handlers.push(changed);
    }
    function git(checkout, issue) {
      const directory = gitDirectory(checkout);
      if (!directory) return;
      const changed = (name) => {
        if (!name || gitState.test(name)) notify('flow', issue);
      };
      for (const path of new Set([directory, commonGitDirectory(directory)])) {
        add(path, false, changed);
        add(join(path, 'refs'), true, (name) => {
          // Reading a Git store pins a temporary ref. Refreshing for it would trigger another read.
          if (name === 'worktree' || /^worktree\/timey(?:\/|$)/.test(name)) return;
          notify('flow', issue);
        });
      }
    }
    if (streams.size) {
      const issues = join(root, '.issues');
      add(root, false, (name) => {
        if (!name || name === '.issues' || name === 'user') notify('sources');
      });
      add(issues, false, (name) => {
        if (!name || (!transient.test(name) && /^(?:[^/]+\.(?:md|json)|[^.]+)$/.test(name))) notify();
      });
      for (const name of ['closed', 'archive']) {
        add(join(issues, name), true, (file) => {
          if (!file || !transient.test(file)) notify();
        });
      }
      for (const directory of ['flows', 'conversations']) {
        add(join(issues, directory), true, (name) => {
          if (!name || !transient.test(name)) notify('flow', name?.split('/')[0]);
        });
      }
      add(join(issues, 'factory-progress'), false, (name) => {
        if (!name || name.endsWith('.json')) notify('flow', name?.slice(0, -5));
      });
      add(join(issues, 'factory-ui'), false, (name) => {
        if (!name || /^(lifecycle|runs)\.json$/.test(name)) notify();
      });
      add(join(issues, 'store-runtime'), false, (name) => {
        if (name === 'pending-flows') notify();
      });
      add(join(issues, 'store-runtime/pending-flows'), false, (name) => {
        if (!name || name.endsWith('.json')) notify('flow', name?.slice(0, -5));
      });
      add(user, true, userSourceChanged);
      add(systemFlowDirectory(), true, (name) => {
        if (!name || !transient.test(name)) notify('sources');
      });
      git(root);
      for (const { issue, checkout } of streams.values()) {
        if (!checkout || checkout === root) continue;
        add(
          checkout,
          true,
          (name) => {
            if (!checkoutFile(name)) return;
            options.invalidateCheckout?.(issue);
            notify('flow', issue, issue);
          },
          options.backgroundCheckout
        );
        git(checkout, issue);
      }
    }
    for (const [path, entry] of watchers) {
      if (wanted.has(path) && directoryIdentity(path) === entry.identity) continue;
      entry.watcher.close();
      watchers.delete(path);
    }
    for (const [path, target] of wanted) {
      const { handlers } = target;
      const existing = watchers.get(path);
      if (existing) {
        existing.handlers = handlers;
        continue;
      }
      startWatcher(watchers, path, target);
    }
  }

  function subscribe(response, issue) {
    clearTimeout(watcherRelease);
    watcherRelease = undefined;
    streams.set(response, { issue, events: new Set() });
    if (streams.size === 1) checkProjectSources();
    response.once('close', () => {
      streams.delete(response);
      pending.delete(response);
      if (streams.size) return sync();
      projectSources = undefined;
      // Issue navigation closes the old stream before opening its replacement.
      watcherRelease = setTimeout(() => {
        watcherRelease = undefined;
        sync();
      }, 1000).unref();
    });
    sync();
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'X-Accel-Buffering': 'no',
    });
    response.write('retry: 3000\n\n: connected\n\n');
  }

  function checkout(issue, path, relatedIssue) {
    let changed = false;
    for (const selection of streams.values()) {
      if (!changedCheckout(selection, issue, path, relatedIssue)) continue;
      selection.checkout = path;
      selection.relatedIssue = relatedIssue;
      changed = true;
    }
    if (changed) {
      sync();
      // The snapshot used to discover this checkout may predate the watcher.
      notify('flow', issue, issue);
    }
  }

  // Recursive filesystem notifications can lose atomic replacements.
  const sourceCheck = setInterval(() => {
    if (streams.size) checkProjectSources();
  }, 2000).unref();
  const heartbeat = setInterval(() => {
    refreshWatchers();
    for (const response of streams.keys()) {
      if (!response.write(': heartbeat\n\n')) response.destroy();
    }
  }, 20_000).unref();
  return {
    subscribe,
    notify,
    checkout,
    close: () => {
      clearInterval(sourceCheck);
      clearInterval(heartbeat);
      clearTimeout(batch);
      clearTimeout(watcherRelease);
      for (const { watcher } of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}

function directoryIdentity(path) {
  const info = statSync(path, { throwIfNoEntry: false });
  if (info?.isDirectory()) return info.dev + ':' + info.ino;
}
