function commonPrefix(before, after) {
  const size = Math.min(before.length, after.length);
  let length = 0;
  while (length < size && before[length] === after[length]) length++;
  return length;
}

function commonSuffix(before, after, start) {
  const size = Math.min(before.length, after.length) - start;
  let length = 0;
  while (length < size && before.at(-1 - length) === after.at(-1 - length)) length++;
  return length;
}

function changeBetween(before, after) {
  const start = commonPrefix(before, after);
  const suffix = commonSuffix(before, after, start);
  return { start, end: before.length - suffix, text: after.slice(start, after.length - suffix) };
}

function endsBeforeEdit(local, start) {
  return local.end <= start && local.start < start;
}

function rebaseOffset(local, left, right) {
  if (endsBeforeEdit(local, left)) return local.text.length - (local.end - local.start);
  return local.start >= right && local.start !== left ? 0 : null;
}

function replaceRange(current, base, left, right, text) {
  const offset = current === base ? 0 : rebaseOffset(changeBetween(base, current), left, right);
  return offset === null ? null : current.slice(0, left + offset) + text + current.slice(right + offset);
}

export function applyMarkdownEdit(current, draft, replacement) {
  const { text: base, start, end } = draft;
  const [from, to] = start === end ? [0, base.length] : [start, end];
  const change = changeBetween(base.slice(from, to), replacement);
  if (change.start === change.end && !change.text) return current;
  return replaceRange(current, base, from + change.start, from + change.end, change.text);
}
