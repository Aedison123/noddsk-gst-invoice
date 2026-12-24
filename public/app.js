import { auth, db, authReady } from "./firebase.js";
import { Filesystem, Directory } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";
import { Capacitor } from "@capacitor/core";

import { onAuthStateChanged } from
  "https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js";

import {
  doc,
  getDoc,
  setDoc,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/12.6.0/firebase-firestore.js";

const $ = id => document.getElementById(id);

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[c]));

const r2 = n =>
  Math.round((n + Number.EPSILON) * 100) / 100;

const money = n =>
  Number(n).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });

const companyIds = [
  'cName', 'cAddr', 'cGst', 'cState', 'cPhone'
];

function addItem() {
  const d = document.createElement('div');
  d.className = 'item';

  d.innerHTML = `
    <input class="desc" placeholder="Item / service">
    <input class="hsn" placeholder="HSN">
    <input class="qty" type="number" min="0" step="any"
           value="1" aria-label="Quantity">
    <input class="rate" type="number" min="0" step="any"
           placeholder="Rate ₹">
    <input class="gst" type="number" min="0" step="any"
           value="18" aria-label="GST %" title="GST %">
    <button type="button" class="remove-item">Remove</button>
  `;

  d.querySelector('.remove-item').onclick = () => {
    d.remove();
    render();
  };

  $('items').appendChild(d);
}

function words(n) {
  const a = [
    '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six',
    'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
    'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen',
    'Seventeen', 'Eighteen', 'Nineteen'
  ];

  const b = [
    '', '', 'Twenty', 'Thirty', 'Forty',
    'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'
  ];

  n = Math.floor(n);

  if (n < 0) return '';
  if (n < 20) return a[n];

  if (n < 100) {
    return (b[Math.floor(n / 10)] + ' ' + a[n % 10]).trim();
  }

  for (const [v, name] of [
    [1e7, 'Crore'],
    [1e5, 'Lakh'],
    [1e3, 'Thousand'],
    [100, 'Hundred']
  ]) {
    if (n >= v) {
      return (
        words(Math.floor(n / v)) +
        ' ' + name + ' ' +
        words(n % v)
      ).trim();
    }
  }

  return '';
}

function render() {
  const v = id => esc($(id).value);

  const inter = $('type').value === 'inter';
  const incl = $('mode').value === 'incl';

  let taxableSum = 0;
  let taxSum = 0;
  let rows = '';

  document.querySelectorAll('.item').forEach((el, i) => {
    const get = c => el.querySelector('.' + c).value;

    const qty = Math.max(0, Number(get('qty')) || 0);
    const rate = Math.max(0, Number(get('rate')) || 0);
    const gst = Math.max(0, Number(get('gst')) || 0);

    const amount = r2(qty * rate);

    const rawTax = incl
      ? (gst === 0 ? 0 : amount - amount / (1 + gst / 100))
      : amount * gst / 100;

    const tax = inter
      ? r2(rawTax)
      : r2(rawTax / 2) * 2;

    const taxable = incl
      ? r2(amount - tax)
      : amount;

    taxableSum += taxable;
    taxSum += tax;

    const taxCells = inter
      ? `<td>${money(tax)}<br><small>${gst}%</small></td>`
      : `
        <td>${money(tax / 2)}<br><small>${gst / 2}%</small></td>
        <td>${money(tax / 2)}<br><small>${gst / 2}%</small></td>
      `;

    rows += `
      <tr>
        <td>${i + 1}</td>
        <td class="l">${esc(get('desc'))}</td>
        <td>${esc(get('hsn'))}</td>
        <td>${qty}</td>
        <td>${money(rate)}</td>
        <td>${money(taxable)}</td>
        ${taxCells}
        <td>${money(r2(taxable + tax))}</td>
      </tr>
    `;
  });

  const exact = r2(taxableSum + taxSum);
  const total = Math.round(exact);

  const line = (name, val) => `
    <tr>
      <td class="l">${name}</td>
      <td>${money(val)}</td>
    </tr>
  `;

  const paidInput = $('amountPaid').value.trim();
  const paymentEntered = paidInput !== '';

  const paid = paymentEntered
    ? Math.max(0, Number(paidInput) || 0)
    : 0;

  const balance = r2(total - paid);

  let paymentHTML = '';

  if (paymentEntered) {
    paymentHTML = `
      <table class="payment-summary">
        <tr class="paid-row">
          <td class="l">Amount Paid</td>
          <td>${money(paid)}</td>
        </tr>
        <tr class="pending-row">
          <td class="l">
            ${balance >= 0 ? 'Pending Balance' : 'Advance Paid'}
          </td>
          <td>${money(Math.abs(balance))}</td>
        </tr>
      </table>
    `;
  }

  const note = $('note').value.trim();

  const noteHTML = note
    ? `
      <div class="invoice-note">
        <strong>Additional Note</strong>
        <p>${esc(note)}</p>
      </div>
    `
    : '';

  $('invoice').innerHTML = `
    <div class="head">
      <div>
        <h2>${v('cName') || 'Company name'}</h2>
        <p class="pre">${v('cAddr')}</p>
        <p>
          GSTIN: ${v('cGst').toUpperCase()}<br>
          State: ${v('cState')}<br>
          ${v('cPhone')}
        </p>
      </div>

      <div class="right">
        <h2>Tax Invoice</h2>
        <p>
          No: ${v('no')}<br>
          Date: ${v('date').split('-').reverse().join('-')}
        </p>
      </div>
    </div>

    <div class="to">
      <strong>Bill to: ${v('bName')}</strong>
      <p class="pre">${v('bAddr')}</p>
      <p>
        GSTIN: ${v('bGst').toUpperCase() || '-'}<br>
        Place of supply: ${v('bState')}
      </p>
    </div>

    <table>
      <tr>
        <th>#</th>
        <th class="l">Item</th>
        <th>HSN</th>
        <th>Qty</th>
        <th>Rate</th>
        <th>Taxable</th>
        ${inter ? '<th>IGST</th>' : '<th>CGST</th><th>SGST</th>'}
        <th>Amount</th>
      </tr>
      ${rows}
    </table>

    <table class="totals">
      ${line('Taxable value', taxableSum)}
      ${
        inter
          ? line('IGST', taxSum)
          : line('CGST', taxSum / 2) +
            line('SGST', taxSum / 2)
      }
      ${line('Round off', r2(total - exact))}
      <tr>
        <th class="l">Total ₹</th>
        <th>${money(total)}</th>
      </tr>
    </table>

    <p>
      <strong>Amount in words:</strong>
      Rupees ${words(total) || 'Zero'} Only
    </p>

    ${paymentHTML}
    ${noteHTML}

    <div class="sign">
      For ${v('cName')}<br><br><br>
      Authorised signatory
    </div>
  `;
}

// Load logged-in user's company profile
async function loadCompanyProfile(user) {
  const userRef = doc(db, "users", user.uid);
  const userSnap = await getDoc(userRef);

  if (userSnap.exists()) {
    const data = userSnap.data();
    const profile = data.companyProfile || {};

    companyIds.forEach(id => {
      $(id).value = profile[id] || "";
    });
  } else {
    companyIds.forEach(id => {
      $(id).value = "";
    });
  }

  render();
}

// Check Firebase login and load profile
async function initializeUserProfile() {
  await authReady;

  onAuthStateChanged(auth, async user => {
    if (!user) {
      window.location.href = "/login.html";
      return;
    }

    try {
      await loadCompanyProfile(user);
    } catch (error) {
      console.error("Company profile loading failed:", error);
      alert("Unable to load company profile.");
    }
  });
}

initializeUserProfile();

// Default date
const now = new Date();

$('date').value = new Date(
  now - now.getTimezoneOffset() * 60000
).toISOString().slice(0, 10);

// Automatically select tax type based on state
['cState', 'bState'].forEach(id => {
  $(id).addEventListener('input', () => {
    const norm = x => $(x).value.trim().toLowerCase();

    $('type').value =
      norm('cState') === norm('bState')
        ? 'intra'
        : 'inter';

    render();
  });
});

// Save company profile to Firestore
let profileSaveTimer;

$('editor').addEventListener('input', e => {
  if (companyIds.includes(e.target.id)) {
    clearTimeout(profileSaveTimer);

    profileSaveTimer = setTimeout(async () => {
      const user = auth.currentUser;

      if (!user) return;

      const profile = {};

      companyIds.forEach(id => {
        profile[id] = $(id).value.trim();
      });

      try {
        await setDoc(
          doc(db, "users", user.uid),
          {
            companyProfile: profile,
            updatedAt: serverTimestamp()
          },
          { merge: true }
        );

        console.log("Company profile saved successfully.");
      } catch (error) {
        console.error("Profile save failed:", error);
        alert("Company profile could not be saved.");
      }
    }, 800);
  }

  render();
});

// Add item
$('add').onclick = () => {
  addItem();
  render();
};

// Generate Invoice PDF
async function generateInvoicePDF() {
  const invoice = $('invoice');
  const invoiceNumber = $('no').value.trim() || 'Invoice';

  const safeName = invoiceNumber.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');

  const canvas = await html2canvas(invoice, {
    scale: 2,
    useCORS: true,
    backgroundColor: '#ffffff'
  });

  const { jsPDF } = window.jspdf;
  const pdf = new jsPDF('p', 'mm', 'a4');

  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();

  const imageData = canvas.toDataURL('image/jpeg', 0.95);
  const imageHeight = canvas.height * pageWidth / canvas.width;

  let heightLeft = imageHeight;
  let position = 0;

  pdf.addImage(imageData, 'JPEG', 0, position, pageWidth, imageHeight);
  heightLeft -= pageHeight;

  while (heightLeft > 0) {
    position = heightLeft - imageHeight;
    pdf.addPage();
    pdf.addImage(imageData, 'JPEG', 0, position, pageWidth, imageHeight);
    heightLeft -= pageHeight;
  }

  return {
    pdf,
    fileName: `${safeName}.pdf`
  };
}

// Convert PDF to Base64
function pdfToBase64(pdf) {
  return pdf.output("datauristring").split(",")[1];
}

// Download PDF
$("print").onclick = async () => {
  const button = $("print");

  try {
    button.disabled = true;
    button.textContent = "Generating PDF...";

    const { pdf, fileName } = await generateInvoicePDF();

    if (Capacitor.isNativePlatform()) {
      const saved = await Filesystem.writeFile({
        path: `Invoices/${fileName}`,
        data: pdfToBase64(pdf),
        directory: Directory.Documents,
        recursive: true
      });

      alert(`Invoice saved successfully: Documents/Invoices/${fileName}`);
      console.log("Invoice saved:", saved.uri);
    } else {
      pdf.save(fileName);
    }

  } catch (error) {
    console.error("PDF download failed:", error);
    alert("PDF download failed: " + (error.message || "Please try again."));
  } finally {
    button.disabled = false;
    button.textContent = "Download Invoice PDF";
  }
};

// Share PDF using Android native share sheet
$("shareInvoice").onclick = async () => {
  const button = $("shareInvoice");

  try {
    button.disabled = true;
    button.textContent = "Preparing PDF...";

    const { pdf, fileName } = await generateInvoicePDF();

    if (Capacitor.isNativePlatform()) {
      const saved = await Filesystem.writeFile({
        path: `invoice-${Date.now()}-${fileName}`,
        data: pdfToBase64(pdf),
        directory: Directory.Cache
      });

      await Share.share({
        title: fileName,
        text: `Invoice ${$("no").value.trim()}`,
        url: saved.uri,
        dialogTitle: "Share Invoice PDF"
      });
    } else {
      const blob = pdf.output("blob");
      const file = new File([blob], fileName, {
        type: "application/pdf"
      });

      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: fileName,
          text: `Invoice ${$("no").value.trim()}`
        });
      } else {
        pdf.save(fileName);
        alert("PDF downloaded. Your browser does not support file sharing.");
      }
    }

  } catch (error) {
    if (error.name !== "AbortError") {
      console.error("Invoice sharing failed:", error);
      alert("Share failed: " + (error.message || error.name || "Unknown error"));
    }
  } finally {
    button.disabled = false;
    button.textContent = "Share Invoice";
  }
};

// Initial setup
addItem();
render();