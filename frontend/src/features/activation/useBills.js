/**
 * @file Member-side bill data: the submission history and the upload mutation.
 *
 * The upload invalidates BOTH keys, because one bill changes two things the
 * member is looking at — the history list and the gate status (an upload turns
 * PENDING_SHOPPING_BILL into PENDING_BILL_REVIEW immediately, before any admin
 * has touched it).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchMemberBills, uploadBill } from './api';
import { activationStatusKey } from './useActivationStatus';

/** Shared query key — same array => same cache entry across views. */
export const memberBillsKey = ['activation', 'bills'];

export function useMemberBills({ enabled = true } = {}) {
  const query = useQuery({
    queryKey: memberBillsKey,
    queryFn: fetchMemberBills,
    enabled,
    staleTime: 15_000,
  });

  const bills = query.data?.bills || [];

  return {
    bills,
    requiredAmount: query.data?.required_amount || null,
    // The server publishes the cap so the UI can refuse an upload BEFORE the
    // member spends a compress-and-upload round trip on a 400. Null when the
    // response predates the field — pendingLimitCopy then blocks nothing.
    maxPendingBills: query.data?.max_pending_bills ?? null,
    pendingCount: bills.filter((b) => b.status === 'PENDING').length,
    isLoading: query.isLoading,
    isError: query.isError,
    refetch: query.refetch,
  };
}

export function useUploadBill() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: uploadBill,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: memberBillsKey });
      queryClient.invalidateQueries({ queryKey: activationStatusKey });
    },
  });
}
