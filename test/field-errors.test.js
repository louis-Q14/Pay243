import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fieldsForError } from '../public/assets/field-errors.js';

test('field-errors.js : une erreur du serveur désigne le champ fautif (ex. téléphone du contact d’urgence)', () => {
  assert.deepEqual(fieldsForError('invalid_emergency_phone'), ['ec_phone', 'ec-phone'], 'fieldsForError doit désigner le téléphone du contact d’urgence');
});

test('field-errors.js : tout champ du contact d’urgence est désigné (règle invalid_emergency_X → ec_X)', () => {
  assert.deepEqual(fieldsForError('invalid_emergency_email'), ['ec_email', 'ec-email'], 'règle générale pour le contact d’urgence');
});

test('field-errors.js : champ obligatoire ou déjà pris (règle X_required / X_taken → X)', () => {
  assert.deepEqual(fieldsForError('phone_required'), ['phone'], 'phone_required doit désigner le champ phone');
});

test('field-errors.js : valeur invalide ou trop faible (règle invalid_X / weak_X → X, entreprise comprise)', () => {
  assert.deepEqual(fieldsForError('invalid_business_fax'), ['fax'], 'invalid_business_fax doit désigner le champ fax');
});

test('field-errors.js : une réponse de sécurité qui ne correspond pas désigne les champs de réponse', () => {
  assert.deepEqual(fieldsForError('security_answers_mismatch'), ['a0', 'c0', 'a1', 'c1', 'a2', 'c2'], 'réponses et confirmations des 3 questions');
});

test('field-errors.js : une question de sécurité choisie deux fois désigne les menus des questions', () => {
  assert.deepEqual(fieldsForError('duplicate_security_question'), ['q0', 'q1', 'q2'], 'les 3 menus de questions');
});

test('field-errors.js : solde insuffisant ou plafond dépassé désigne le montant', () => {
  assert.deepEqual(fieldsForError('insufficient_funds'), ['amount'], 'le champ montant');
});

// Un DOM minimal : juste ce que markField / markError touchent.
function fakeDoc() {
  const doc = { head: { append() {} }, getElementById: () => null, querySelector: () => null, createElement: (tag) => fakeEl(tag, doc) };
  return doc;
}
function fakeEl(tag, doc) {
  const cls = new Set(); const attrs = {}; const on = {};
  const e = {
    tagName: tag.toUpperCase(), ownerDocument: doc, textContent: '', id: '', name: '', offsetParent: {},
    classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) },
    setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: (k) => { delete attrs[k]; },
    previousElementSibling: null, nextElementSibling: null, parentElement: null,
    closest: () => null, querySelector: () => null, prepend(n) { e.firstChild = n; },
    after(n) { e.nextElementSibling = n; n.previousElementSibling = e; }, remove() {},
    addEventListener: (t, f) => { on[t] = f; }, fire: (t) => on[t]?.(), scrollIntoView() {}, focus() {},
  };
  return e;
}

test('field-errors.js markField : le champ fautif est encadré et le message écrit juste dessous', async () => {
  const { markField } = await import('../public/assets/field-errors.js');
  assert.equal(typeof markField, 'function', 'field-errors.js doit exporter markField');
  const doc = fakeDoc();
  const label = fakeEl('label', doc); const input = fakeEl('input', doc);
  input.previousElementSibling = label;
  markField(input, 'Contact d’urgence : numéro de téléphone invalide.');
  assert.deepEqual([input.classList.contains('field-bad'), input.nextElementSibling?.textContent], [true, 'Contact d’urgence : numéro de téléphone invalide.'], 'champ encadré + message sous le champ');
});

test('field-errors.js markError : l’erreur du serveur encadre le bon champ du formulaire', async () => {
  const { markError } = await import('../public/assets/field-errors.js');
  assert.equal(typeof markError, 'function', 'field-errors.js doit exporter markError');
  const doc = fakeDoc();
  const phone = fakeEl('input', doc); phone.name = 'ec_phone';
  const form = { querySelector: (sel) => (sel === '[name="ec_phone"]' ? phone : null), querySelectorAll: () => [] };
  markError(form, { code: 'invalid_emergency_phone', message: 'Contact d’urgence : numéro de téléphone invalide.' });
  assert.equal(phone.classList.contains('field-bad'), true, 'le téléphone du contact d’urgence est encadré');
});
