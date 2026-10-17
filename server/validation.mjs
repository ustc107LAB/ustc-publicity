export const fail = (status, message, code, details) => {
  throw Object.assign(new Error(message), { status, code, details });
};
export function str(value, label, max = 2000, optional = false) {
  if (optional && (value === undefined || value === '')) return '';
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
    fail(400, `${label}不能为空且不能超过 ${max} 字`);
  return value.trim();
}
export function number(value, label, min, max, integer = false) {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < min ||
    value > max ||
    (integer && !Number.isInteger(value))
  )
    fail(400, `${label}须在 ${min}–${max} 之间`);
  return value;
}
export function link(value) {
  const text = str(value, '作品或参考链接', 2000, true);
  if (!text) return '';
  try {
    const u = new URL(text);
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) throw 0;
  } catch {
    fail(400, '请填写完整的 https:// 或 http:// 链接');
  }
  return text;
}
