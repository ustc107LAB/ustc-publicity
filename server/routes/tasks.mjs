import { createAttachmentService } from '../attachments.mjs';
import { createTaskDomain } from '../tasks/domain.mjs';
import { createTaskClaimRoutes } from './task-claims.mjs';
import { createTaskManagementRoutes } from './task-management.mjs';
import { createTaskQueryRoutes } from './task-queries.mjs';
import { createTaskCommentRoutes } from './task-comments.mjs';

export function createTaskRoutes(context) {
  const domain = createTaskDomain(context);
  const attachmentService = createAttachmentService({
    run: context.run,
    uploadDir: context.uploadDir,
  });
  const routes = [
    createTaskQueryRoutes({
      domain,
      all: context.all,
      deadlineReminders: context.deadlineReminders,
    }),
    createTaskCommentRoutes({ ...context, domain }),
    createTaskManagementRoutes({ ...context, domain, attachmentService }),
    createTaskClaimRoutes({
      db: context.db,
      get: context.get,
      run: context.run,
      domain,
      attachmentService,
      uploadDir: context.uploadDir,
    }),
  ];
  return async function tasks(request) {
    for (const route of routes) {
      const result = await route(request);
      if (result !== undefined) return result;
    }
  };
}
