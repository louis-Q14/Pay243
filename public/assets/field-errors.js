// Champ fautif : à partir du code d'erreur renvoyé par le serveur, quels champs du formulaire mettre en évidence
// (attribut name ou id, du plus probable au moins probable), et leur mise en évidence : encadré rouge, astérisque
// devant le libellé, message juste dessous, retirés dès que l'on corrige.
const ANSWERS = ['a0', 'c0', 'a1', 'c1', 'a2', 'c2'];
const MAP = [
  [/^(invalid_security_answer|security_answers_mismatch|security_answers_invalid)$/, ANSWERS],
  [/^(security_questions_required|duplicate_security_question|invalid_security_question)$/, ['q0', 'q1', 'q2']],
  [/^(insufficient_funds|amount_too_small|amount_too_large|limit_.+)$/, ['amount']],
];

export function fieldsForError(code) {
  const c = String(code || '');
  // Contact d'urgence : invalid_emergency_phone -> ec_phone (formulaire du wallet) / ec-phone (inscription)
  const ec = c.match(/^invalid_emergency_([a-z]+)$/);
  if (ec) return [`ec_${ec[1]}`, `ec-${ec[1]}`];
  const hit = MAP.find(([re]) => re.test(c));
  if (hit) return hit[1];
  // Champ obligatoire ou déjà utilisé : phone_required, email_taken, fax_required -> phone, email, fax
  const req = c.match(/^([a-z]+)_(required|taken)$/);
  if (req) return [req[1]];
  // Valeur invalide ou trop faible : invalid_pin, weak_password, invalid_business_fax -> pin, password, fax
  const inv = c.match(/^(?:invalid|weak)_(?:business_)?([a-z]+)$/);
  return inv ? [inv[1]] : [];
}

const CSS = '.field-bad,.field-bad:focus{border-color:#ff6b5e!important;box-shadow:0 0 0 1px #ff6b5e!important}'
  + '.field-msg{display:block;margin:6px 0 0;color:#ff948a;font-size:13px;font-weight:600;line-height:1.35}'
  + '.field-star{color:#ff6b5e;font-weight:800;margin-right:4px}';

function ensureStyle(doc) {
  if (doc.getElementById('field-errors-css')) return;
  const s = doc.createElement('style'); s.id = 'field-errors-css'; s.textContent = CSS; doc.head.append(s);
}

/** Le libellé d'un champ : <label for=…>, sinon le <label> qui le précède. */
function labelOf(el) {
  if (el.id) { const l = el.ownerDocument.querySelector(`label[for="${el.id}"]`); if (l) return l; }
  let p = el.previousElementSibling;
  while (p && p.tagName !== 'LABEL') p = p.previousElementSibling;
  return p || null;
}

/** Encadre un champ, met un astérisque devant son libellé et écrit le message dessous ; tout disparaît à la correction. */
export function markField(el, msg) {
  if (!el) return null;
  const doc = el.ownerDocument;
  ensureStyle(doc);
  el.classList.add('field-bad'); el.setAttribute('aria-invalid', 'true');
  const label = labelOf(el);
  let star = null;
  if (label) { star = doc.createElement('span'); star.className = 'field-star'; star.textContent = '*'; label.prepend(star); }
  const anchor = el.closest('.pw') || el;
  let m = null;
  if (msg) { m = doc.createElement('small'); m.className = 'field-msg'; m.textContent = msg; anchor.after(m); }
  const clear = () => { el.classList.remove('field-bad'); el.removeAttribute('aria-invalid'); m?.remove(); star?.remove(); };
  el.addEventListener('input', clear, { once: true });
  el.addEventListener('change', clear, { once: true });
  return el;
}

/** Retire toutes les marques d'erreur d'un formulaire. */
export function clearMarks(root) {
  if (!root?.querySelectorAll) return;
  root.querySelectorAll('.field-bad').forEach((e) => { e.classList.remove('field-bad'); e.removeAttribute('aria-invalid'); });
  root.querySelectorAll('.field-msg, .field-star').forEach((e) => e.remove());
}

/** Erreur du serveur (code) : le ou les champs concernés du formulaire sont marqués ; le premier est mis en vue. */
export function markError(form, err) {
  if (!form || !err?.code) return null;
  const els = [];
  // Le serveur peut nommer lui-même le champ fautif (details.field) : il passe en premier.
  for (const n of [...(err.details?.field ? [err.details.field] : []), ...fieldsForError(err.code)]) {
    const el = form.querySelector(`[name="${n}"]`) || form.querySelector(`#${String(n).replace(/[^\w-]/g, '')}`);
    if (el && el.offsetParent !== null && !els.includes(el)) els.push(el);
  }
  // Réponses de sécurité : si le message cite une question, seules ses deux réponses sont marquées.
  if (/answer/.test(err.code) && els.length > 2) {
    const sel = [...form.querySelectorAll('select')].find((s) => s.selectedOptions?.[0]?.value && String(err.message).includes(s.selectedOptions[0].text));
    const i = sel ? (sel.name || sel.id).replace(/\D/g, '') : '';
    if (i) els.splice(0, els.length, ...els.filter((e) => (e.name || e.id).endsWith(i)));
  }
  els.forEach((el, k) => markField(el, k === 0 ? err.message : ''));
  if (els[0]) { els[0].scrollIntoView?.({ block: 'center', behavior: 'smooth' }); els[0].focus?.({ preventScroll: true }); }
  return els[0] || null;
}

// Pages : les scripts classiques appellent window.markError / markField / clearMarks.
if (typeof window !== 'undefined') Object.assign(window, { fieldsForError, markField, markError, clearMarks });
