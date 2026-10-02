import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentLayout } from '../server/assistant-document-layout.mjs';
import { prepareWritingMetadata, workModelOptions } from '../server/assistant-writing.mjs';

test('文稿排版检查范围、字体名称与单位，导语继承正文并拒绝未支持设置', () => {
  const layout = documentLayout({
    page: { size: 'A4', orientation: 'landscape', leftMm: 30, rightMm: 30 },
    styles: {
      body: {
        font: '仿宋_GB2312',
        sizePt: 14,
        lineSpacing: { mode: 'exact', value: 28 },
        firstLineChars: 2,
      },
    },
  });
  assert.equal(layout.widthMm, 297);
  assert.deepEqual(layout.styles.lead, layout.styles.body);
  assert.equal(layout.styles.body.font, '仿宋_GB2312');
  for (const invalid of [
    { styles: { body: { sizePt: 0 } } },
    { styles: { body: { font: 'font"/><script>' } } },
    { styles: { body: { lineSpacing: { mode: 'exact', value: 10 } } } },
    { styles: { body: { lineSpacing: { mode: 'multiple', value: 28 } } } },
    { page: { topMm: 200 } },
    { page: { size: 'unknown' } },
    { columns: 2 },
    { imageWidthMm: 300 },
  ])
    assert.throws(() => documentLayout(invalid));
  assert.throws(
    () => prepareWritingMetadata({ formatSources: ['unread'], layout: {} }, []),
    /未读取/,
  );
  assert.throws(
    () => prepareWritingMetadata({ formatSources: ['rules'] }, [{ id: 'rules' }]),
    /排版设置/,
  );
  assert.throws(
    () => prepareWritingMetadata({ unsupportedRequirements: ['表格'] }, []),
    /尚未支持/,
  );
});

test('文稿按模型配置推理和长度，任务操作保持原有预算，不限长度不发送单次上限', () => {
  const balanced = workModelOptions('deepseek-flash', { answerStyle: 'balanced' }, true);
  assert.deepEqual(balanced.thinking, { type: 'enabled' });
  assert.equal(balanced.reasoning_effort, 'high');
  assert.equal(balanced.max_tokens, 16384);
  assert.ok(!Object.hasOwn(balanced, 'temperature'));
  assert.equal(
    workModelOptions('deepseek-flash', { answerStyle: 'detailed' }, true).reasoning_effort,
    'max',
  );
  const unlimited = workModelOptions('deepseek-flash', { answerStyle: 'unlimited' }, true);
  assert.ok(!Object.hasOwn(unlimited, 'max_tokens'));
  const generic = workModelOptions('campus-fixture', { answerStyle: 'balanced' }, true);
  assert.ok(!Object.hasOwn(generic, 'thinking'));
  assert.equal(generic.max_tokens, 8192);
  assert.equal(workModelOptions('deepseek-flash', {}, false).max_tokens, 3200);
});
