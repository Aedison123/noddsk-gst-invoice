
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import html2canvas from 'html2canvas';
import { jsPDF } from 'jspdf';

const byId = (id) => document.getElementById(id);

const safeName = (value) =>
  String(value || 'invoice')
    .replace(/[^a-z0-9._-]+/gi, '_')
    .replace(/^_+|_+$/g, '') || 'invoice';

async function ensureInvoiceUnlocked() {
  const invoiceId = window.NodDeskActiveInvoiceId?.();

  if (!invoiceId) {
    throw new Error('Please save this invoice first. Only saved invoices can be downloaded or shared.');
  }

  const access = await import('./invoice-access.js');
  const status = await access.getInvoiceStatus(String(invoiceId));

  if (status?.unlocked === true || status?.legacy === true) {
    return true;
  }

  await new Promise((resolve, reject) => {
    access.showInvoicePaymentScreen(
      String(invoiceId),
      byId('no')?.value || 'Current invoice',
      resolve
    );

    // Payment screen resolves only after verified successful unlock.
    // Closing it without payment leaves this promise pending.
    const overlay = document.getElementById('noddesk-payment-overlay');
    const closeButton = overlay?.querySelector('.nd-payment-close');

    closeButton?.addEventListener('click', () => {
      reject(new Error('Invoice remains locked. Payment is required to download or share.'));
    }, { once: true });

    overlay?.addEventListener('click', (event) => {
      if (event.target === overlay) {
        reject(new Error('Invoice remains locked.'));
      }
    }, { once: true });
  });

  const refreshed = await access.getInvoiceStatus(String(invoiceId));

  if (refreshed?.unlocked !== true && refreshed?.legacy !== true) {
    throw new Error('Payment is not yet verified. Please try again.');
  }

  return true;
}

async function createPdf() {
  const invoice = byId('invoice');

  if (!invoice || !invoice.innerText.trim()) {
    throw new Error('Invoice preview is empty. Open Preview and try again.');
  }

  const canvas = await html2canvas(invoice, {
    scale: Math.min(2, window.devicePixelRatio || 2),
    backgroundColor: '#ffffff',
    useCORS: true,
    logging: false,
    windowWidth: Math.max(invoice.scrollWidth, invoice.clientWidth)
  });

  const pdf = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
    compress: true
  });

  const image = canvas.toDataURL('image/jpeg', 0.94);
  const pageWidth = 190;
  const pageHeight = 277;
  const imageHeight = canvas.height * pageWidth / canvas.width;

  let remaining = imageHeight;
  let offset = 0;

  while (remaining > 0) {
    if (offset > 0) pdf.addPage();

    pdf.addImage(
      image, 'JPEG', 10, 10 - offset,
      pageWidth, imageHeight, undefined, 'FAST'
    );

    remaining -= pageHeight;
    offset += pageHeight;
  }

  const invoiceNo = safeName(byId('no')?.value);

  return {
    pdf,
    fileName: `${invoiceNo}.pdf`
  };
}

function toBase64(pdf) {
  return pdf.output('datauristring').split(',')[1];
}

async function saveOnAndroid(pdf, fileName, directory) {
  return Filesystem.writeFile({
    path: `NodDeskInvoices/${Date.now()}-${fileName}`,
    data: toBase64(pdf),
    directory,
    recursive: true
  });
}

byId('pdf')?.addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const original = button.textContent;

  button.disabled = true;
  button.textContent = 'Checking invoice access…';

  try {
    await ensureInvoiceUnlocked();

    button.textContent = 'Creating PDF…';

    const { pdf, fileName } = await createPdf();

    if (Capacitor.isNativePlatform()) {
      await saveOnAndroid(pdf, fileName, Directory.Documents);
      alert(`PDF saved in Documents/NodDeskInvoices/${fileName}`);
    } else {
      pdf.save(fileName);
    }
  } catch (error) {
    console.error('Invoice PDF download failed:', error);

    if (!String(error?.message || '').includes('remains locked')) {
      alert(error?.message || 'PDF download failed.');
    }
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
});

byId('share')?.addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const original = button.textContent;

  button.disabled = true;
  button.textContent = 'Checking invoice access…';

  try {
    await ensureInvoiceUnlocked();

    button.textContent = 'Preparing PDF…';

    const { pdf, fileName } = await createPdf();

    if (Capacitor.isNativePlatform()) {
      const saved = await saveOnAndroid(pdf, fileName, Directory.Cache);

      await Share.share({
        title: fileName,
        text: `Invoice ${byId('no')?.value || ''}`,
        url: saved.uri,
        dialogTitle: 'Share invoice PDF'
      });
    } else {
      const file = new File(
        [pdf.output('blob')],
        fileName,
        { type: 'application/pdf' }
      );

      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: fileName,
          text: 'Please find the invoice PDF attached.'
        });
      } else {
        pdf.save(fileName);
        alert('Sharing is not supported here. PDF downloaded instead.');
      }
    }
  } catch (error) {
    if (error?.name !== 'AbortError') {
      console.error('Invoice sharing failed:', error);

      if (!String(error?.message || '').includes('remains locked')) {
        alert(error?.message || 'Sharing failed.');
      }
    }
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
});
