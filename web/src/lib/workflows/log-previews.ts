import 'server-only';
import { storage } from '@/lib/storage';
import type { StepLogEntry } from '@/lib/workflows/node-output';

/** The log with each draw's still signed into a URL the page can show. */
export async function withPreviewUrls(entries: StepLogEntry[]): Promise<StepLogEntry[]> {
  return Promise.all(entries.map(async ({ previewKey, ...entry }) => {
    if (!previewKey) return entry;
    const previewUrl = await storage().signedUrl(previewKey, 15 * 60).catch(() => undefined);
    return previewUrl ? { ...entry, previewUrl } : entry;
  }));
}
