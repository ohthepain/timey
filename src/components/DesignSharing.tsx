import { useState } from 'react';
import type { ChatView, useProjectChatBridge } from './useProjectChatBridge';

type Feedback = {
  id: string;
  at: number;
  element: string;
  box?: { x: number; y: number; width: number; height: number };
  comment: string;
  preferred: boolean;
};
type Share = {
  id: string;
  actor?: string;
  ids: string[];
  url: string | null;
  expires: number;
  revoked?: boolean;
  revokedBy?: string;
  feedback: Feedback[];
};
function FeedbackItem({ item }: { item: Feedback }) {
  const { box } = item;
  return (
    <li>
      Version {item.id.slice(0, 8)} · {item.preferred && 'Preferred · '}
      {item.element}
      {box &&
        'Area (% from left, top, width, height) ' + [box.x, box.y, box.width, box.height].map(Math.round).join(', ')}
      <p>{item.comment}</p>
    </li>
  );
}
function ReviewLink({ share, revoke }: { share: Share; revoke: () => void }) {
  return (
    <article>
      <p>
        Shared {share.ids.map((id) => id.slice(0, 8)).join(', ')} {share.actor && 'by ' + share.actor}
      </p>
      {share.url ? (
        <>
          <a href={share.url} target="_blank" rel="noreferrer">
            Open restricted review
          </a>
          <input aria-label="Review link" readOnly value={share.url} onFocus={(event) => event.target.select()} />
          <p>Expires {new Date(share.expires).toLocaleString()}</p>
          <button onClick={revoke}>Revoke link</button>
        </>
      ) : (
        <p>
          {share.revoked ? 'Revoked' : 'Expired'} {share.revokedBy}
        </p>
      )}
      <ol>
        {share.feedback.map((item, index) => (
          <FeedbackItem key={index} item={item} />
        ))}
      </ol>
    </article>
  );
}
export function DesignSharing({
  view,
  ids,
  request,
  setView,
  onError,
}: {
  view: ChatView;
  ids: string[];
  request: ReturnType<typeof useProjectChatBridge>['request'];
  setView: (view: ChatView) => void;
  onError: (message: string) => void;
}) {
  const [minutes, setMinutes] = useState(60);
  const [pending, setPending] = useState(false);
  const design = view.design as (ChatView['design'] & { shares?: Share[] }) | undefined;
  if (!design?.versions.length) return null;
  async function act(shareId?: string) {
    setPending(true);
    try {
      setView(await request('design', { command: shareId ? 'revoke' : 'share', shareId, ids, minutes }));
    } catch (error) {
      onError(String(error));
    } finally {
      setPending(false);
    }
  }
  return (
    <details>
      <summary>Share for review</summary>
      <p>
        Anyone with the link can try a sample version with substitute text and data. Links and comments last until
        Factory restarts. Local links work on this machine only.
      </p>
      <label>
        Expires in minutes{' '}
        <input
          type="number"
          value={minutes}
          min={1}
          max={10080}
          onChange={(event) => setMinutes(Number(event.target.value))}
        />
      </label>
      <button disabled={pending || !ids.length} onClick={() => void act()}>
        Share selected versions ({ids.length})
      </button>
      {design.shares?.map((share) => (
        <ReviewLink key={share.id} share={share} revoke={() => void act(share.id)} />
      ))}
    </details>
  );
}
