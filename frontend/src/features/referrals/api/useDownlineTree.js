/**
 * @file Shared data hook for the downline referral tree.
 *
 * Both the compact tree (Referrals.jsx) and the canvas (InfiniteReferralTree)
 * consume this one hook under a single react-query key, so the data is fetched,
 * cached, deduped and retried in one place instead of three hand-rolled fetches.
 */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import api from '../../../lib/api';
import { buildDownlineTree } from '../model/buildDownlineTree';

/** Shared query key — same array => same cache entry across views. */
export const downlineTreeKey = ['referrals', 'tree'];

async function fetchDownlineTree() {
  const res = await api.get('/referrals/tree');
  return res.data;
}

/**
 * @returns {{
 *   data: object|undefined,
 *   roots: object[],
 *   nodeMap: Record<string, object>,
 *   counts: object|null,
 *   isLoading: boolean,
 *   isError: boolean,
 *   refetch: () => void,
 * }}
 */
export function useDownlineTree() {
  const query = useQuery({
    queryKey: downlineTreeKey,
    queryFn: fetchDownlineTree,
    staleTime: 15_000,
  });

  const { roots, nodeMap } = useMemo(
    () => (query.data ? buildDownlineTree(query.data) : { roots: [], nodeMap: {} }),
    [query.data],
  );

  return {
    data: query.data,
    roots,
    nodeMap,
    counts: query.data?.counts || null,
    isLoading: query.isLoading,
    isError: query.isError,
    refetch: query.refetch,
  };
}

export default useDownlineTree;
