/**
 * @file Shared data hook for GET /activation/status.
 *
 * Non-fatal by design: a hiccup on this endpoint leaves `status` null and the
 * host page renders exactly as it did before the feature existed — the server
 * enforces the gate independently, so the UI failing open costs nothing.
 *
 * One react-query key, so the dashboard card, the activation page and the
 * wallet block panel all read the same cached state and an upload invalidating
 * it corrects every one of them at once.
 */
import { useQuery } from '@tanstack/react-query';
import { fetchActivationStatus } from './api';

/** Shared query key — same array => same cache entry across views. */
export const activationStatusKey = ['activation', 'status'];

export default function useActivationStatus() {
  const query = useQuery({
    queryKey: activationStatusKey,
    queryFn: fetchActivationStatus,
    staleTime: 15_000,
  });

  return {
    // `?? null` keeps the old contract: an errored or still-loading fetch is
    // indistinguishable from "no gate", and every consumer renders nothing.
    status: query.data ?? null,
    loading: query.isLoading,
    // Failing open is right for a card ALONGSIDE other content, but the
    // dedicated /activation route has nothing else to show — it needs to tell
    // the member the fetch failed and offer a retry rather than render blank.
    isError: query.isError,
    refetch: query.refetch,
  };
}
