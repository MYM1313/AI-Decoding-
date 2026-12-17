import { getSupabaseClient, ensureAuthenticatedSession } from './supabaseClient';
import { SupabaseSyncError, mapSyncedStudyItemRow } from './studySyncRepository';
import { compareStudyItemsChronologically } from '../companion/syncSequencer';
import type { SyncedStudyItemRecord } from '../../types/companion';

export type HistoryRetrievalLimit = 5 | 10 | 20 | 50 | 100 | 'all';

export interface FetchSupabaseHistoryResult {
  items: SyncedStudyItemRecord[];
  retrievedAt: string;
  totalCount?: number;
}

/**
 * Fetches synced study items (history) from Supabase table 'synced_study_items'
 * with explicit limits (5, 10, 20, 50, 100, or 'all') in deterministic reverse-chronological order.
 * Falls back to direct host ownership filter if study session RLS is paused or expired.
 */
export async function fetchSupabaseHistory(
  limitOption: HistoryRetrievalLimit
): Promise<FetchSupabaseHistoryResult> {
  const auth = await ensureAuthenticatedSession();
  if (!auth.userId) {
    throw new SupabaseSyncError(
      auth.error || 'Authentication required to retrieve history from Supabase.',
      { code: 'AUTH_REQUIRED', needsAuth: auth.needsManualSignIn }
    );
  }

  const supabase = getSupabaseClient();
  const retrievedAt = new Date().toISOString();

  // Try standard select first (respecting RLS session policies)
  const queryLimit = limitOption === 'all' ? 1000 : Number(limitOption);

  let { data, error } = await supabase
    .from('synced_study_items')
    .select('*')
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(queryLimit);

  // If RLS blocks session join or returns empty because session expired/paused,
  // query directly by host_user_id as fallback for the host user.
  if ((error || !data || data.length === 0) && auth.userId) {
    const fallbackRes = await supabase
      .from('synced_study_items')
      .select('*')
      .eq('host_user_id', auth.userId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(queryLimit);

    if (!fallbackRes.error && fallbackRes.data) {
      data = fallbackRes.data;
      error = null;
    }
  }

  if (error) {
    throw new SupabaseSyncError(error.message || 'Failed to retrieve history from Supabase.', {
      code: error.code || 'PGRST_ERROR',
    });
  }

  const dedupedById = new Map<string, SyncedStudyItemRecord>();
  for (const row of data || []) {
    const mapped = mapSyncedStudyItemRow(row as Parameters<typeof mapSyncedStudyItemRow>[0]);
    if (!dedupedById.has(mapped.id)) {
      dedupedById.set(mapped.id, mapped);
    }
  }

  const items = Array.from(dedupedById.values()).sort((a, b) =>
    compareStudyItemsChronologically(b, a)
  );

  return {
    items,
    retrievedAt,
    totalCount: items.length,
  };
}
