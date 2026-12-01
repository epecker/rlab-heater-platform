// "The thermal plant" page: language switch shared with the lab page, plus
// the lab name and contact from the server settings.

import { getLang, setLang } from './i18n.js';

const TITLES = { es: 'Planta térmica calefactora', en: 'Heating thermal plant' };

function apply() {
  const lang = getLang();
  document.documentElement.lang = lang;
  document.title = TITLES[lang];
}

document.getElementById('lang-btn').addEventListener('click', () => {
  setLang(getLang() === 'es' ? 'en' : 'es');
  apply();
});
apply();

fetch('/api/config', { cache: 'no-store' })
  .then((r) => (r.ok ? r.json() : null))
  .then((cfg) => {
    if (!cfg) return;
    if (cfg.labName) document.getElementById('lab-name').textContent = cfg.labName;
    const c = cfg.contact;
    if (c && (c.name || c.email)) {
      const label = getLang() === 'es' ? 'Contacto' : 'Contact';
      document.getElementById('footer').textContent = `${label}: ${[c.name, c.email].filter(Boolean).join(', ')}`;
    }
  })
  .catch(() => {});
