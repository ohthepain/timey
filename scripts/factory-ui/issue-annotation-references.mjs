import { parse } from 'yaml';

export const annotationPrefix = (issueId) => 'issue-annotations/' + issueId + '/';
export const incomingPrefix = (issueId) => 'issue-incoming/' + issueId + '/';

export const retainingTypes = ['reference', 'dependency', 'review-hold'];
export const membershipType = 'contains-sub-issue';

export function incomingKey({ issueId, type, targetIssueId }) {
  return retainingTypes.includes(type) ? incomingPrefix(targetIssueId) + issueId + '/' + type : null;
}

export async function incomingReferences(reader, issueId) {
  const [references, catalog] = await Promise.all([
    reader.list(incomingPrefix(issueId), ({ value }) => value),
    reader.get('catalog/' + issueId),
  ]);
  return withCatalogMembership(references, catalog);
}

export function withCatalogMembership(references, catalog) {
  const membership = catalog?.value.membership;
  return membership ? [...references, membership] : references;
}

function reportTitle(report) {
  const [, header = ''] = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(report) ?? [];
  return parse(header)?.title;
}

export async function namedReference(readIssue, reference) {
  try {
    const { report, number } = await readIssue(reference.issueId);
    return { ...reference, title: reportTitle(report), issueNumber: number };
  } catch {
    return reference;
  }
}
