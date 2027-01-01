export function chatMatch(text, lowercaseQuery) {
  const lower = text.toLowerCase();
  const index = lower.indexOf(lowercaseQuery);
  if (index < 0 || !lowercaseQuery) return;
  const limit = index + lowercaseQuery.length;
  if (lower.length === text.length) return { start: index, end: limit };

  return originalRange(text, index, limit);
}

function originalRange(text, index, limit) {
  let start = 0;
  let end = 0;
  let offset = 0;
  for (const character of text) {
    if (offset <= index) start = end;
    end += character.length;
    offset += character.toLowerCase().length;
    if (offset >= limit) return { start, end };
  }
}
