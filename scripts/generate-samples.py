"""Generates the two sample invoice PDFs under samples/.

These are real, born-digital PDFs (text layer + vector-drawn table), used by
scripts/upload-samples.mjs to exercise the actual upload -> parse pipeline
end to end. Re-run this only if you want to regenerate/tweak the samples.

    pip install reportlab
    python scripts/generate-samples.py
"""

import os
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

HERE = os.path.dirname(os.path.abspath(__file__))
SAMPLES_DIR = os.path.join(HERE, "..", "samples")


def draw_table(c, x, y, col_widths, rows, header_font_size=10, row_font_size=10):
    """Draws a simple ruled table (rects + column separators) starting at
    top-left (x, y), one 20pt-tall row at a time, top row = header."""
    row_h = 20
    for r, row in enumerate(rows):
        ry = y - r * row_h
        c.setFont("Helvetica-Bold" if r == 0 else "Helvetica", header_font_size if r == 0 else row_font_size)
        cx = x
        c.rect(x, ry - row_h, sum(col_widths), row_h)
        for w in col_widths[:-1]:
            cx += w
            c.line(cx, ry - row_h, cx, ry)
        cx = x
        for cell, w in zip(row, col_widths):
            c.drawString(cx + 5, ry - row_h + 6, str(cell))
            cx += w
    return y - len(rows) * row_h


def acme_invoice():
    path = os.path.join(SAMPLES_DIR, "acme-invoice-00931.pdf")
    c = canvas.Canvas(path, pagesize=letter)
    c.setFont("Helvetica-Bold", 14)
    c.drawString(50, 750, "Acme Supplies Ltd")
    c.setFont("Helvetica", 10)
    c.drawString(50, 735, "123 Industrial Ave, Springfield")

    c.setFont("Helvetica-Bold", 16)
    c.drawString(50, 700, "INVOICE")

    c.setFont("Helvetica", 10)
    c.drawString(50, 670, "Invoice Number: INV-2024-00931")
    c.drawString(50, 655, "Invoice Date: 15/03/2024")
    c.drawString(50, 640, "Due Date: 14/04/2024")
    c.drawString(50, 625, "PO Number: PO-55821")
    c.drawString(50, 610, "VAT ID: DE123456789")
    c.drawString(50, 595, "From: Acme Supplies Ltd")

    rows = [
        ("Description", "Qty", "Unit Price", "Amount"),
        ("Widget A", "10", "12.50", "125.00"),
        ("Widget B", "5", "40.00", "200.00"),
        ("Service Fee", "1", "75.00", "75.00"),
    ]
    y = draw_table(c, 50, 550, [200, 70, 100, 100], rows)

    c.setFont("Helvetica", 10)
    c.drawString(50, y - 20, "Subtotal: 400.00")
    c.drawString(50, y - 35, "VAT Amount: 76.00")
    c.setFont("Helvetica-Bold", 11)
    c.drawString(50, y - 55, "Grand Total: 476.00 USD")

    c.save()
    return path


def globex_invoice():
    path = os.path.join(SAMPLES_DIR, "globex-services-inv-2088.pdf")
    c = canvas.Canvas(path, pagesize=letter)
    c.setFont("Helvetica-Bold", 14)
    c.drawString(50, 750, "Globex Services GmbH")
    c.setFont("Helvetica", 10)
    c.drawString(50, 735, "Hauptstrasse 12, 10115 Berlin")

    c.setFont("Helvetica-Bold", 16)
    c.drawString(50, 700, "RECHNUNG / INVOICE")

    c.setFont("Helvetica", 10)
    c.drawString(50, 670, "Invoice No. GS-2088")
    c.drawString(50, 655, "Rechnungsdatum: 02.05.2024")
    c.drawString(50, 640, "Zahlbar bis: 01.06.2024")
    c.drawString(50, 625, "PO Number: PO-77410")
    c.drawString(50, 610, "USt-IdNr. DE987654321")
    c.drawString(50, 595, "From: Globex Services GmbH")

    rows = [
        ("Description", "Qty", "Unit Price", "Amount"),
        ("Consulting Hours", "25", "45.00", "1125.00"),
        ("Travel Expenses", "1", "125.00", "125.00"),
    ]
    y = draw_table(c, 50, 550, [200, 70, 100, 100], rows)

    c.setFont("Helvetica", 10)
    c.drawString(50, y - 20, "Nettobetrag: 1250.00")
    c.drawString(50, y - 35, "MwSt (19%): 237.50")
    c.setFont("Helvetica-Bold", 11)
    c.drawString(50, y - 55, "Gesamtbetrag: 1487.50 EUR")

    c.save()
    return path


if __name__ == "__main__":
    os.makedirs(SAMPLES_DIR, exist_ok=True)
    for make in (acme_invoice, globex_invoice):
        p = make()
        print("wrote", p)
