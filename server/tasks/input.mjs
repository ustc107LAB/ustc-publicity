import { fail, link, number, str } from '../validation.mjs';

const resourceId = /^[a-f0-9-]{36}$/;

function list(value) {
  if (value === undefined || value === null || value === '') return [];
  return Array.isArray(value) ? value : [value];
}

function attachmentIds(value, field) {
  const values = list(value);
  if (values.some((item) => typeof item !== 'string' || !resourceId.test(item)))
    fail(400, `${field}格式不正确`);
  if (new Set(values).size !== values.length) fail(400, `${field}不能重复`);
  return values;
}

function slotsFrom(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    fail(400, '岗位格式不正确');
  }
}

function checklistFrom(value) {
  if (value === undefined) return undefined;
  let items = value;
  if (typeof items === 'string') {
    try {
      items = JSON.parse(items);
    } catch {
      fail(400, '交付清单格式不正确');
    }
  }
  if (!Array.isArray(items) || items.length > 10) fail(400, '交付清单最多 10 项');
  const cleaned = items.map((item) => str(item, '交付清单项目', 120));
  if (new Set(cleaned).size !== cleaned.length) fail(400, '交付清单项目不能重复');
  return cleaned;
}

function stageDeadline(value, taskDeadline) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') fail(400, '岗位阶段时间格式不正确');
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || timestamp > taskDeadline)
    fail(400, '岗位阶段时间不能晚于任务截止时间');
  return new Date(timestamp).toISOString();
}

export function taskInput(value) {
  const title = str(value.title, '任务标题', 80),
    description = str(value.description, '任务说明', 6000),
    reference = link(value.reference),
    deadline = Date.parse(value.deadline),
    slotsValue = slotsFrom(value.slots);
  if (
    !Number.isFinite(deadline) ||
    deadline <= Date.now() ||
    deadline > Date.now() + 366 * 86400000
  )
    fail(400, '截止时间须在未来一年内');
  if (!Array.isArray(slotsValue) || slotsValue.length < 1 || slotsValue.length > 10)
    fail(400, '请设置 1–10 个岗位');
  const slots = slotsValue.map((slot) => ({
    id: typeof slot?.id === 'string' ? slot.id : '',
    name: str(slot?.name, '岗位名称', 30),
    capacity: number(slot?.capacity, '人数', 1, 20, true),
    hours: number(slot?.hours, '预计每人工时', 0.5, 100),
    stageDeadline: stageDeadline(slot?.stageDeadline, deadline),
  }));
  if (new Set(slots.map((slot) => slot.name)).size !== slots.length) fail(400, '岗位名称不能重复');
  const sourceTaskId = typeof value.sourceTaskId === 'string' ? value.sourceTaskId.trim() : '';
  if (sourceTaskId && !resourceId.test(sourceTaskId)) fail(400, '来源任务格式不正确');
  return {
    title,
    description,
    reference,
    deadline: new Date(deadline).toISOString(),
    slots,
    checklist: checklistFrom(value.checklist),
    revision: value.revision === undefined || value.revision === '' ? null : Number(value.revision),
    attachments: list(value.attachments),
    removeAttachments: attachmentIds(value.removeAttachments, '待移除附件'),
    reuseAttachments: attachmentIds(value.reuseAttachments, '待复制附件'),
    sourceTaskId,
    materialIds:
      value.materialIds === undefined ? undefined : attachmentIds(value.materialIds, '关联资料'),
  };
}
