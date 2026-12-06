import { digest, requireThat } from './common.mjs';

function selectIssues(byId, ids) {
  requireThat(Array.isArray(ids) && ids.length && ids.every((id) => byId.has(id)), 'Choose current issues to move.');
  return new Set(ids);
}

function crossingLinks(links, selected) {
  return links.filter(({ parent, child }) => selected.has(parent) !== selected.has(child));
}

function relatedIds(links, selected) {
  const expanded = new Set(selected);
  for (let crossing = crossingLinks(links, expanded); crossing.length; crossing = crossingLinks(links, expanded)) {
    for (const { parent, child } of crossing) {
      expanded.add(parent);
      expanded.add(child);
    }
  }
  return [...expanded].filter((id) => !selected.has(id));
}

export function githubMovePlan({ records, links, input, destination, source }) {
  const byId = new Map(records.map((record) => [record.id, record]));
  const selected = selectIssues(byId, source ? input.numbers : input.issueIds);
  const affected = crossingLinks(links, selected);
  const related = relatedIds(links, selected).filter((id) => byId.has(id));
  if (input.includeRelated === true) related.forEach((id) => selected.add(id));
  const moving = records.filter(({ id }) => selected.has(id));
  const joining = links.filter(({ parent, child }) => selected.has(parent) && selected.has(child));
  const breaking = crossingLinks(links, selected);
  const preview = movePreview({ source, destination, moving, joining, breaking }, affected, byId, selected, related);
  return { moving, joining, breaking, preview };
}

function linkLabels(links, records, github) {
  function label(id) {
    const { title } = records.get(id) ?? { title: String(id) };
    return github ? `#${id} ${title}` : title;
  }
  return links.map(({ parent, child }) => ({ parent: label(parent), child: label(child) }));
}

function movePreview(plan, affected, records, selected, related) {
  const { source, moving } = plan;
  const deletions = source
    ? moving.map(({ id, title }) => ({ number: id, title, repository: source.githubRepository }))
    : [];
  const basis = digest(JSON.stringify({ plan, deletions, affected }));
  return {
    basis,
    deletions,
    links: linkLabels(affected, records, Boolean(source)),
    ...(source
      ? { numbers: [...selected], relatedNumbers: related }
      : { issueIds: [...selected], relatedIssueIds: related }),
  };
}

export function githubIssueLinks(issues) {
  return issues.flatMap(({ number, children }) => children.map((child) => ({ parent: number, child })));
}
