/* Pay243 — thème du wallet connecté : Blanc, Noir ou Panda (le noir et le blanc cousus ensemble).
   Chargé dans le <head> SANS defer (app, réglages, messages) : le thème est posé avant le premier rendu, sans flash.
   Mémorisé sur l'appareil ; au premier lancement, il suit le réglage clair / sombre du téléphone.
   Chaque élément .theme-seg de la page devient un sélecteur à trois positions. */
(() => {
  const KEY = 'pay243_theme';
  const THEMES = ['blanc', 'panda', 'noir'];
  const LABEL = { blanc: 'Blanc', panda: 'Panda', noir: 'Noir' };
  // couleur de la barre du navigateur (Android) : le chrome du thème
  const BAR = { blanc: '#f7f4ec', panda: '#0d0c0a', noir: '#0d0c0a' };
  const root = document.documentElement;
  const saved = () => { try { const t = localStorage.getItem(KEY); return THEMES.includes(t) ? t : null; } catch { return null; } };
  const phone = () => (matchMedia('(prefers-color-scheme: dark)').matches ? 'noir' : 'blanc');
  const current = () => root.dataset.theme;

  function paint(t) {
    root.dataset.theme = t;
    let m = document.querySelector('meta[name="theme-color"]');
    if (!m) { m = document.createElement('meta'); m.name = 'theme-color'; document.head.appendChild(m); }
    m.content = BAR[t];
    document.querySelectorAll('.theme-seg [data-theme-pick]').forEach((b) => {
      const on = b.dataset.themePick === t;
      b.setAttribute('aria-checked', on); b.tabIndex = on ? 0 : -1;
    });
  }
  paint(saved() || phone());
  // tant que l'utilisateur n'a rien choisi, l'app suit le téléphone en direct
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { if (!saved()) paint(phone()); });

  /** Changement de thème : le nouveau se révèle en cercle depuis le bouton touché (figé si mouvement réduit). */
  function choose(t, from) {
    if (t === current()) return;
    try { localStorage.setItem(KEY, t); } catch { /* stockage indisponible : le choix vaut pour cette visite */ }
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (still || !document.startViewTransition) return paint(t);
    const r = from?.getBoundingClientRect();
    const x = r ? r.left + r.width / 2 : innerWidth / 2, y = r ? r.top + r.height / 2 : 0;
    const end = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    root.classList.add('theme-turn');
    const vt = document.startViewTransition(() => paint(t));
    vt.ready.then(() => root.animate(
      { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${end}px at ${x}px ${y}px)`] },
      { duration: 560, easing: 'cubic-bezier(.16, 1, .3, 1)', pseudoElement: '::view-transition-new(root)' },
    )).catch(() => {});
    vt.finished.finally(() => root.classList.remove('theme-turn'));
  }

  function mount(seg) {
    if (seg.dataset.ready) return;
    seg.dataset.ready = '1';
    seg.setAttribute('role', 'radiogroup');
    if (!seg.hasAttribute('aria-label')) seg.setAttribute('aria-label', 'Thème de l\'app');
    seg.innerHTML = THEMES.map((t) => `<button type="button" role="radio" data-theme-pick="${t}"><i class="sw sw-${t}" aria-hidden="true"></i><span>${LABEL[t]}</span></button>`).join('');
    seg.addEventListener('click', (e) => { const b = e.target.closest('[data-theme-pick]'); if (b) choose(b.dataset.themePick, b); });
    // clavier : flèches entre les trois positions (groupe radio)
    seg.addEventListener('keydown', (e) => {
      const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!d) return;
      e.preventDefault();
      const t = THEMES[(THEMES.indexOf(current()) + d + THEMES.length) % THEMES.length];
      const b = seg.querySelector(`[data-theme-pick="${t}"]`);
      choose(t, b); b.focus();
    });
    paint(current());
  }
  const mountAll = () => document.querySelectorAll('.theme-seg').forEach(mount);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountAll); else mountAll();
  window.Pay243Theme = { choose, mountAll, get: current };
})();
