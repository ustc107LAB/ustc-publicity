import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import { unzipSync } from 'fflate';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { parseOffice } from 'officeparser';
import { exportWorkDocument } from '../server/assistant-document-export.mjs';

test('Word 保留段内换行，并拒绝在图片解码前超过像素上限的配图', async () => {
  const document = {
    kind: 'news',
    title: '格式与边界',
    subtitle: '',
    byline: '',
    lead: '导语。',
    sections: [{ heading: '', paragraphs: ['第一行\r\n第二行\u0000和符号<&>。'] }],
  };
  const files = await exportWorkDocument(document);
  const body = Buffer.from(
    unzipSync(Buffer.from(files[0].data, 'base64'))['word/document.xml'],
  ).toString('utf8');
  assert.match(
    body,
    /第一行<\/w:t><\/w:r><w:r><w:br\/><\/w:r><w:r><w:t xml:space="preserve">第二行/,
  );
  assert.match(body, /&lt;&amp;&gt;/);
  assert.ok(!body.includes('\u0000'));
  const image = createCanvas(10, 10).toBuffer('image/png');
  const huge = Buffer.from(image);
  huge.writeUInt32BE(100000, 16);
  huge.writeUInt32BE(100000, 20);
  await assert.rejects(
    exportWorkDocument(document, [{ name: '超大.png', bytes: huge, caption: '' }]),
    (error) => error.status === 413 && /尺寸过大/.test(error.message),
  );
  await assert.rejects(
    exportWorkDocument(document, [{ name: '损坏.png', bytes: Buffer.from('broken'), caption: '' }]),
    /无法解码/,
  );
});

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

test('PNG、JPEG、WebP 和 GIF 配图都能导出，短文稿文件不超过附件上限', async () => {
  const canvas = createCanvas(48, 32);
  const images = ['image/png', 'image/jpeg', 'image/webp'].map((mime) => canvas.toBuffer(mime));
  images.push(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
  for (const bytes of images) {
    const files = await exportWorkDocument(
      {
        kind: 'news',
        title: '通用配图',
        lead: '图片格式检查。',
        sections: [{ heading: '', paragraphs: ['正文。'] }],
      },
      [{ name: '配图', bytes, caption: '图片说明。' }],
    );
    const parts = unzipSync(Buffer.from(files[0].data, 'base64'));
    assert.ok(parts['word/media/image1.jpeg']);
    for (const file of files)
      assert.ok(Buffer.from(file.data, 'base64').length <= 10 * 1024 * 1024);
  }
});
