// Envoi d'e-mails transactionnels (réinitialisation du mot de passe) par l'API HTTP
// de Brevo ou de Resend : Railway bloque le SMTP sortant sur certaines offres.
//   BREVO_API_KEY  ou  RESEND_API_KEY   (clé du service)
//   MAIL_FROM      adresse d'expédition vérifiée chez le service (ex. noreply@mondomaine.tn)
//   MAIL_FROM_NAME nom affiché (défaut : EasyCompta)
//   MAIL_LOG=1     (tests locaux) écrit les e-mails dans la console au lieu de les envoyer
const FROM_NAME = () => process.env.MAIL_FROM_NAME || 'EasyCompta';

export function mailConfigured() {
  return process.env.MAIL_LOG === '1' || Boolean((process.env.BREVO_API_KEY || process.env.RESEND_API_KEY) && process.env.MAIL_FROM);
}

export async function sendMail({ to, subject, html, text }) {
  if (process.env.MAIL_LOG === '1') {
    console.log(`[mail] à ${to} — ${subject}\n${text}`);
    return true;
  }
  if (!mailConfigured()) return false;
  const from = process.env.MAIL_FROM;
  let res;
  if (process.env.BREVO_API_KEY) {
    res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sender: { email: from, name: FROM_NAME() }, to: [{ email: to }], subject, htmlContent: html, textContent: text }),
    });
  } else {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: `${FROM_NAME()} <${from}>`, to: [to], subject, html, text }),
    });
  }
  if (!res.ok) {
    console.error(`[mail] échec de l'envoi (${res.status}) : ${(await res.text()).slice(0, 300)}`);
    return false;
  }
  return true;
}
