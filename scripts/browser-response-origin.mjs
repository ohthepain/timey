export function firstUnexpectedResponse(responses, errors) {
  const unexpected = new Set(errors.map((entry) => entry.response ?? entry));
  const response = responses.find((entry) => unexpected.has(entry));
  if (response) {
    const { scenario, path, status } = response;
    return { scenario, path, status };
  }
}
