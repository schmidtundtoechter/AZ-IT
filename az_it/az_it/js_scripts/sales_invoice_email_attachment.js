(() => {
    const method = "az_it.az_it.api.invoice_email_attachment.get_invoice_pdf";
    const pending_key = Symbol.for("az_it.invoice_email_attachment.pending");

    frappe.ui.form.on("Sales Invoice", {
        refresh(frm) {
            if (frm.az_invoice_email_attachment_installed) return;
            frm.az_invoice_email_attachment_installed = true;

            const pending = composer_openings();
            const email_doc = frm.email_doc.bind(frm);
            frm.email_doc = async function (...args) {
                if (pending.has(frm)) return;

                const invoice = frm.docname;
                const status = Number(frm.doc.docstatus);
                const booked = status === 1;
                const key = `az_it:invoice-email:${frappe.session.user}:${invoice}`;
                const choice = read_choice(key);
                const opening = { invoice, key, choice, booked };
                pending.set(frm, opening);
                try {
                    const missing_preferred = choice?.preferred && !frm.get_files().some(file => file.name === choice.preferred);
                    if (booked && (!choice || missing_preferred)) {
                        try {
                            const file = await frappe.xcall(method, { invoice_name: invoice });
                            opening.file = choice && file?.name !== choice.preferred ? null : file;
                        } catch (error) {
                            console.warn("Could not look up the saved invoice PDF", error);
                        }
                    }
                    if (frm.docname !== invoice || Number(frm.doc.docstatus) !== status) return;

                    opening.ready = true;
                    return await email_doc(...args);
                } finally {
                    pending.delete(frm);
                }
            };
        },
    });

    function composer_openings() {
        const composer = frappe.views.CommunicationComposer.prototype;
        if (composer[pending_key]) return composer[pending_key];

        const pending = new WeakMap();
        const prepare = composer.prepare;
        composer.prepare = function (...args) {
            const result = prepare.apply(this, args);
            const opening = pending.get(this.frm);
            if (opening?.ready && this.doc?.name === opening.invoice && !this.last_email) {
                opening.ready = false;
                prepare_attachments(this, opening);
            } else if (this.frm?.doctype === "Sales Invoice" && !this.last_email && !this.forward) {
                const previous = this.get_last_edited_communication().attach_document_print;
                set_document_print(this, Boolean(previous));
            }
            return result;
        };
        composer[pending_key] = pending;
        return pending;
    }

    function set_document_print(composer, checked) {
        const input = composer.dialog.fields_dict.attach_document_print.input;
        // Frappe restores the rest of the draft asynchronously after opening.
        delete composer.get_last_edited_communication().attach_document_print;
        if (input.checked !== checked) input.click();
    }

    function read_choice(key) {
        try {
            const choice = JSON.parse(localStorage.getItem(key));
            return Array.isArray(choice?.files) ? choice : null;
        } catch {
            return null;
        }
    }

    function prepare_attachments(composer, { key, choice, file, booked }) {
        const dialog = composer.dialog;
        const print_input = dialog.fields_dict.attach_document_print.input;
        const wrapper = $(dialog.wrapper);
        const attachment_inputs = () => wrapper.find("input[data-file-name]");
        const find_attachment = (name) => attachment_inputs().filter((_, input) => input.dataset.fileName === name);
        if (file && !find_attachment(file.name).length) {
            composer.attachments.push({ ...file, file_name: frappe.utils.escape_html(file.file_name) });
            composer.render_attachment_rows();
        }
        const preferred = file && find_attachment(file.name);
        set_document_print(composer, choice?.print === true);
        if (choice) {
            attachment_inputs().each((_, input) => {
                input.checked = choice.files.includes(input.dataset.fileName);
            });
        } else if (preferred?.length) {
            preferred.prop("checked", true);
        } else if (booked) {
            frappe.show_alert({
                message: __("Für diese Rechnung wurde kein gespeichertes ZUGFeRD-PDF mit passender Rechnungsnummer gefunden."),
                indicator: "orange",
            });
        }

        const snapshot = () => JSON.stringify({
            preferred: file?.name || choice?.preferred || null,
            print: print_input.checked,
            files: Array.from(attachment_inputs())
                .filter(input => input.checked)
                .map(input => input.dataset.fileName),
        });
        let cleared = false;
        const initial_state = snapshot();
        const save_choice = () => {
            if (cleared) return;
            try {
                localStorage.setItem(key, snapshot());
            } catch {
                // Keep the choices in the open dialog if browser storage is unavailable.
            }
        };
        if (preferred?.length) save_choice();

        wrapper.on("change", "input[data-file-name]", save_choice);
        $(print_input).on("change", save_choice);
        const on_hide = dialog.on_hide;
        dialog.on_hide = function (...args) {
            if (snapshot() !== initial_state) save_choice();
            return on_hide?.apply(this, args);
        };

        const clear_cache = composer.clear_cache;
        composer.clear_cache = function (...args) {
            cleared = true;
            try {
                localStorage.removeItem(key);
            } catch {
                // Frappe still discards its draft if browser storage is unavailable.
            }
            return clear_cache.apply(this, args);
        };
    }
})();
