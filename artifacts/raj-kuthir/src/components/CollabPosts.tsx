import { useState } from 'react';
import { Sheet } from '@/components/GuestShell';
import { shortDay } from '@/lib/stay-view';

export type Collab = { posts: string[]; due: string };

/** Collab-code stays only: the posts agreed for the stay, one tap away so the page stays a single screen. */
export function CollabPosts({ collab }: { collab?: Collab | null }) {
  const [open, setOpen] = useState(false);
  if (!collab) return null;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" className="gp-or mt-2" data-testid="button-collab-posts">
        Your collab posts, due {shortDay(collab.due)}
      </button>
      {open && (
        <Sheet title="Your collab posts" onClose={() => setOpen(false)}>
          <p className="gp-strong mt-2">Due by {shortDay(collab.due)}</p>
          <ol data-testid="list-collab-posts">
            {collab.posts.map((post) => <li key={post}>{post}</li>)}
          </ol>
        </Sheet>
      )}
    </>
  );
}
