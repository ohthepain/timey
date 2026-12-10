import { parse } from 'yaml';

export function groupReportMetadata(report = '') {
  const [, header = '{}'] = report.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/) ?? [];
  return parse(header);
}

export function groupChildScopes({ issue_group: { childScopes, children = [] } = {} }) {
  return childScopes ?? children;
}
