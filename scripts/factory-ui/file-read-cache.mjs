import { lstatSync, readFileSync } from 'node:fs';

export function fileGeneration(path) {
  const value = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!value?.isFile()) return null;
  return [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':');
}

export class FileReadCache {
  constructor(
    parse,
    maximumBytes = 32 * 1024 * 1024,
    { measure = (_value, content) => Buffer.byteLength(content), maximumEntries = 256, encoding = 'utf8' } = {}
  ) {
    this.parse = parse;
    this.maximumBytes = maximumBytes;
    this.measure = measure;
    this.maximumEntries = maximumEntries;
    this.encoding = encoding;
    this.entries = new Map();
    this.bytes = 0;
  }
  forget(path) {
    const previous = this.entries.get(path);
    if (previous) this.bytes -= previous.bytes;
    this.entries.delete(path);
  }
  retain(paths) {
    const selected = new Set(paths);
    for (const path of this.entries.keys()) if (!selected.has(path)) this.forget(path);
  }
  read(path) {
    return this.readValue(path, fileGeneration(path), () => readFileSync(path, this.encoding));
  }
  readWithContent(path) {
    const generation = fileGeneration(path);
    const content = readFileSync(path, this.encoding);
    const value =
      generation === fileGeneration(path) ? this.readValue(path, generation, () => content) : this.parse(content, path);
    return { content, value };
  }
  readValue(path, generation, load) {
    const previous = this.entries.get(path);
    if (generation && previous?.generation === generation) {
      this.entries.delete(path);
      this.entries.set(path, previous);
      return structuredClone(previous.value);
    }
    this.forget(path);
    const content = load();
    const value = this.parse(content, path);
    this.remember(path, { generation, value, bytes: this.measure(value, content) });
    return structuredClone(value);
  }
  remember(path, entry) {
    if (!entry.generation || fileGeneration(path) !== entry.generation || entry.bytes > this.maximumBytes) return;
    this.entries.set(path, entry);
    this.bytes += entry.bytes;
    this.evictOverflow();
  }
  evictOverflow() {
    while (this.bytes > this.maximumBytes || this.entries.size > this.maximumEntries)
      this.forget(this.entries.keys().next().value);
  }
}
