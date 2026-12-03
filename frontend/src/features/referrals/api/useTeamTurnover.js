/**
 * @file Shared data hook for team turnover (react-query).
 * Mirrors useDownlineTree so the turnover view has the same caching/retry
 * behaviour instead of a hand-rolled fetch.
 */
import { useQuery } from '@tanstack/react-query';
import api from '../../../lib/api';

export const teamTurnoverKey = ['referrals', 'team-turnover'];

async function fetchTeamTurnover() {
  const res = await api.get('/referrals/team-turnover');
  return res.data.data;
}

export function useTeamTurnover() {
  const query = useQuery({
    queryKey: teamTurnoverKey,
    queryFn: fetchTeamTurnover,
    staleTime: 15_000,
  });

  return {
    data: query.data,
    isLoading: query.isLoading,
    isError: query.isError,
    refetch: query.refetch,
  };
}

export default useTeamTurnover;
