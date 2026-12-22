import { Router } from 'express';
import { query } from '../db.js';
import { accessSql, loadCompany, requireAuth, requireCabinet } from '../auth.js';

export const workspaceRouter = Router();

// Chaque résultat appartient au dossier actif. Une recherche ne doit pas exposer
// le journal d'un autre cabinet ni celui d'un utilisateur en accès client.
workspaceRouter.get('/companies/:companyId/search', requireAuth, loadCompany, requireCabinet, async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 90);
  const year = Number(req.query.year);
  if (q.length < 2 || !Number.isInteger(year) || year < 1900 || year > 9998) {
    return res.status(400).json({ error: 'Recherche ou exercice invalide.' });
  }
  const args = [req.company.id, q];
  const [accounts, documents, entries] = await Promise.all([
    query(`SELECT code, label FROM accounts WHERE company_id = $1 AND nature <> 'R'
             AND strpos(lower(code || ' ' || label),lower($2)) > 0 ORDER BY code LIMIT 6`, args),
    query(`SELECT id, COALESCE(nullif(summary,''),original_name) AS label FROM documents
           WHERE company_id = $1 AND strpos(lower(original_name || ' ' || COALESCE(summary,'')), lower($2)) > 0
           ORDER BY created_at DESC LIMIT 6`, args),
    query(`SELECT id, journal, label, piece_ref, to_char(entry_date,'DD/MM/YYYY') AS date
           FROM entries e WHERE company_id = $1 AND entry_date >= $3::date AND entry_date < $4::date
           AND (strpos(lower(concat_ws(' ',journal, label, piece_ref, partner)), lower($2)) > 0
             OR EXISTS (SELECT 1 FROM entry_lines l WHERE l.entry_id = e.id
               AND strpos(lower(concat_ws(' ',l.account,l.label,l.third_party)), lower($2)) > 0))
           ORDER BY entry_date DESC, id DESC LIMIT 6`, [...args, year + '-01-01', (year + 1) + '-01-01']),
  ]);
  res.json({ accounts: accounts.rows, documents: documents.rows, entries: entries.rows });
});

// Les trois indicateurs décrivent les enregistrements du mois. Une déclaration
// validée dans l'application ne prouve pas son dépôt auprès de l'administration.
workspaceRouter.get('/portfolio', requireAuth, async (req, res) => {
  const month = String(req.query.month || '');
  if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'Mois invalide.' });
  if (req.user.kind === 'client') return res.status(403).json({ error: 'Réservé au cabinet.' });
  const access = accessSql('c', '$1');
  const { rows } = await query(`
    WITH allowed AS (SELECT c.id FROM companies c WHERE ${access.where} AND (${access.role}) IN ('staff','owner')),
    activity AS (
      SELECT company_id,
        count(*) FILTER (WHERE journal <> 'BQ')::int AS saisie,
        count(*) FILTER (WHERE journal <> 'BQ' AND status = 'validated')::int AS saisie_ok,
        count(*) FILTER (WHERE journal = 'BQ')::int AS banque,
        count(*) FILTER (WHERE journal = 'BQ' AND status = 'validated')::int AS banque_ok
      FROM entries JOIN allowed a ON a.id = company_id
      WHERE entry_date >= $3::date AND entry_date < $3::date + INTERVAL '1 month'
        AND journal <> 'AN' AND opening IS NULL GROUP BY company_id
    )
    SELECT a.id, t.saisie, t.saisie_ok, t.banque, t.banque_ok, d.status AS declaration
    FROM allowed a LEFT JOIN activity t ON a.id = t.company_id
    LEFT JOIN declarations d ON a.id = d.company_id AND d.month = $2`, [req.user.id, month, month + '-01']);
  res.json({ rows });
});
