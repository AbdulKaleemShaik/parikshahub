import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { config } from '../../common/config';
import { districtName, SHIFTS } from '../../common/reference';

export interface CardInfo {
  cardId: string;
  regNo: string;
  name: string;
  dob: string;
  centreCode: string;
  centreName: string;
  centreAddress: string;
  district: number;
  shift: number;
  seatNo: number;
  needsScribe: boolean;
  groundFloor: boolean;
}

// The QR code holds only a URL with the card id. Anyone can scan it; the
// verify page shows whether the card is valid and where it is for, never the
// candidate's personal details (invariant 10).
export function verifyUrl(cardId: string) {
  return `${config.publicUrl}/verify/${cardId}`;
}

export async function renderAdmitCard(info: CardInfo, photo: Buffer | null): Promise<Buffer> {
  const qr = await QRCode.toBuffer(verifyUrl(info.cardId), { type: 'png', width: 180, margin: 1 });
  const shift = SHIFTS.find((s) => s.id === info.shift);

  const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: `Admit card ${info.regNo}` } });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  doc.fontSize(16).font('Helvetica-Bold').text('Saptagiri State Recruitment Board', { align: 'center' });
  doc.fontSize(12).font('Helvetica').text('Combined Recruitment Examination 2026 - Admit Card', { align: 'center' });
  doc.moveDown(0.5).moveTo(40, doc.y).lineTo(555, doc.y).stroke();

  const top = doc.y + 15;
  if (photo) {
    try {
      doc.image(photo, 430, top, { fit: [120, 150] });
    } catch {
      doc.rect(430, top, 120, 150).stroke().fontSize(9).text('Photo unreadable', 440, top + 70);
    }
  } else {
    doc.rect(430, top, 120, 150).stroke().fontSize(9).text('No photo on file', 445, top + 70);
  }

  const rows: [string, string][] = [
    ['Registration No.', info.regNo],
    ['Name', info.name],
    ['Date of birth', info.dob],
    ['Exam centre', `${info.centreName} (${info.centreCode})`],
    ['Address', info.centreAddress],
    ['District', districtName(info.district)],
    ['Shift', shift ? `${shift.date}, ${shift.label}` : `Shift ${info.shift}`],
    ['Seat No.', String(info.seatNo)],
  ];
  if (info.groundFloor) rows.push(['Seating', 'Ground floor (accessibility)']);
  if (info.needsScribe) rows.push(['Scribe', 'Scribe will be provided']);

  let y = top;
  for (const [label, value] of rows) {
    doc.font('Helvetica-Bold').fontSize(10).text(label, 40, y, { width: 120 });
    doc.font('Helvetica').fontSize(10).text(value, 165, y, { width: 250 });
    y += 22;
  }

  doc.image(qr, 40, Math.max(y, top + 170) + 10, { width: 110 });
  doc
    .fontSize(8)
    .text(`Card ID: ${info.cardId}`, 160, Math.max(y, top + 170) + 20)
    .text('Scan the QR code to check this card is valid. A replaced card shows as INVALID.', 160, doc.y + 4, { width: 380 });

  doc
    .moveDown(3)
    .fontSize(9)
    .font('Helvetica-Bold')
    .text('Instructions', 40)
    .font('Helvetica')
    .text('1. Report 60 minutes before the shift. Gates close 30 minutes before the start.')
    .text('2. Carry this card and one original photo ID. Electronic devices are not allowed.')
    .text('3. Use a black ball-point pen on the OMR sheet. Do not fold the sheet.');

  doc.end();
  return done;
}
