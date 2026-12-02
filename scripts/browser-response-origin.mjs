export function firstUnexpectedResponse(responses, consoleErrors) {
  const response = responses.find(
    ({ status, url }) =>
      status >= 400 &&
      consoleErrors.some(
        ({ location, text }) =>
          location?.url === url && text.startsWith('Failed to load resource') && text.includes('status of ' + status)
      )
  );
  if (response) {
    const { scenario, path, status } = response;
    return { scenario, path, status };
  }
}
