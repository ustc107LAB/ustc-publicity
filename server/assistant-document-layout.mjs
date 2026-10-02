import { fail } from './validation.mjs';

export const STYLE_NAMES = ['title', 'subtitle', 'byline', 'lead', 'heading', 'body', 'caption'];
const defaults = {
  font: 'SimSun',
  sizePt: 12,
  bold: false,
  align: 'left',
  color: '000000',
  lineSpacing: { mode: 'multiple', value: 1.5 },
  firstLineChars: 2,
  spaceBeforePt: 0,
  spaceAfterPt: 8,
};

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(502, `${label}应为对象`);
  return value;
}
function keys(value, allowed, label) {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) fail(502, `${label}包含不支持的设置：${key}`);
}
function numeric(value, min, max, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    fail(502, `${label}须在 ${min}–${max} 之间`);
  return value;
}
function style(input, fallback) {
  object(input, '段落样式');
  keys(input, Object.keys(defaults), '段落样式');
  const result = { ...defaults, ...fallback, ...input };
  if (typeof result.font !== 'string' || !/^[\p{L}\p{N} _-]{1,60}$/u.test(result.font))
    fail(502, '字体名称无效');
  numeric(result.sizePt, 8, 40, '字号');
  if (result.sizePt * 2 !== Math.round(result.sizePt * 2)) fail(502, '字号须为半磅的整数倍');
  if (typeof result.bold !== 'boolean') fail(502, '粗体设置无效');
  if (!['left', 'center', 'right', 'justify'].includes(result.align)) fail(502, '段落对齐设置无效');
  if (!/^[0-9a-f]{6}$/i.test(result.color)) fail(502, '文字颜色须为六位十六进制颜色');
  numeric(result.firstLineChars, 0, 4, '首行缩进字符数');
  numeric(result.spaceBeforePt, 0, 72, '段前间距');
  numeric(result.spaceAfterPt, 0, 72, '段后间距');
  object(result.lineSpacing, '行距');
  keys(result.lineSpacing, ['mode', 'value'], '行距');
  if (result.lineSpacing.mode === 'multiple') numeric(result.lineSpacing.value, 1, 3, '倍数行距');
  else if (result.lineSpacing.mode === 'exact')
    numeric(result.lineSpacing.value, result.sizePt * 1.2, 72, '固定行距');
  else fail(502, '行距仅支持 multiple（倍数）或 exact（固定磅值）');
  return result;
}

export function documentLayout(input = {}) {
  object(input, '文稿排版');
  keys(input, ['page', 'styles', 'imageWidthMm', 'pageNumbers'], '文稿排版');
  const page = {
    size: 'A4',
    orientation: 'portrait',
    topMm: 25,
    rightMm: 25,
    bottomMm: 25,
    leftMm: 25,
    ...object(input.page || {}, '页面'),
  };
  keys(page, ['size', 'orientation', 'topMm', 'rightMm', 'bottomMm', 'leftMm'], '页面');
  if (
    !['A4', 'A3', 'Letter'].includes(page.size) ||
    !['portrait', 'landscape'].includes(page.orientation)
  )
    fail(502, '纸张或方向不支持');
  for (const key of ['topMm', 'rightMm', 'bottomMm', 'leftMm'])
    numeric(page[key], 10, 50, '页边距毫米数');
  const dimensions = { A4: [210, 297], A3: [297, 420], Letter: [215.9, 279.4] }[page.size];
  const [widthMm, heightMm] =
    page.orientation === 'landscape' ? [...dimensions].reverse() : dimensions;
  const styles = object(input.styles || {}, '段落样式');
  keys(styles, STYLE_NAMES, '段落样式');
  const body = style(styles.body || {}, {});
  const fallback = {
    body,
    lead: body,
    title: {
      font: 'Microsoft YaHei',
      sizePt: 20,
      bold: true,
      align: 'center',
      firstLineChars: 0,
      spaceAfterPt: 12,
    },
    subtitle: {
      font: 'Microsoft YaHei',
      sizePt: 14,
      bold: true,
      align: 'center',
      firstLineChars: 0,
    },
    byline: { sizePt: 10, align: 'center', firstLineChars: 0 },
    heading: {
      font: 'Microsoft YaHei',
      sizePt: 15,
      bold: true,
      firstLineChars: 0,
      spaceBeforePt: 10,
    },
    caption: { sizePt: 10, align: 'center', firstLineChars: 0 },
  };
  const result = Object.fromEntries(
    STYLE_NAMES.map((name) => [name, style(styles[name] || {}, fallback[name])]),
  );
  const imageWidthMm = numeric(
    input.imageWidthMm ?? Math.min(150, widthMm - page.leftMm - page.rightMm),
    30,
    widthMm - page.leftMm - page.rightMm,
    '图片宽度毫米数',
  );
  if (input.pageNumbers !== undefined && typeof input.pageNumbers !== 'boolean')
    fail(502, '页码设置无效');
  return {
    page,
    widthMm,
    heightMm,
    styles: result,
    imageWidthMm,
    pageNumbers: input.pageNumbers ?? false,
  };
}

export const LAYOUT_INSTRUCTIONS = [
  '文稿必须附带 layout 和 formatSources。formatSources 是实际采用的工作资料 id 数组，没有相关格式资料时明确返回 []。工作要求优先于示例；同类要求互相冲突且无法判断优先级时先询问，不能编造规则。',
  'layout 只描述资料明确要求的设置，其余使用默认值。格式：{"page":{"size":"A4/A3/Letter","orientation":"portrait/landscape","topMm":25,"rightMm":25,"bottomMm":25,"leftMm":25},"styles":{"body":{"font":"宋体","sizePt":12,"bold":false,"align":"left/center/right/justify","color":"000000","firstLineChars":2,"lineSpacing":{"mode":"multiple/exact","value":1.5},"spaceBeforePt":0,"spaceAfterPt":8}},"imageWidthMm":150,"pageNumbers":false}。styles 可分别设置 title、subtitle、byline、lead、heading、body、caption；lead 未指定时继承 body。',
  '字号以磅 pt 表示：初号42、小初36、一号26、小一24、二号22、小二18、三号16、小三15、四号14、小四12、五号10.5、小五9。当前支持8–40pt，超出能力必须说明。固定行距 exact 的 value 是磅值，multiple 是倍数；禁止把毫米、磅、字号编号或倍数混用。font 应保留资料要求的字体。',
  '只支持上述页面和段落设置、保持比例的居中配图、页码；表格、多栏、页眉、脚注、图片文字环绕等不能默默忽略。用 unsupportedRequirements 数组列出必须满足但无法表达的要求，存在此类要求就返回 kind=ask 解释限制。不要从示例的活动内容中编造本次活动事实。',
].join('\n');
