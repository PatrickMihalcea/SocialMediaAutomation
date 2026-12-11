'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { IconButton } from '@/bridge88/components';

/**
 * Steps to the run before or after this one without going back to the list.
 *
 * The arrow keys do the same, unless someone is typing in a field.
 */
export function WorkflowRunPager({
  olderHref,
  newerHref,
  position,
  total,
}: {
  olderHref: string | null;
  newerHref: string | null;
  /** 1 for the first run this workflow ever made. */
  position: number;
  total: number;
}) {
  const router = useRouter();

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return;
      const href = event.key === 'ArrowLeft' ? olderHref : event.key === 'ArrowRight' ? newerHref : null;
      if (!href) return;
      event.preventDefault();
      router.push(href);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [olderHref, newerHref, router]);

  return (
    <div className="flex items-center gap-2">
      <IconButton icon={ChevronLeft} label="Older run (←)" href={olderHref ?? undefined} disabled={!olderHref} />
      <span className="b88-caption whitespace-nowrap tabular-nums">
        {position} of {total}
      </span>
      <IconButton icon={ChevronRight} label="Newer run (→)" href={newerHref ?? undefined} disabled={!newerHref} />
    </div>
  );
}
