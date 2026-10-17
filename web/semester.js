// A semester is a half-open interval in Beijing time, shared by browser and server.
export function semesterRange(value) {
  const match = /^(20\d{2})-(spring|autumn)$/.exec(String(value || ''));
  if (!match) throw new RangeError('学期格式无效');
  const year = Number(match[1]),
    spring = match[2] === 'spring';
  const from = `${year}-${spring ? '02' : '08'}-01`;
  const to = spring ? `${year}-08-01` : `${year + 1}-02-01`;
  return {
    semester: value,
    label: `${year}年${spring ? '春季' : '秋季'}学期`,
    from,
    to,
    start: new Date(`${from}T00:00:00+08:00`).toISOString(),
    end: new Date(`${to}T00:00:00+08:00`).toISOString(),
  };
}
export function currentSemester(date = new Date()) {
  const beijing = new Date(new Date(date).getTime() + 8 * 3600000);
  const month = beijing.getUTCMonth() + 1,
    year = beijing.getUTCFullYear();
  return semesterRange(
    `${month === 1 ? year - 1 : year}-${month >= 2 && month <= 7 ? 'spring' : 'autumn'}`,
  );
}
