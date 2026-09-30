import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import { unzipSync } from 'fflate';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { parseOffice } from 'officeparser';
import { exportWorkDocument } from '../server/assistant-document-export.mjs';

test('新闻稿草稿导出可读取的中文 DOCX/PDF，并嵌入配图', async () => {
  const image = createCanvas(40, 20);
  const context = image.getContext('2d');
  context.fillStyle = '#4f46e5';
  context.fillRect(0, 0, 40, 20);
  const files = await exportWorkDocument(
    {
      kind: 'news',
      title: '校园活动新闻稿',
      subtitle: '',
      byline: '学生会宣传部',
      lead: '9月30日，校园活动在报告厅举行。',
      sections: [
        { heading: '活动现场', paragraphs: ['同学们分享了学习成果。', '相关数据尚待核实。'] },
      ],
    },
    [{ name: '现场.png', caption: '活动现场图片', bytes: image.toBuffer('image/png') }],
  );
  assert.equal(files.length, 2);
  assert.match(files[0].name, /\.docx$/);
  const parts = unzipSync(Buffer.from(files[0].data, 'base64'));
  const body = Buffer.from(parts['word/document.xml']).toString('utf8');
  assert.match(body, /校园活动新闻稿/);
  assert.match(body, /同学们分享了学习成果/);
  assert.ok(parts['word/media/image1.jpeg']);
  const word = await parseOffice(Buffer.from(files[0].data, 'base64'), { fileType: 'docx' });
  assert.match((await word.to('text')).value, /校园活动新闻稿/);
  const pdfBytes = Buffer.from(files[1].data, 'base64');
  assert.equal(pdfBytes.subarray(0, 5).toString(), '%PDF-');
  const pdf = await getDocument({ data: new Uint8Array(pdfBytes), useSystemFonts: true }).promise;
  assert.ok(pdf.numPages >= 1);
  const page = await pdf.getPage(1);
  const content = await page.getTextContent();
  assert.match(content.items.map((item) => item.str).join(''), /校园活动新闻稿/);
});

test('较长文稿在 PDF 中分页后仍保留末尾文字', async () => {
  const files = await exportWorkDocument({
    kind: 'post',
    title: '校园活动回顾',
    subtitle: '',
    byline: '',
    lead: '活动内容摘要。',
    sections: [
      {
        heading: '活动过程',
        paragraphs: ['同学们分享了学习和实践收获。'.repeat(70), '结尾需要保留。'],
      },
    ],
  });
  const bytes = Buffer.from(files[1].data, 'base64');
  const document = await getDocument({ data: new Uint8Array(bytes), useSystemFonts: true }).promise;
  assert.ok(document.numPages >= 2);
  const lastPage = await document.getPage(document.numPages);
  const text = (await lastPage.getTextContent()).items.map((item) => item.str).join('');
  assert.match(text, /结尾需要保留/);
});

test('狭长配图在 Word 和 PDF 页内缩放', async () => {
  const image = createCanvas(30, 1300);
  const files = await exportWorkDocument(
    {
      kind: 'news',
      title: '配图尺寸检查',
      subtitle: '',
      byline: '',
      lead: '检查狭长配图。',
      sections: [{ heading: '', paragraphs: ['正文。'] }],
    },
    [{ name: '长图.png', caption: '', bytes: image.toBuffer('image/png') }],
  );
  const parts = unzipSync(Buffer.from(files[0].data, 'base64'));
  const body = Buffer.from(parts['word/document.xml']).toString('utf8');
  const extent = body.match(/<wp:extent cx="(\d+)" cy="(\d+)"/);
  assert.ok(extent);
  assert.ok(Number(extent[2]) <= 6_000_000);
  const pdf = await getDocument({
    data: new Uint8Array(Buffer.from(files[1].data, 'base64')),
    useSystemFonts: true,
  }).promise;
  assert.ok(pdf.numPages >= 1);
});
