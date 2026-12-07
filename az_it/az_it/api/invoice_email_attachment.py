"""Select an existing hybrid invoice for the Sales Invoice mail composer."""

from io import BytesIO
import re

import frappe
from lxml import etree
from pypdf import PdfReader
from pypdf.errors import PyPdfError


CII = "urn:un:unece:uncefact:data:standard:CrossIndustryInvoice:100"
RAM = "urn:un:unece:uncefact:data:standard:ReusableAggregateBusinessInformationEntity:100"


@frappe.whitelist()
def get_invoice_pdf(invoice_name: str):
    invoice = frappe.get_doc("Sales Invoice", invoice_name)
    invoice.check_permission("read")
    match = find_invoice_pdf(invoice)
    return match[0] if match else None


def find_invoice_pdf(invoice):
    if invoice.docstatus != 1:
        return None

    attachments = frappe.get_all(
        "File",
        filters={"attached_to_doctype": "Sales Invoice", "attached_to_name": invoice.name, "is_folder": 0},
        fields=["name", "file_name", "file_url"],
        order_by="creation asc, name asc",
    )
    basename = invoice.name.lower()
    suffixed_name = re.compile(rf"{re.escape(basename)}-?[0-9a-f]{{6}}\.pdf")

    def file_priority(row):
        filename = row.file_name.lower()
        if filename == f"{basename}.pdf":
            return 0
        return 1 if suffixed_name.fullmatch(filename) else 2

    pdfs = (
        row for row in attachments
        if (row.file_name or "").lower().endswith(".pdf")
        and (row.file_url or "").startswith(("/files/", "/private/files/"))
    )
    for row in sorted(pdfs, key=file_priority):
        file = frappe.get_doc("File", row.name)
        if not file.is_downloadable():
            continue

        try:
            content = file.get_content()
            if not isinstance(content, bytes) or not contains_invoice_xml(content, invoice.name):
                continue
        except (OSError, PyPdfError, ValueError, KeyError, TypeError, RecursionError):
            continue

        return row, content

    return None


def contains_invoice_xml(content, invoice_name):
    pdf = PdfReader(BytesIO(content))
    for attachment in pdf.attachment_list:
        if not (attachment.name or "").lower().endswith(".xml"):
            continue
        try:
            root = etree.fromstring(
                attachment.content,
                parser=etree.XMLParser(resolve_entities=False, no_network=True),
            )
        except etree.XMLSyntaxError:
            continue
        if root.tag != f"{{{CII}}}CrossIndustryInvoice" or root.getroottree().docinfo.doctype:
            continue
        if root.findtext(f"{{{CII}}}ExchangedDocument/{{{RAM}}}ID") == invoice_name:
            return True
    return False
