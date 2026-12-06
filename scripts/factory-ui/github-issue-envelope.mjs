import { digest, requireThat } from './common.mjs';

const recordMarker = /\n\n<!-- timey-factory-record:v1 ([\w-]+) ([a-f0-9]{64}) -->$/;
const commentMarker = /\n\n<!-- timey-factory-comment:v1 ([\da-f]{64}) -->$/;
const recordChunk = /^<!-- timey-factory-chunk:v1 ([a-f0-9]{64}) (\d+) ([\w-]+) -->$/;
const chunkLength = 48000;
const trustedAuthors = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

export function issueBody(body, existing) {
  return body + markerSuffix(recordMarker, existing);
}

function markerSuffix(pattern, existing) {
  return pattern.exec(existing)?.[0] ?? '';
}

export function visibleIssue(issue) {
  return { ...issue, body: (issue.body ?? '').replace(recordMarker, '') };
}

function commentKey(comment, index) {
  return digest(JSON.stringify([index, comment]));
}

export function visibleComments(comments, record) {
  const originals = new Map(record?.comments.map((comment, index) => [commentKey(comment, index), comment]));
  return comments
    .filter(({ body }) => !recordChunk.test(body))
    .map((comment) => {
      const marker = commentMarker.exec(comment.body);
      return {
        ...comment,
        body: comment.body.replace(commentMarker, ''),
        ...(originals.has(marker?.[1]) && { factoryComment: originals.get(marker[1]) }),
      };
    });
}

export function commentBody(body, existing) {
  return body + markerSuffix(commentMarker, existing);
}

export function preservedIssue(record) {
  const payload = JSON.stringify(record);
  const checksum = digest(payload);
  const text = Buffer.from(payload).toString('base64url');
  const chunks = [];
  for (let offset = 0; offset < text.length; offset += chunkLength)
    chunks.push(
      `<!-- timey-factory-chunk:v1 ${checksum} ${chunks.length} ${text.slice(offset, offset + chunkLength)} -->`
    );
  const comments = record.comments.map((comment, index) =>
    commentBody(comment.body, '\n\n<!-- timey-factory-comment:v1 ' + commentKey(comment, index) + ' -->')
  );
  return {
    body: record.body + `\n\n<!-- timey-factory-record:v1 ${record.id} ${checksum} -->`,
    proof: [...chunks, ...comments],
  };
}

export function preservedIssueId(issue) {
  return recordMarker.exec(issue.body ?? '')?.[1];
}

export function restorePreservedIssue(issue, comments) {
  const marker = recordMarker.exec(issue.body ?? '');
  if (!marker) return null;
  const [, id, checksum] = marker;
  const record = JSON.parse(readPayload(comments, checksum));
  requireThat(validRecord(record, id), 'The saved Factory record does not match the GitHub issue.');
  return record;
}

export function readGitHubFactoryRecord(issue, comments) {
  if (!preservedIssueId(issue)) return null;
  requireThat(
    trustedAuthors.has(issue.author_association) && issue.user?.id,
    'The Factory record must come from a GitHub repository owner, member, or collaborator.'
  );
  const chunks = comments.filter(({ body }) => recordChunk.test(body));
  requireThat(
    chunks.every(({ user }) => user?.id === issue.user.id),
    'The Factory record comments must come from the GitHub issue author.'
  );
  return restorePreservedIssue(issue, chunks);
}

function validRecord(record, id) {
  return record.id === id && typeof record.report === 'string' && Array.isArray(record.comments);
}

function recordChunks(comments, checksum) {
  const chunks = new Map();
  for (const comment of comments) {
    const chunk = recordChunk.exec(comment.body);
    if (!chunk || chunk[1] !== checksum) continue;
    const [, , index, text] = chunk;
    requireThat(!chunks.has(Number(index)), 'The GitHub issue has duplicate Factory record comments.');
    chunks.set(Number(index), text);
  }
  return chunks;
}

function readPayload(comments, checksum) {
  const chunks = recordChunks(comments, checksum);
  const payload = Buffer.from(
    Array.from({ length: chunks.size }, (_, index) => chunks.get(index) ?? '').join(''),
    'base64url'
  ).toString('utf8');
  requireThat(digest(payload) === checksum, 'The GitHub issue is missing part of the saved Factory record.');
  return payload;
}
