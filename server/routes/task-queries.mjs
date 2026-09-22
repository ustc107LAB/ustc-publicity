export function createTaskQueryRoutes({ domain, deadlineReminders }) {
  return async function taskQueries({ path, method, user }) {
    if (path === '/api/reviews' && method === 'GET') return domain.reviewQueue(user);
    if (path === '/api/tasks' && method === 'GET') {
      deadlineReminders.enqueue(user.id);
      return domain.taskSummaries(user);
    }
    const taskMatch = path.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskMatch && method === 'GET') return domain.taskDetail(taskMatch[1], user);
  };
}
