import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument } from 'pdf-lib';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import { nativeTestAssetBlobs, nativeTestRuntime } from '../scripts/native-test-workspace.mjs';
import { parseOffice } from 'officeparser';

test('native Chinese Word/PDF retain pagination, requested Word formatting and embedded images', async () => {
  const core = await nativeTestRuntime();
  await core.withNativeContext({ blobs: nativeTestAssetBlobs() }, async () => {
    const canvas = createCanvas(40, 20),
      paint = canvas.getContext('2d');
    paint.fillStyle = 'rgba(255,0,0,0.5)';
    paint.fillRect(0, 0, 40, 20);
    const files = await core.exportWorkDocument(
      {
        kind: 'news',
        title: '中文原生排版核验',
        lead: '校园活动导语。',
        sections: [
          {
            heading: '正文',
            paragraphs: Array.from({ length: 90 }, (_, i) =>
              `第${i + 1}段，同学们分享实践成果，活动内容经核对后发布。`.repeat(4),
            ).concat('末尾核验文字。'),
          },
        ],
        layout: {
          page: { topMm: 30, rightMm: 28, bottomMm: 30, leftMm: 28 },
          pageNumbers: true,
          styles: {
            body: {
              font: '指定测试字体',
              sizePt: 14,
              firstLineChars: 2,
              lineSpacing: { mode: 'exact', value: 28 },
            },
          },
        },
      },
      [{ name: '透明.png', caption: '半透明配图', bytes: canvas.toBuffer('image/png') }],
    );
    const word = unzipSync(Buffer.from(files[0].data, 'base64'));
    assert.match(Buffer.from(word['word/styles.xml']).toString(), /w:eastAsia="指定测试字体"/);
    assert.match(Buffer.from(word['word/document.xml']).toString(), /w:top="1701"/);
    assert.ok(Object.keys(word).some((name) => name.startsWith('word/media/')));
    assert.ok(word['word/footer1.xml']);
    assert.match(files.warnings.join('\n'), /指定测试字体/);
    const extracted = await core.pdfTextChunks(Buffer.from(files[1].data, 'base64'));
    const text = extracted.map((chunk) => chunk.content).join('');
    assert.ok(text.includes('中文原生排版核验'));
    assert.ok(text.includes('末尾核验文字'));
    assert.ok(
      extracted.some((chunk) => /[2-9]/.test(chunk.location)),
      'long PDF spans multiple pages',
    );
  });
});

test('native document reading handles Office text, worksheets and scanned PDF pages', async () => {
  const core = await nativeTestRuntime();
  await core.withNativeContext({ blobs: nativeTestAssetBlobs() }, async () => {
    const zip = (files) =>
      zipSync(
        Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])),
      );
    const docx = zip({
      'word/document.xml':
        '<w:document><w:body><w:p><w:r><w:t>宣传资料</w:t></w:r></w:p><w:p><w:r><w:t>正文要求</w:t></w:r></w:p></w:body></w:document>',
    });
    assert.match(
      (await core.parseDocumentText(docx, '.docx')).map((chunk) => chunk.content).join(''),
      /宣传资料.*正文要求/,
    );
    const pptx = zip({
      'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>幻灯片标题</a:t></a:r></a:p></p:sld>',
      'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>第二页要求</a:t></a:r></a:p></p:sld>',
    });
    const slides = await core.parseDocumentText(pptx, '.pptx');
    assert.equal(slides.length, 2);
    assert.match(slides[1].location, /2/);
    const xlsx = zip({
      'xl/workbook.xml': '<workbook><sheets><sheet name="统计" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels':
        '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/sharedStrings.xml': '<sst><si><t>活动名称</t></si></sst>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData><row><c t="s"><v>0</v></c><c><v>12</v></c></row></sheetData></worksheet>',
    });
    const cells = await core.parseDocumentText(xlsx, '.xlsx');
    assert.match(cells[0].content, /活动名称.*12/);
    assert.match(cells[0].location, /统计/);
    const canvas = createCanvas(240, 120),
      paint = canvas.getContext('2d');
    paint.fillStyle = '#fff';
    paint.fillRect(0, 0, 240, 120);
    paint.fillStyle = '#000';
    paint.font = '24px sans-serif';
    paint.fillText('扫描页面', 10, 60);
    const pdf = await PDFDocument.create(),
      bitmap = await pdf.embedPng(canvas.toBuffer('image/png'));
    pdf.addPage([240, 120]).drawImage(bitmap, { x: 0, y: 0, width: 240, height: 120 });
    const bytes = Buffer.from(await pdf.save());
    assert.equal((await core.pdfTextChunks(bytes)).length, 0);
    core.writeFileSync('/tmp/scanned.pdf', bytes);
    const scanned = await core.renderScannedPdfPages('/tmp/scanned.pdf');
    assert.equal(scanned.images.length, 1);
    assert.ok(scanned.images[0].bytes.length > 100);
    assert.match(scanned.images[0].mime, /^image\//);
  });
});

test('native Excel extraction preserves original numeric, date-formatted and boolean values', async () => {
  const core = await nativeTestRuntime();
  const files = {
    '[Content_Types].xml':
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
    '_rels/.rels':
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml':
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="true"/><sheets><sheet name="统计" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    'xl/styles.xml':
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="0 &quot;items&quot;"/><numFmt numFmtId="165" formatCode="0.00 &quot;USD&quot;"/></numFmts><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml':
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="1"><v>12</v></c><c r="B1" s="2"><v>45000</v></c><c r="C1" t="b"><v>1</v></c><c r="D1" t="b"><v>0</v></c><c r="E1" s="3"><v>99.5</v></c><c r="F1"><v>-5</v></c></row></sheetData></worksheet>',
  };
  const bytes = Buffer.from(
    zipSync(
      Object.fromEntries(Object.entries(files).map(([name, value]) => [name, strToU8(value)])),
    ),
  );
  const original = await parseOffice(bytes, {
    fileType: 'xlsx',
    ignoreComments: true,
    ignoreHeadersAndFooters: false,
    ignoreSlideMasters: true,
    extractAttachments: false,
  });
  const expected = await original.to('chunks', {
    chunksConfig: {
      strategy: 'document-structure',
      splitBy: 'sheet',
      maxChunkSize: 1200,
      tableSplitStrategy: 'row',
      includeMetadata: true,
    },
  });
  const native = await core.parseDocumentText(bytes, '.xlsx');
  const originalText = expected.value
    .map((chunk) => chunk.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  assert.equal(originalText, '12 45000 1 0 99.5 -5');
  assert.equal(native.map((chunk) => chunk.content).join(' '), originalText);
});
