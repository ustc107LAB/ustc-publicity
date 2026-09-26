import { exportRange } from './reports.mjs';

export function createStatisticsRoutes({ all, requireMinister }) {
  return async function statistics({ path, method, user, requestUrl }) {
    if (path === '/api/stats' && method === 'GET') {
      requireMinister(user);
      const range =
        requestUrl?.searchParams.has('from') || requestUrl?.searchParams.has('to')
          ? exportRange(requestUrl.searchParams)
          : null;
      const rows = all(
        `SELECT u.id,u.name,u.nickname,u.student_id AS studentId,u.position,u.status,u.role,u.access_role AS accessRole,
        COUNT(CASE WHEN c.status NOT IN ('approved','withdrawn') THEN 1 END) AS active,
        COUNT(CASE WHEN c.status='submitted' THEN 1 END) AS pending,
        COALESCE(SUM(CASE WHEN c.status NOT IN ('approved','withdrawn') THEN s.hours ELSE 0 END),0) AS plannedHours,
        COUNT(CASE WHEN c.status='approved' AND (? IS NULL OR (x.created_at>=? AND x.created_at<?)) THEN 1 END) AS completed,
        COALESCE(SUM(CASE WHEN c.status='approved' AND (? IS NULL OR (x.created_at>=? AND x.created_at<?)) THEN x.hours ELSE 0 END),0) AS actualHours
        FROM users u LEFT JOIN claims c ON c.user_id=u.id AND c.status!='withdrawn'
        LEFT JOIN slots s ON s.id=c.slot_id
        LEFT JOIN submissions x ON x.claim_id=c.id AND x.version=(SELECT MAX(version) FROM submissions WHERE claim_id=c.id)
        GROUP BY u.id ORDER BY u.created_at`,
        range?.start || null,
        range?.start || null,
        range?.end || null,
        range?.start || null,
        range?.start || null,
        range?.end || null,
      );
      return rows.map((row) => ({
        ...row,
        period: range ? { from: range.from, to: range.to } : null,
      }));
    }
  };
}
