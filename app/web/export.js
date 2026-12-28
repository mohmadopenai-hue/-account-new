'use strict';
// إخراج الشاشة (فاتورة، كشف، تقرير) صورةً أو PDF أو طباعة على A4 أو طابعة بلوتوث
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const toBase64 = bytes => { let t = ''; for (let i = 0; i < bytes.length; i += 32768) t += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(t); };
const fromBase64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const readBase64 = file => new Promise((done, fail) => {
  const r = new FileReader();
  r.onload = () => done(r.result.split(',')[1] || ''); r.onerror = () => fail(new Error('تعذر قراءة الملف'));
  r.readAsDataURL(file);
});
function download(data, name, mime) {
  const url = URL.createObjectURL(new Blob([fromBase64(data)], {type: mime}));
  Object.assign(document.createElement('a'), {href: url, download: name}).click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
// حفظ في مكان يختاره المستخدم
function saveFile(data, name, mime) {
  if (window.AndroidShop?.saveFile) return window.AndroidShop.saveFile(data, name, mime);
  download(data, name, mime);
}
// إرسال الملف؛ إن وُجد رقم هاتف يُفتح واتساب على محادثته
async function sendFile(data, name, mime, phone) {
  if (window.AndroidShop?.shareFile) return window.AndroidShop.shareFile(data, name, mime, phone || '');
  const file = new File([fromBase64(data)], name, {type: mime});
  if (navigator.canShare?.({files: [file]})) return navigator.share({files: [file]}).catch(() => {});
  download(data, name, mime);
}

// ---------- قراءة محتوى الشاشة ----------
function blocksOf(root) {
  const out = [];
  const text = n => n.textContent.trim();
  function walk(node, center) {
    if (node.nodeType === 3) { if (text(node)) out.push({type: 'text', text: text(node), center}); return; }
    if (node.nodeType !== 1 || node.hidden || node.matches('.noprint,button,input,select,label,details,.cols,.results')) return;
    center = center || node.classList.contains('receipt-head');
    if (node.tagName === 'IMG') { if (node.complete && node.naturalWidth) out.push({type: 'image', image: node}); return; }
    if (node.tagName === 'TABLE') { out.push({type: 'table', rows: [...node.rows].map(r => [...r.cells].map(text))}); return; }
    if (/^H[1-6]$/.test(node.tagName)) { out.push({type: 'title', text: text(node), center}); return; }
    if (node.matches('.row,.sign')) { const [a, b] = node.children; out.push({type: 'pair', a: a ? text(a) : '', b: b ? text(b) : ''}); return; }
    if (!node.children.length) { if (text(node)) out.push({type: 'text', text: text(node), center}); return; }
    for (const child of node.childNodes) walk(child, center);
    if (node.classList.contains('card')) out.push({type: 'rule'});
  }
  walk(root, false);
  return out;
}

// ---------- الرسم ----------
function draw(blocks, width) {
  const family = getComputedStyle(document.body).fontFamily;
  const size = Math.round(width / (width > 600 ? 34 : 22)), gap = Math.round(size * .45), pad = width > 600 ? Math.round(width / 30) : 6;
  const inner = width - pad * 2;
  const probe = document.createElement('canvas').getContext('2d');
  const font = (bold, k = 1) => `${bold ? 700 : 400} ${Math.round(size * k)}px ${family}`;
  const wrap = (value, max, bold, k) => {
    probe.font = font(bold, k);
    const lines = [];
    let line = '';
    for (let word of String(value).split(/\s+/)) {
      if (line && probe.measureText(line + ' ' + word).width > max) { lines.push(line); line = ''; }
      // كلمة أطول من العمود تُقسم حتى لا تتداخل
      while (!line && word.length > 1 && probe.measureText(word).width > max) {
        let n = word.length - 1;
        while (n > 1 && probe.measureText(word.slice(0, n)).width > max) n--;
        lines.push(word.slice(0, n)); word = word.slice(n);
      }
      line = line ? line + ' ' + word : word;
    }
    lines.push(line);
    return lines;
  };
  const ops = [];
  let y = pad;
  const write = (lines, x, at, align, bold, k = 1) => lines.forEach((t, n) =>
    ops.push(ctx => { ctx.font = font(bold, k); ctx.textAlign = align; ctx.fillText(/^[\d\s:\-\/.]+$/.test(t) ? '\u202A' + t + '\u202C' : t, x, at + n * size * k * 1.5); }));
  const block = (value, center, bold, k = 1) => {
    const lines = wrap(value, inner, bold, k);
    write(lines, center ? width / 2 : width - pad, y, center ? 'center' : 'right', bold, k);
    y += lines.length * size * k * 1.5 + gap / 2;
  };
  const rule = heavy => { const at = y; ops.push(ctx => ctx.fillRect(pad, at, inner, heavy ? 2 : 1)); y += gap; };
  for (const b of blocks) {
    if (b.type === 'title') block(b.text, b.center, true, 1.15);
    else if (b.type === 'text') block(b.text, b.center, false);
    else if (b.type === 'rule') rule();
    else if (b.type === 'image') {
      const k = Math.min(inner * .4 / b.image.naturalWidth, size * 5 / b.image.naturalHeight);
      const w = b.image.naturalWidth * k, h = b.image.naturalHeight * k, at = y;
      ops.push(ctx => ctx.drawImage(b.image, (width - w) / 2, at, w, h)); y += h + gap;
    } else if (b.type === 'pair') {
      const value = wrap(b.b, inner * .6, true), label = wrap(b.a, inner * .38, false);
      write(label, width - pad, y, 'right', false); write(value, pad, y, 'left', true);
      y += Math.max(label.length, value.length) * size * 1.5 + gap / 2;
    } else if (b.type === 'table' && b.rows.length) {
      const k = b.rows[0].length > 4 && width < 600 ? .75 : .9;
      probe.font = font(true, k);
      const weight = b.rows[0].map((_, i) => Math.min(inner * .5, Math.max(...b.rows.map(r => probe.measureText(r[i] || '').width)) + size));
      const total = weight.reduce((a, c) => a + c, 0), widths = weight.map(w => w * inner / total);
      rule(true);
      b.rows.forEach((r, n) => {
        let right = width - pad, tall = 1;
        r.forEach((cell, i) => {
          const lines = wrap(cell, widths[i] - 6, n === 0, k);
          write(lines, right - 3, y, 'right', n === 0, k);
          right -= widths[i]; tall = Math.max(tall, lines.length);
        });
        y += tall * size * k * 1.5 + gap / 3;
        rule(n === 0);
      });
    }
  }
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = Math.ceil(y + pad);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, width, canvas.height);
  ctx.fillStyle = '#000'; ctx.direction = 'rtl'; ctx.textBaseline = 'top';
  for (const op of ops) op(ctx);
  return canvas;
}

async function renderCanvas(root, width) {
  await document.fonts?.ready;
  const blocks = blocksOf(root);
  need(blocks.length, 'لا يوجد ما يُرسل');
  return draw(blocks, width);
}

// ملف PDF من صفحة واحدة أو أكثر بعرض A4، وكل صفحة صورة JPEG
function pdfFrom(canvas) {
  const W = 595, H = 842, step = Math.floor(canvas.width * H / W);
  const pages = [];
  for (let top = 0; top < canvas.height; top += step) {
    const part = document.createElement('canvas');
    part.width = canvas.width; part.height = Math.min(step, canvas.height - top);
    part.getContext('2d').drawImage(canvas, 0, -top);
    pages.push({jpg: fromBase64(part.toDataURL('image/jpeg', .9).split(',')[1]), w: part.width, h: part.height});
  }
  const chunks = [], offsets = [];
  let size = 0;
  const put = data => { const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data; chunks.push(bytes); size += bytes.length; };
  const object = (id, ...parts) => { offsets[id] = size; put(`${id} 0 obj\n`); parts.forEach(put); put('\nendobj\n'); };
  put('%PDF-1.4\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] >>`);
  pages.forEach((p, i) => {
    const id = 3 + i * 3, height = p.h * W / p.w, content = `q ${W} 0 0 ${height.toFixed(2)} 0 ${(H - height).toFixed(2)} cm /I Do Q`;
    object(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /I ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`);
    object(id + 1, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    object(id + 2, `<< /Type /XObject /Subtype /Image /Width ${p.w} /Height ${p.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpg.length} >>\nstream\n`, p.jpg, '\nendstream');
  });
  const xref = size, count_ = offsets.length;
  put(`xref\n0 ${count_}\n0000000000 65535 f \n${offsets.slice(1).map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}`);
  put(`trailer\n<< /Size ${count_} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
  const all = new Uint8Array(size);
  chunks.reduce((at, c) => { all.set(c, at); return at + c.length; }, 0);
  return all;
}

// أوامر الطابعة الحرارية: الصفحة صورة أبيض وأسود (لأن أغلبها لا يدعم العربية نصاً)
function escpos(canvas) {
  const {width, height} = canvas, bytes = Math.ceil(width / 8);
  const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
  const out = [27, 64];
  for (let top = 0; top < height; top += 128) {
    const rows = Math.min(128, height - top);
    out.push(29, 118, 48, 0, bytes & 255, bytes >> 8, rows & 255, rows >> 8);
    for (let y = top; y < top + rows; y++) {
      for (let x = 0; x < bytes; x++) {
        let value = 0;
        for (let bit = 0; bit < 8; bit++) {
          const px = x * 8 + bit, at = (y * width + px) * 4;
          if (px < width && pixels[at] * .3 + pixels[at + 1] * .6 + pixels[at + 2] * .1 < 170) value |= 128 >> bit;
        }
        out.push(value);
      }
    }
  }
  out.push(10, 10, 10, 10);
  return Uint8Array.from(out);
}

// اختيار الطابعة المقترنة وعرض الورق ثم الإرسال
function bluetoothPanel(root) {
  const bridge = window.AndroidShop;
  const panel = el('div');
  const open = () => {
    const found = JSON.parse(bridge.btDevices());
    if (found.error) return note(found.error);
    if (!found.devices.length) return note('لا توجد أجهزة مقترنة. اقرن الطابعة من إعدادات البلوتوث أولاً');
    const [a, printer] = select('الطابعة', found.devices.map(d => [d.address, d.name]));
    const [b, paper] = select('عرض الورق', [[384, '58 ملم'], [576, '80 ملم']]);
    printer.value = load('printer', printer.value) || printer.value; paper.value = load('paper', 384);
    panel.replaceChildren(card(a, b, button('اطبع الآن', async () => {
      keep('printer', printer.value); keep('paper', Number(paper.value));
      window.onPrinted = error => note(error || 'أُرسلت إلى الطابعة', !error);
      bridge.btPrint(printer.value, toBase64(escpos(await renderCanvas(root, Number(paper.value)))));
      note('جارٍ الإرسال إلى الطابعة…', true);
    })));
  };
  return [button('طباعة بلوتوث', open, true), panel];
}

// أزرار الطباعة والإرسال لأي شاشة
function outputs(root, title, phone) {
  const name = title.replace(/[^\p{L}\p{N} _-]/gu, ' ').trim();
  const bluetooth = window.AndroidShop?.btDevices ? bluetoothPanel(root) : [false, false];
  const a4 = button('طباعة A4', () => { document.body.classList.add('a4'); printPage(); });
  const thermal = button('طباعة إيصال', () => { document.body.classList.remove('a4'); printPage(); }, true);
  return el('div', {className: 'noprint card'},
    cols(a4, thermal), bluetooth[0], bluetooth[1],
    cols(button('إرسال صورة JPG', async () => {
      const canvas = await renderCanvas(root, 900);
      await sendFile(canvas.toDataURL('image/jpeg', .92).split(',')[1], name + '.jpg', 'image/jpeg', phone);
    }, true), button('إرسال PDF', async () => {
      await sendFile(toBase64(pdfFrom(await renderCanvas(root, 900))), name + '.pdf', 'application/pdf', phone);
    }, true)));
}
