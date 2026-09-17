import { fail } from './validation.mjs';

export const accessRoleLabels = Object.freeze({
  minister: '部长',
  vice_minister: '副部长',
  staff: '干事',
});

export const isMinister = (user) => user?.access_role === 'minister';
export const isTaskManager = (user) => ['minister', 'vice_minister'].includes(user?.access_role);

export function requireMinister(user) {
  if (!isMinister(user)) fail(403, '仅部长可操作');
}

export function requireTaskManager(user) {
  if (!isTaskManager(user)) fail(403, '仅部长或副部长可发布和管理任务');
}

export const canManageTask = (user, task) =>
  isMinister(user) || (isTaskManager(user) && task.created_by === user.id);

export function requireTaskOwnerOrMinister(task, user) {
  requireTaskManager(user);
  if (!canManageTask(user, task)) fail(403, '副部长只能管理自己发布的任务');
}

export function assignableAccessRole(value) {
  if (!['vice_minister', 'staff'].includes(value)) fail(400, '职务只能设置为副部长或干事');
  return value;
}
