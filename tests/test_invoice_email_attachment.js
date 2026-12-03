const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..", "az_it");
const script = fs.readFileSync(path.join(root, "az_it/js_scripts/sales_invoice_email_attachment.js"), "utf8");
const fixtures = require(path.join(root, "fixtures/client_script.json"));
const billing = fixtures.find(item => item.name.startsWith("Ausgangsrechnung - E-Mail-Adresse"));
const hybrid = { name: "file-2", file_name: "RG-1-5ea983.pdf", file_url: "/private/files/RG-1-5ea983.pdf" };

function dialog_fixture(options) {
    const storage = new Map();
    const refresh = [];
    const timers = [];
    const lookups = [];
    const alerts = [];
    const frappe = {
        ui: { form: { on: (_, events) => refresh.push(events.refresh) } },
        session: { user: "clerk@example.invalid" },
        utils: { escape_html: text => text },
        views: { CommunicationComposer: class { prepare() {} } },
        db: { get_value: async () => ({ message: { is_billing_contact: 1, email_id: "buyer@example.invalid" } }) },
        xcall: async (_, args) => {
            lookups.push(args.invoice_name);
            return options.file;
        },
        show_alert: alert => alerts.push(alert),
    };
    function collection(elements) {
        return Object.assign(elements, {
            filter: (callback) => collection(Array.prototype.filter.call(elements, (item, index) => callback(index, item))),
            each: (callback) => elements.forEach((element, index) => callback(index, element)),
            prop: (key, value) => elements.forEach(element => element[key] = value),
        });
    }
    const jquery = element => ({
        find: () => collection([...element.inputs]),
        on: (_, selector_or_callback, callback) => { element.change = callback || selector_or_callback; },
    });
    const context = vm.createContext({
        frappe, $: jquery, console, __: text => text,
        localStorage: {
            getItem: key => storage.get(key) ?? null,
            setItem: (key, value) => storage.set(key, value),
            removeItem: key => storage.delete(key),
        },
        setTimeout: fn => timers.push(fn),
    });
    for (const code of options.billing_first ? [billing.script, script] : [script, billing.script]) {
        vm.runInContext(code, context);
    }

    const frm = {
        doctype: "Sales Invoice",
        docname: "RG-1",
        doc: { name: "RG-1", docstatus: options.docstatus ?? 1, contact_person: "Buyer" },
        get_files: () => options.already_listed || options.lookups_once && storage.size ? [hybrid] : [],
        email_doc() {
            const print = { checked: true, click() { this.checked = !this.checked; this.change?.(); } };
            const draft = { attach_document_print: true };
            const wrapper = { inputs: [{ checked: false, dataset: { fileName: "file-1" } }] };
            const composer = Object.assign(new frappe.views.CommunicationComposer(), {
                doc: frm.doc,
                frm,
                attach_document_print: true,
                attachments: [],
                dialog: {
                    wrapper,
                    fields_dict: { attach_document_print: { input: print }, recipients: {} },
                    on_hide() {},
                    set_value: (field, value) => { if (field === "recipients") composer.recipient = value; },
                },
                get_last_edited_communication: () => draft,
                async restore_native_draft() {
                    if ("attach_document_print" in draft) print.checked = draft.attach_document_print;
                },
                render_attachment_rows() {
                    for (const file of this.attachments) wrapper.inputs.push({ checked: false, dataset: { fileName: file.name } });
                },
                clear_cache() { this.native_draft_cleared = true; },
                selected() { return wrapper.inputs.filter(item => item.checked).map(item => item.dataset.fileName); },
                change_attachment(name, checked) {
                    wrapper.inputs.find(item => item.dataset.fileName === name).checked = checked;
                    wrapper.change();
                },
                print,
            });
            if (options.already_listed || options.lookups_once && lookups.length === 1 && storage.size) {
                wrapper.inputs.push({ checked: false, dataset: { fileName: hybrid.name } });
            }
            frappe.views.communication_composer = composer;
            composer.prepare();
            if (!options.no_return) return composer;
        },
    };
    refresh.forEach(handler => handler(frm));
    refresh.forEach(handler => handler(frm));
    return { frm, timers, alerts, lookups, get_composer: () => frappe.views.communication_composer };
}

for (const billing_first of [false, true]) {
    test(`selects the hybrid file and preserves caller and draft state (billing first: ${billing_first})`, async () => {
        const fixture = dialog_fixture({ file: hybrid, billing_first, lookups_once: true });
        const { frm, timers, lookups, alerts } = fixture;
        let composer = await frm.email_doc();
        await composer.restore_native_draft();
        timers.splice(0).forEach(fn => fn());
        assert.deepEqual(composer.selected(), [hybrid.name]);
        assert.equal(composer.print.checked, false);
        assert.equal(composer.recipient, "buyer@example.invalid");
        assert.deepEqual(lookups, ["RG-1"]);
        assert.equal(alerts.length, 0);

        composer.change_attachment(hybrid.name, false);
        composer.print.click();
        composer.dialog.on_hide();
        composer = await frm.email_doc();
        assert.deepEqual(composer.selected(), []);
        assert.equal(composer.print.checked, true);
        assert.equal(lookups.length, 1);

        composer.clear_cache();
        composer.dialog.on_hide();
        assert.equal(composer.native_draft_cleared, true);
        composer = await frm.email_doc();
        assert.deepEqual(composer.selected(), [hybrid.name]);
        assert.equal(composer.print.checked, false);
        assert.equal(lookups.length, 2);
    });
}

test("turns off document print even when no matching file is available", async () => {
    const { frm, alerts } = dialog_fixture({});
    const composer = await frm.email_doc();
    assert.deepEqual(composer.selected(), []);
    await composer.restore_native_draft();
    assert.equal(composer.print.checked, false);
    assert.equal(alerts.length, 1);
});

test("restores a preferred attachment when the form's file list is still stale", async () => {
    const { frm, lookups } = dialog_fixture({ file: hybrid });
    const first = await frm.email_doc();
    assert.deepEqual(first.selected(), [hybrid.name]);
    first.change_attachment(hybrid.name, false);

    const reopened = await frm.email_doc();
    assert.deepEqual(reopened.selected(), []);
    reopened.change_attachment(hybrid.name, true);
    assert.deepEqual(reopened.selected(), [hybrid.name]);
    assert.equal(lookups.length, 2);
});

test("supports Frappe versions where email_doc does not return the composer", async () => {
    const { frm, get_composer } = dialog_fixture({ file: hybrid, no_return: true });
    assert.equal(await frm.email_doc(), undefined);
    assert.deepEqual(get_composer().selected(), [hybrid.name]);
    assert.equal(get_composer().print.checked, false);
});

test("leaves unsubmitted invoices outside the attachment lookup", async () => {
    const { frm, lookups, alerts } = dialog_fixture({ file: hybrid, docstatus: 0 });
    const composer = await frm.email_doc();
    assert.equal(lookups.length, 0);
    assert.equal(alerts.length, 0);
    assert.equal(composer.print.checked, false);
    composer.print.click();
    const reopened = await frm.email_doc();
    assert.equal(reopened.print.checked, true);
    reopened.clear_cache();
    assert.equal((await frm.email_doc()).print.checked, false);
});
