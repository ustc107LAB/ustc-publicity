import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import { unzipSync } from 'fflate';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { parseOffice } from 'officeparser';
import { exportWorkDocument } from '../server/assistant-document-export.mjs';

test('Word 和 PDF 应用资料确定的字号、行距、缩进、纸张边距和页码，缺失字体明确提示', async () => {
  const files = await exportWorkDocument(
    {
      kind: 'news',
      title: '格式验证',
      lead: '活动导语。',
      sections: [{ heading: '活动内容', paragraphs: ['同学们交流学习经验。'.repeat(8)] }],
      layout: {
        page: { topMm: 30, rightMm: 28, bottomMm: 30, leftMm: 28 },
        pageNumbers: true,
        styles: {
          title: { font: '黑体', sizePt: 18, bold: true, align: 'center' },
          body: {
            font: '不存在的测试字体',
            sizePt: 14,
            align: 'justify',
            lineSpacing: { mode: 'exact', value: 28 },
            firstLineChars: 2,
            spaceAfterPt: 0,
          },
        },
      },
    },
    [{ name: '配图.png', caption: '配图说明', bytes: createCanvas(40, 20).toBuffer('image/png') }],
  );
  const parts = unzipSync(Buffer.from(files[0].data, 'base64'));
  const styles = Buffer.from(parts['word/styles.xml']).toString('utf8');
  const normal = styles.match(
    /<w:style w:type="paragraph" w:styleId="Normal"[^>]*>(.*?)<\/w:style>/s,
  )[1];
  assert.match(normal, /w:eastAsia="不存在的测试字体"/);
  assert.match(normal, /w:sz w:val="28"/);
  assert.match(normal, /w:line="560" w:lineRule="exact"/);
  assert.match(normal, /w:firstLineChars="200"/);
  assert.match(normal, /w:jc w:val="both"/);
  const body = Buffer.from(parts['word/document.xml']).toString('utf8');
  assert.match(body, /w:top="1701"/);
  const imageParagraph = body.match(/<w:p>(?:(?!<\/w:p>).)*<w:drawing>.*?<\/w:p>/s)?.[0];
  assert.ok(imageParagraph);
  assert.match(
    imageParagraph,
    /xmlns:wp="http:\/\/schemas.openxmlformats.org\/drawingml\/2006\/wordprocessingDrawing"/,
  );
  assert.ok(!imageParagraph.includes('drawingml/2006/word"'));
  assert.match(imageParagraph, /w:line="240" w:lineRule="auto"/);
  assert.match(imageParagraph, /w:firstLineChars="0"/);
  assert.ok(parts['word/footer1.xml']);
  assert.match(files.warnings.join('\n'), /不存在的测试字体/);
  const pdf = await getDocument({
    data: new Uint8Array(Buffer.from(files[1].data, 'base64')),
    useSystemFonts: true,
  }).promise;
  const page = await pdf.getPage(1);
  const text = (await page.getTextContent()).items.filter((item) => item.str);
  assert.ok(text.some((item) => item.str.includes('格式验证') && Math.abs(item.height - 18) < 0.5));
  assert.ok(text.some((item) => item.str.includes('同学们') && Math.abs(item.height - 14) < 0.5));
  for (const item of text) {
    assert.ok(item.transform[4] >= (28 * 72) / 25.4 - 1);
    assert.ok(item.transform[4] + item.width <= page.view[2] - (28 * 72) / 25.4 + 1);
  }
});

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
        paragraphs: ['同学们分享了学习和实践收获。'.repeat(180), '结尾需要保留。'],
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
  assert.ok(Number(extent[2]) <= (297 - 25 - 25 - 50) * 36000);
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
