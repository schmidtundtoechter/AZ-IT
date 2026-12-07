import frappe
from frappe import _
from frappe.automation.doctype.auto_repeat.auto_repeat import AutoRepeat
from frappe.core.doctype.communication.email import make
from frappe.utils import create_batch

from az_it.az_it.api.invoice_email_attachment import find_invoice_pdf


DISPATCH_STATUS = "custom_az_customer_dispatch_status"


class InvoiceAutoRepeat(AutoRepeat):
    def send_notification(self, new_doc):
        if new_doc.doctype != "Sales Invoice":
            return super().send_notification(new_doc)

        # Lock this invoice until the status and email queue are committed together.
        state = frappe.db.get_value(
            "Sales Invoice", new_doc.name, ["docstatus", DISPATCH_STATUS],
            as_dict=True, for_update=True,
        )
        if not state or state.docstatus == 2 or state.get(DISPATCH_STATUS) == "Eingereiht":
            return
        if state.docstatus == 0:
            new_doc.db_set(DISPATCH_STATUS, "Manueller Versand", update_modified=False)
            return

        savepoint = "az_auto_repeat_invoice_email"
        frappe.db.savepoint(savepoint)
        try:
            match = find_invoice_pdf(new_doc)
            if match:
                self.queue_invoice_email(new_doc, *match)
                new_doc.db_set(DISPATCH_STATUS, "Eingereiht", update_modified=False)
                return
        except Exception:
            frappe.db.rollback(save_point=savepoint)
            frappe.log_error(
                title="AZ Auto Repeat: invoice email could not be queued",
                reference_doctype=new_doc.doctype,
                reference_name=new_doc.name,
            )
            reason = _("Automatischer Kundenversand gestoppt. E-Mail konnte nicht eingereiht werden.")
        else:
            reason = _("Automatischer Kundenversand gestoppt. Kein passendes ZUGFeRD-PDF vorhanden.")

        if state.get(DISPATCH_STATUS) != "Gestoppt":
            new_doc.add_comment("Comment", reason)
        new_doc.db_set(DISPATCH_STATUS, "Gestoppt", update_modified=False)

    def queue_invoice_email(self, invoice, attachment, content):
        context = {"doc": invoice}
        subject = self.subject or _("New {0}: {1}").format(invoice.doctype, invoice.name)
        message = self.message or _("Please find attached {0}: {1}").format(invoice.doctype, invoice.name)
        communication = make(
            doctype=invoice.doctype,
            name=invoice.name,
            recipients=self.recipients,
            subject=frappe.render_template(subject, context) if self.subject and "{" in subject else subject,
            content=frappe.render_template(message, context) if self.message and "{" in message else message,
            attachments=[attachment.name],
        )
        mail = frappe.get_doc("Communication", communication["name"]).sendmail_input_dict()
        if not mail or not mail["recipients"]:
            raise frappe.OutgoingEmailError("No email account or recipients available")

        # Embed the verified bytes in the queue message before the worker can send it.
        # Keep the File link on Communication for the invoice timeline.
        mail["attachments"] = [{"fname": attachment.file_name, "fcontent": content}]
        # Frappe schedules a separate bulk job above 100 recipients.
        # Keep each queue insert in the same transaction as the invoice.
        recipients = mail.pop("recipients")
        for batch in create_batch(recipients, 100):
            if not frappe.sendmail(recipients=batch, **mail):
                raise frappe.OutgoingEmailError("No email queue entry created")
