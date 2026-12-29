// Demande de licence : formulaire de /decouvrir, envoyé à l'éditeur (page /licences).
const form = document.querySelector('#askForm');
const msg = document.querySelector('#askMsg');

// « Choisir ce forfait » : le forfait est présélectionné dans le formulaire.
document.addEventListener('click', (e) => {
  const pick = e.target.closest('[data-plan]');
  if (pick && form) form.plan.value = pick.dataset.plan;
});

// « Essayer gratuitement » : le formulaire est prêt à remplir (sans ouvrir le clavier du téléphone).
document.querySelectorAll('[data-try]').forEach((a) => a.addEventListener('click', () => {
  if (form && matchMedia('(pointer:fine)').matches) setTimeout(() => form.cabinet.focus({ preventScroll: true }));
}));

// Politique de protection des données : lue sans quitter le formulaire.
const policy = document.querySelector('#policy');
document.querySelector('#policyOpen')?.addEventListener('click', () => policy.showModal());
policy?.addEventListener('click', (e) => { if (e.target === policy || e.target.closest('[data-close]')) policy.close(); });

const show = (text, ok) => { msg.textContent = text; msg.className = ok ? 'ok' : 'err'; };

form?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  if (!data.cabinet.trim()) return show('Indiquez le nom du cabinet.'), form.cabinet.focus();
  if (!form.email.checkValidity() || !data.email.trim()) return show('Indiquez une adresse e-mail valide.'), form.email.focus();
  if (!/^[+\d][\d\s.-]{6,}$/.test(data.phone.trim())) return show('Indiquez un numéro de téléphone valide.'), form.phone.focus();
  if (!form.consent.checked) return show('Cochez la case d’acceptation de la politique de protection des données.'), form.consent.focus();
  const button = form.querySelector('button[type=submit]');
  button.disabled = true;
  try {
    const res = await fetch('/api/public/license-requests', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'Envoi impossible, réessayez plus tard.');
    form.reset();
    show('Merci ! Votre demande est envoyée. Nous vous contactons pour confirmer le forfait et vous envoyer l’installateur et votre licence.', true);
  } catch (err) {
    show(err.message);
  } finally {
    button.disabled = false;
  }
});
