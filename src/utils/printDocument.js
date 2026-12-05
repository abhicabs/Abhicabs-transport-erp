/**
 * Turn an HTML document from the backend (ticket, receipt, invoice) into a PDF
 * the customer saves: it is loaded into a hidden frame on this page and the
 * browser's print dialog opens with "Save as PDF" available. A hidden frame
 * instead of a new window, so pop-up blockers never get in the way.
 *
 * The frame's title is set to the file name, which is what browsers suggest as
 * the PDF's name (e.g. "AbhiCabs-Booking-AC2612050012").
 */
export function printHtmlDocument(html, fileName = "AbhiCabs-Document") {
  if (typeof document === "undefined" || !html) return false;
  const title = String(fileName).replace(/\.pdf$/i, "");

  const old = document.getElementById("abhicabs-print-frame");
  if (old) old.remove();

  const frame = document.createElement("iframe");
  frame.id = "abhicabs-print-frame";
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;opacity:0;pointer-events:none;";
  document.body.appendChild(frame);

  const doc = frame.contentDocument || frame.contentWindow?.document;
  if (!doc) { frame.remove(); return false; }
  // Print with backgrounds/colours on A4; keep the page title as the file name.
  const withPrintCss = String(html).replace(
    /<\/head>/i,
    // margin:0 on the page leaves the browser no room for its own header/footer
    // (web address, date, "1/2"); the document's margin goes on the body instead.
    `<style>@page{size:A4;margin:0}@media print{html,body{-webkit-print-color-adjust:exact;print-color-adjust:exact}body{padding:12mm 10mm !important;margin:0 !important}}</style></head>`
  );
  doc.open();
  doc.write(withPrintCss);
  doc.close();
  try { doc.title = title; } catch { /* noop */ }

  const parentTitle = document.title;
  const run = () => {
    try {
      // Some browsers name the PDF after the TOP page's title, so swap it for the print.
      document.title = title;
      frame.contentWindow.focus();
      frame.contentWindow.print();
    } finally {
      setTimeout(() => { document.title = parentTitle; }, 1500);
    }
  };
  // Give fonts/layout a moment; the documents use no remote images.
  setTimeout(run, 350);
  return true;
}
