import { exportRange } from './reports.mjs';

export function createStatisticsRoutes({ all, requireMinister }) {
  return async function statistics({ path, method, user, requestUrl }) {
    if (path === '/api/stats' && method === 'GET') {
      requireMinister(user);
      const range =
        requestUrl?.searchParams.has('from') || requestUrl?.searchParams.has('to')
          ? exportRange(requestUrl.searchParams)
          : null;
      return all(
        'SELECT id,name,nickname,student_id AS studentId,position,status,role,access_role AS accessRole FROM users ORDER BY created_at',
      ).map((u) => {
        const claims = all(
          `SELECT c.status,s.hours,(SELECT x.created_at FROM submissions x WHERE x.claim_id=c.id ORDER BY x.version DESC LIMIT 1) AS submittedAt,(SELECT x.hours FROM submissions x WHERE x.claim_id=c.id ORDER BY x.version DESC LIMIT 1) AS actual FROM claims c JOIN slots s ON s.id=c.slot_id WHERE c.user_id=? AND c.status!='withdrawn'`,
          u.id,
        );
        const active = claims.filter((c) => c.status !== 'approved'),
          completed = claims.filter(
            (c) =>
              c.status === 'approved' &&
              (!range || (c.submittedAt >= range.start && c.submittedAt < range.end)),
          );
        return {
          ...u,
          period: range ? { from: range.from, to: range.to } : null,
          active: active.length,
          pending: active.filter((c) => c.status === 'submitted').length,
          plannedHours: active.reduce((n, c) => n + c.hours, 0),
          completed: completed.length,
          actualHours: completed.reduce((n, c) => n + c.actual, 0),
        };
      });
    }
  };
}
