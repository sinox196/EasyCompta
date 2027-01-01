// Le contrat d'échange est une liste blanche. Aucun id local d'utilisateur,
// de société, de pièce ou de ligne n'est repris sur le poste destinataire.
import { isDeepStrictEqual as equal } from 'node:util';
import { isSheet } from '../ai/sheet.js';
import { uuid } from './transport.js';

const profile = 'name,matricule_fiscal,address,activity,sales_type,plan_version';
const plan = 'code,label,nature,sens,auxiliary';
const doc = 'source,type_hint,doc_type,status,original_name,page_count,error,warnings,extracted,summary,created_at,file_hash,allow_duplicate,bank_account';
const entry = 'ec_id,journal,entry_date,piece_ref,label,partner,partner_scope,status,opening,validated_at,agent_note,agent_suggestions,decl_month,mvt,created_at';
const line = 'line_no,account,account_label,label,third_party,debit,credit,lettrage';
const decl = 'month,status,overrides,checks,snapshot,validated_at,updated_at';
const assets = 'label,account,acquisition_date,value,rate';
const json = new Set(['warnings','extracted','agent_suggestions','checks','overrides','config','snapshot']);
const terminal = ['review','done','duplicate','error'];
export const masterOnly = item => ['profile','assets','tax'].includes(item);
export const frozen = body => body?.entries?.some(e => e.status === 'validated');
export function check(ok, message = 'Données Local Sync invalides.') {
  if (!ok) throw Object.assign(new Error(message), { sync: true });
}
const values = (cols, obj) => cols.split(',').map(k => json.has(k) && obj[k] != null ? JSON.stringify(obj[k]) : obj[k]);
async function insert(q, table, cols, data, extra, returning = '') {
  const args = [...Object.values(extra),...values(cols, data)];
  return (await q(`INSERT INTO ${table} (${Object.keys(extra).join(',')},${cols})
    VALUES (${args.map((_,i) => '$'+(i+1)).join(',')}) ${returning}`, args))[0];
}
async function update(q, table, cols, data, id) {
  await q(`UPDATE ${table} SET ${cols.split(',').map((k,i) => k+'=$'+(i+2)).join(',')} WHERE id=$1`,
    [id,...values(cols,data)]);
}

export async function read(q, cid, item) {
  if (item === 'profile') return (await q(`SELECT ${profile} FROM companies WHERE id=$1`,[cid]))[0];
  if (item === 'plan') return q(`SELECT ${plan} FROM accounts WHERE company_id=$1 ORDER BY code`,[cid]);
  if (item === 'tax') return {
    declarations: await q(`SELECT ${decl} FROM declarations WHERE company_id=$1 ORDER BY month`,[cid]),
    mappings: await q('SELECT rubrique,config FROM declaration_mappings WHERE company_id=$1 ORDER BY rubrique',[cid]),
    years: await q('SELECT year,closed_at FROM closed_years WHERE company_id=$1 ORDER BY year',[cid])
  };
  if (item === 'assets') return q(`SELECT i.label,i.account,to_char(i.acquisition_date,'YYYY-MM-DD') AS acquisition_date,
    i.value::text,i.rate::text,d.ec_id AS document,e.ec_id AS entry,l.line_no
    FROM immobilisations i LEFT JOIN documents d ON d.id=i.document_id
    LEFT JOIN entry_lines l ON l.id=i.entry_line_id LEFT JOIN entries e ON e.id=l.entry_id
    WHERE i.company_id=$1 ORDER BY i.id`,[cid]);
  const unit = { entries: [] };
  let id = item.slice(2);
  const linked = item.startsWith('d:');
  if (linked) {
    const row = (await q(`SELECT id,${doc} FROM documents WHERE company_id=$1 AND ec_id=$2`,[cid,id]))[0];
    if (!row) return null;
    if (!terminal.includes(row.status)) return undefined; // travail IA local en cours
    id = row.id;
    delete row.id;
    unit.document = row;
    unit.pages = (await q('SELECT page_no,mime,data FROM document_pages WHERE document_id=$1 ORDER BY page_no',[id]))
      .map(p => ({ ...p, data: Buffer.from(p.data).toString('base64') }));
  }
  const rows = await q(`SELECT id,${entry.replace('entry_date',"to_char(entry_date,'YYYY-MM-DD') AS entry_date")}
    FROM entries WHERE company_id=$1 AND ${linked ? 'document_id=$2' : 'document_id IS NULL AND ec_id=$2'} ORDER BY ec_id`,[cid,id]);
  for (const {id: eid,...data} of rows) {
    const lines = await q(`SELECT ${line.replace('debit,credit','debit::text,credit::text')} FROM entry_lines WHERE entry_id=$1 ORDER BY line_no,id`,[eid]);
    unit.entries.push({ ...data, lines });
  }
  return !linked && !rows.length ? null : unit;
}

export async function apply(q, cid, user, item, body, previous) {
  const company = { company_id: cid };
  if (item === 'profile') return update(q,'companies',body.address == null ? profile.replace('address,','') : profile,body,cid);
  if (item === 'plan') {
    await q('DELETE FROM accounts WHERE company_id=$1',[cid]);
    await q(`INSERT INTO accounts (company_id,${plan}) SELECT $1,${plan} FROM jsonb_to_recordset($2::jsonb)
      AS a(code text,label text,nature text,sens text,auxiliary boolean)`,[cid,JSON.stringify(body)]);
    return;
  }
  if (item === 'tax') {
    for (const table of ['closed_years','declarations','declaration_mappings']) await q(`DELETE FROM ${table} WHERE company_id=$1`,[cid]);
    for (const row of body.declarations) await insert(q,'declarations',decl,row,company);
    for (const row of body.mappings) await insert(q,'declaration_mappings','rubrique,config',row,company);
    for (const row of body.years) await insert(q,'closed_years','year,closed_at',row,company);
    return;
  }
  if (item === 'assets') {
    await q('DELETE FROM immobilisations WHERE company_id=$1',[cid]);
    for (const a of body) {
      const d = (await q('SELECT id FROM documents WHERE company_id=$1 AND ec_id=$2',[cid,a.document]))[0];
      const l = (await q(`SELECT l.id FROM entry_lines l JOIN entries e ON l.entry_id=e.id
        WHERE e.company_id=$1 AND e.ec_id=$2 AND l.line_no=$3 LIMIT 1`,[cid,a.entry,a.line_no]))[0];
      await insert(q,'immobilisations',assets,a,{ ...company, document_id:d?.id ?? null, entry_line_id:l?.id ?? null });
    }
    return;
  }
  const linked = item.startsWith('d:');
  const id = item.slice(2);
  check(uuid(id) && (linked || item.startsWith('e:')));
  let did = null;
  if (linked) {
    const existing = (await q('SELECT id,status FROM documents WHERE company_id=$1 AND ec_id=$2',[cid,id]))[0];
    check(!existing || terminal.includes(existing.status),'Pièce en cours de traitement sur ce poste.');
    if (!body) return q('DELETE FROM documents WHERE company_id=$1 AND ec_id=$2',[cid,id]);
    check(terminal.includes(body.document.status));
    if (existing) {
      did = existing.id;
      await update(q,'documents',doc,body.document,did);
      await q('DELETE FROM document_pages WHERE document_id=$1',[did]);
    } else {
      did = (await insert(q,'documents',doc,body.document,{ ...company,user_id:user,ec_id:id },'RETURNING id')).id;
    }
    for (const page of body.pages) {
      check(isSheet(page.mime) || ['image/jpeg','image/png','image/webp','image/gif','application/pdf'].includes(page.mime));
      await q('INSERT INTO document_pages(document_id,page_no,mime,data) VALUES ($1,$2,$3,$4)',
        [did,page.page_no,page.mime,Buffer.from(page.data,'base64')]);
    }
  } else if (body) check(body.entries.length === 1 && body.entries[0].ec_id === id);
  const entries = body?.entries ?? [];
  const existing = await q(`SELECT id,ec_id FROM entries WHERE company_id=$1 AND
    ${linked ? 'document_id=$2' : 'document_id IS NULL AND ec_id=$2'}`,[cid,linked ? did : id]);
  for (const row of existing) {
    if (!entries.some(e => e.ec_id === row.ec_id)) await q('DELETE FROM entries WHERE id=$1',[row.id]);
  }
  for (const e of entries) {
    check(uuid(e.ec_id) && ['draft','validated'].includes(e.status) && Array.isArray(e.lines));
    const prior = previous?.entries?.find(a => a.ec_id === e.ec_id);
    if (equal(prior,e)) continue;
    const found = existing.find(a => a.ec_id === e.ec_id);
    let eid;
    if (found) {
      eid = found.id;
      await update(q,'entries',entry,e,eid);
      await q('UPDATE entries SET validated_by=NULL WHERE id=$1',[eid]);
      await q('DELETE FROM entry_lines WHERE entry_id=$1',[eid]);
    } else {
      eid = (await insert(q,'entries',entry,e,{ ...company,document_id:did },'RETURNING id')).id;
    }
    for (const l of e.lines) {
      check([l.debit,l.credit].every(v => typeof v === 'string' && /^-?\d{1,12}(\.\d{1,3})?$/.test(v)));
      await insert(q,'entry_lines',line,l,{ entry_id:eid });
    }
  }
}
