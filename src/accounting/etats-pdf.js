import { readFile } from 'node:fs/promises';
import { PDFDocument, StandardFonts, rgb, PageSizes } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { toMillimes, fromMillimes } from './money.js';

const blue = rgb(.09,.21,.56), black = rgb(.07,.08,.10), grey = rgb(.90,.91,.92);
const border = rgb(.22,.24,.28), cyan = rgb(.82,.89,.92), muted = rgb(.26,.30,.35);
const white = rgb(1,1,1), warn = rgb(.62,.22,.06), warnSoft = rgb(1,.95,.86);
const teal = rgb(.36,.83,.77), green = rgb(.03,.42,.29), greenSoft = rgb(.89,.96,.93);
const clean = (v) => String(v ?? '').normalize('NFC').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
export function reportName(name, year) {
  const client = [...clean(name).replace(/[\\/:*?"<>|]/g,'-')].slice(0,80).join('');
  return `ETATS FINANCIERS - ${client || 'Client'} - ${year}.pdf`;
}
function amount(value) {
  if (value == null) return '—';
  const [whole,fraction] = String(value).replace(/^-/, '').split('.');
  const formatted = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ',' + (fraction || '').padEnd(3,'0');
  return Number(value) < 0 ? `(${formatted})` : formatted;
}

export async function financialPdf(d) {
  const pdf = await PDFDocument.create();
  const N = d.year, P = N-1;
  const name = clean(d.company.name), mf = clean(d.company.matricule_fiscal);
  pdf.setTitle(`États financiers - ${name} - ${N}`);
  pdf.setCreator('EasyCompta');
  pdf.setProducer('EasyCompta');
  const normal = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const italic = await pdf.embedFont(StandardFonts.HelveticaOblique);
  const latin = new Set(normal.getCharacterSet());
  pdf.registerFontkit(fontkit);
  const arabic = await pdf.embedFont(await readFile(new URL('../assets/etats/DejaVuSans-Arabic.ttf',import.meta.url)));
  const extra = new Set(arabic.getCharacterSet());
  let page, W, H;
  const M = 28, body = PageSizes.A4[0]-2*M;
  const newPage = (wide = false) => {
    page = pdf.addPage(wide ? [...PageSizes.A4].reverse() : PageSizes.A4);
    W = page.getWidth(); H = page.getHeight();
  };
  const rect = (x,y,width,height,color,stroke = .45) => page.drawRectangle({
    x, y:H-y-height, width, height, color, borderWidth:stroke, borderColor:border,
  });
  function prepare(value, font) {
    const str = clean(value).replace(/−/g,'-');
    if (/\p{Script=Arabic}/u.test(str)) font = arabic;
    const allowed = font === arabic ? extra : latin;
    return { font, str: [...str].map((c) => allowed.has(c.codePointAt(0)) ? c : '?').join('') };
  }
  // Les nombres sont toujours composés sur une seule ligne, sans troncature.
  function text(value,x,y,w,h,{ font=normal, size=9, color=black, align='left', pad=5 }={}) {
    const t = prepare(value,font);
    if (!t.str) return;
    const width = t.font.widthOfTextAtSize(t.str,size);
    const scale = Math.min(1,(w-2*pad)/(width || 1));
    const left = align==='center' ? (w-width*scale)/2 : align==='right' ? w-pad-width*scale : pad;
    page.drawText(t.str,{x:x+left,y:H-y-h/2-size*scale*.34,size:size*scale,font:t.font,color});
  }
  function wrap(value,w,size,font=normal) {
    const t = prepare(value,font);
    const lines = [];
    let line = '';
    for (const word of t.str.split(' ')) {
      const next = line ? line+' '+word : word;
      if (line && t.font.widthOfTextAtSize(next,size)>w) { lines.push(line); line=word; }
      else line=next;
    }
    return [...lines,line];
  }
  function cell(value,x,y,w,h,opts={}) {
    rect(x,y,w,h,opts.bg || white);
    text(value,x,y,w,h,opts);
  }
  const center = (value,y,h,size,font=bold,color=black) => text(value,M,y,W-2*M,h,{font,size,color,align:'center'});
  const row = (values, widths, y, h, options) => {
    let x=M;
    values.forEach((v,i) => { cell(v,x,y,widths[i],h,options(i)); x+=widths[i]; });
  };
  // Exercice non clôturé, montants provisoires : annoncé une seule fois, sur la page de garde.
  // Un écart reste en plus au bas de chaque page : c'est une erreur, pas un état provisoire.
  const gaps = [];
  if (Number(d.bilan.ecart)) gaps.push(`Écart au bilan de ${amount(d.bilan.ecart)} DT`);
  if (Number(d.flux.ecart)) gaps.push(`Écart de trésorerie de ${amount(d.flux.ecart)} DT`);
  const contents = []; // sommaire : titre et numéro de la première page (la page de garde ne compte pas)
  const chapter = (title) => contents.push([title,pdf.getPageCount()]);
  function heading(title,sub) {
    newPage();
    text(name,M,26,body,17,{font:bold,size:11,pad:0});
    text(mf ? `MF  ${mf}` : '',M,44,body,13,{size:9,pad:0});
    center(title,68,24,16,bold,blue);
    center(sub,95,16,10,italic);
    center('Montants en dinars tunisiens à trois décimales',113,13,8.5,italic,muted);
  }

  function cover() {
    page=pdf.getPages()[0]; W=page.getWidth(); H=page.getHeight();
    const left=56, width=W-2*left;
    const at=(value,y,h,options)=>text(value,left,y,width,h,{pad:0,...options});
    page.drawRectangle({x:0,y:H-262,width:W,height:262,color:blue});
    page.drawRectangle({x:0,y:H-268,width:W,height:6,color:teal});
    at('ÉTATS FINANCIERS',70,20,{font:bold,size:15,color:teal});
    at(N,98,72,{font:bold,size:74,color:white});
    at(`Exercice du 1er janvier au 31 décembre ${N}`,196,20,{size:14,color:white});

    let size=24;
    while (size>11 && wrap(name,width,size,bold).length>3) size--;
    let y=306;
    for (const s of wrap(name,width,size,bold)) { at(s,y,size*1.25,{font:bold,size}); y+=size*1.25; }
    y+=4;
    if (mf) { at(`Matricule fiscal : ${mf}`,y,17,{size:12}); y+=18; }
    if (d.company.activity) { at(d.company.activity,y,16,{size:11,color:muted}); y+=17; }

    const notes=[];
    if (d.drafts) notes.push(`${d.drafts} écriture${d.drafts>1?'s':''} encore à vérifier.`);
    notes.push(...gaps.map((s)=>s+'.'));
    const tone = d.closed && !notes.length ? green : warn;
    const provisional = !d.closed || d.drafts;
    y+=18;
    const h=30+15*notes.length;
    page.drawRectangle({x:left,y:H-y-h,width,height:h,color:d.closed && !notes.length ? greenSoft : warnSoft});
    page.drawRectangle({x:left,y:H-y-h,width:4,height:h,color:tone});
    text([d.closed?'Exercice clôturé':'Exercice non clôturé',provisional?'Montants provisoires':''].filter(Boolean).join('  ·  '),left+12,y+5,width-24,20,{pad:0,font:bold,size:12,color:tone});
    notes.forEach((s,i)=>text(s,left+12,y+25+15*i,width-24,15,{pad:0,size:10,color:black}));

    y=H-86-23*contents.length;
    at('SOMMAIRE',y,18,{font:bold,size:10,color:blue});
    y+=22;
    page.drawRectangle({x:left,y:H-y,width,height:1,color:blue});
    for (const [title,no] of contents) {
      at(title,y,23,{size:11});
      at(no,y,23,{font:bold,size:11,align:'right'});
      y+=23;
      page.drawRectangle({x:left,y:H-y,width,height:.5,color:grey});
    }
  }
  newPage(); // page de garde, remplie à la fin (numéros de page du sommaire)

  const statement = (title,first,lines,sub) => {
    heading(title,sub);
    const cols=[body-296,50,123,123];
    const header = {font:bold,size:9,bg:grey,color:blue,align:'center'};
    let y=150;
    cell(first,M,y,cols[0],38,{...header,align:'left'});
    cell('NOTES',M+cols[0],y,50,38,header);
    cell('Exercice',W-M-246,y,246,19,header);
    cell(N,W-M-246,y+19,123,19,header);
    cell(P,W-M-123,y+19,123,19,header);
    y+=38;
    const labels = { net_corp:'Immobilisations corporelles nettes',net_incorp:'Immobilisations incorporelles nettes',
      net_fin:'Immobilisations financières nettes',net_clients:'Créances clients nettes',net_stocks:'Stocks nets' };
    const data = lines.map((l) => {
      const font = l.kind==='line' ? normal : bold;
      const label = wrap(l.label || labels[l.key],cols[0]-14-9*l.level,9,font);
      return { ...l,font,label };
    });
    const extraLines = data.reduce((s,l)=>s+l.label.length-1,0);
    const step = Math.min(25,(H-y-58-10*extraLines)/lines.length);
    for (const l of data) {
      const h=step+(l.label.length-1)*10;
      const bg = l.kind==='grand' || (l.kind==='head' && !l.level) ? grey : white;
      if (l.kind==='head') cell(l.label.join(' '),M,y,body,h,{font:bold,bg,pad:6+9*l.level});
      else {
        row(['',l.note || '',amount(l.amount), amount(l.prev)],cols,y,h,(i)=>({
          bg,font:l.font,size:9,align:i===1?'center':'right', color:i===1?blue:black,
        }));
        l.label.forEach((s,i)=>text(s,M+9*l.level,y+i*10,cols[0]-9*l.level,step,{font:l.font,size:9}));
      }
      y+=h;
    }
    if (!d.with_prev) text(`Aucune donnée comparative pour ${P}.`,M,y+3,body,13,{size:8,color:muted});
  };
  chapter('Bilan');
  statement('BILAN','ACTIFS',d.bilan.actif,`Actifs au 31/12/${N}`);
  statement('BILAN','CAPITAUX PROPRES ET PASSIFS',d.bilan.passif,`Capitaux propres et passifs au 31/12/${N}`);
  chapter('État de résultat');
  statement('ÉTAT DE RÉSULTAT','DÉSIGNATION',d.resultat,`Du 01/01/${N} au 31/12/${N}`);
  chapter('État des flux de trésorerie');
  statement('ÉTAT DES FLUX DE TRÉSORERIE','DÉSIGNATION',d.flux.lines,`Méthode indirecte - Exercice ${N}`);

  // Les notes se prolongent sur autant de pages que nécessaire. Répéter leur
  // titre et leurs colonnes à chaque saut, sans isoler les totaux.
  let y, cash = false;
  const notesPage = () => {
    heading('Notes aux états financiers',cash ? `Flux de trésorerie - ${N}` : `Exercice ${N}`);
    y=144;
    if (cash) {
      center('Soldes débiteurs positifs, soldes créditeurs entre parenthèses. La variation indique l’effet sur la trésorerie.',y,15,8.5,italic);
      y+=22;
    }
  };
  const noteTitle = (nt,continued=false) => {
    cell(`Note N° ${nt.num} - ${nt.title}${continued ? ' (suite)' : ''}`,M,y,body,20,{size:9.5,bg:grey,color:blue,font:bold});
    y+=20;
  };
  const colStyle=(i)=>({font:bold,size:8.5,bg:cyan,align:i===1?'left':'center'});
  chapter('Notes aux états financiers');
  notesPage();
  for (const nt of d.notes.list) {
    if (nt.type==='flow' && !cash) { cash=true; notesPage(); }
    if (nt.type==='cp_var') {
      if (y+158>H-50) notesPage();
      noteTitle(nt);
      const widths=[body-326,96,64,72,94];
      row(['Rubrique','Ouverture','Affectation','Autres / résultat','Clôture'],widths,y,19,colStyle);
      y+=19;
      const [opening,allocation,other,result,end]=d.notes.capitaux;
      const labels={capital:'Capital',reserves:'Réserves',autresCP:'Autres capitaux propres',reportes:'Résultats reportés',resultat:'Résultat',total:'Total'};
      for (const [k,label] of Object.entries(labels)) {
        const change=fromMillimes(toMillimes(other[k])+toMillimes(result[k]));
        row([label,...[opening[k],allocation[k],change,end[k]].map(amount)],widths,y,17,
          (i)=>({font:k==='total'?bold:normal,align:i?'right':'left',size:8.5}));
        y+=17;
      }
      y+=14;
      continue;
    }
    const widths = cash ? [72,body-339,89,89,89] : [76,body-290,107,107];
    const headers = cash ? ['Compte','Libellé',`31/12/${N}`,`01/01/${N}`,'Variation'] : ['Compte','Libellé',N,P];
    const start = (continued=false) => {
      noteTitle(nt,continued);
      row(headers,widths,y,18,colStyle);
      y+=18;
    };
    if (y+118>H-47) notesPage();
    start();
    let cur=0, prev=0;
    for (const sec of nt.sections) {
      const section = () => {
        if (sec.title) { cell(sec.title,M,y,body,16,{size:8,font:italic,bg:grey}); y+=16; }
      };
      if (y+75>H-47) { notesPage(); start(true); }
      section();
      for (const r of sec.rows) {
        const lines=wrap(r.label,widths[1]-12,8.5);
        const h=17+10*(lines.length-1);
        if (y+h+19>H-47) { notesPage(); start(true); section(); }
        row([r.account,'',amount(r.amount),amount(r.prev),...(cash?[amount(r.effect)]:[])],widths,y,h,
          (i)=>({size:8.5,align:i===0?'center':'right'}));
        lines.forEach((s,i)=>text(s,M+widths[0],y+10*i,widths[1],17,{size:8.5}));
        y+=h; cur+=toMillimes(r.amount); prev+=toMillimes(r.prev);
      }
    }
    const totals = [amount(fromMillimes(cur)),amount(cash || d.with_prev ? fromMillimes(prev) : null)];
    if (cash) totals.push(amount(nt.total));
    row(['Total',...totals],[widths[0]+widths[1],...widths.slice(2)],y,19,()=>({font:bold,align:'right',size:9}));
    y+=33;
  }

  chapter('Tableau d’amortissement des immobilisations');
  newPage(true);
  const end=`31/12/${N}`, begin=`31/12/${P}`;
  const widths=[W-2*M-9*64, ...Array(9).fill(64)];
  const labelWidth=widths[0];
  const header={font:bold,bg:grey,size:9,align:'center',pad:2};
  y=42;
  text(name,M,y,W-2*M-150,24,{font:bold,size:14,pad:0});
  text(`Date : ${end}`,W-M-150,y,150,24,{font:bold,size:12,align:'right',pad:0});
  y+=24;
  if (mf) { text(`MF  ${mf}`,M,y,W-2*M,14,{size:10,pad:0}); y+=16; }
  y+=5;
  cell("TABLEAU D'AMORTISSEMENT DES IMMOBILISATIONS",M,y,W-2*M,26,{align:'center',size:12,font:bold});
  y+=26;
  cell('Désignation',M,y,labelWidth,40,header);
  const x=M+labelWidth;
  ['Valeurs brutes','Amortissements','VCN'].forEach((s,i)=>cell(s,x+i*256,y,i===2?64:256,20,header));
  [begin,'Acquisitions','Cessions',end,begin,'Dotations','Régul.',end,end].forEach((s,i)=>{
    cell(s,x+i*64,y+20,64,20,{...header,bg:white,size:8.5});
  });
  y+=40;
  const keys=['brutDebut','acquisitions','cessions','brutFin','amortDebut','dotations','regul','amortFin','vcn'];
  const count=d.depreciation.groups.reduce((s,g)=>s+g.rows.length+2,1);
  const rh=Math.min(23,(H-y-105)/count);
  const assetLine=(label,r,total=false,grand=false)=>{
    row([label,...keys.map((k)=>r[k] ? amount(fromMillimes(r[k])) : '-')],widths,y,rh,(i)=>({
      size:i?8.6:9.5,pad:i?3:5,align:i?'right':'left',font:total?bold:normal,bg:grand?grey:white,
    }));
    y+=rh;
  };
  for (const g of d.depreciation.groups) {
    cell(g.title,M,y,W-2*M,rh,{font:bold,size:10});
    y+=rh;
    for (const r of g.rows) assetLine(r.label,r);
    assetLine('Total des '+g.title.toLowerCase(),g.total,true);
  }
  y+=10;
  assetLine('Total des actifs immobilisés',d.depreciation.total,true,true);
  text('En dinars tunisiens. Immobilisations incorporelles et corporelles hors provisions et immobilisations financières.',M,y+7,W-2*M,14,{size:8.5,color:muted});
  text('Régul. = diminutions des amortissements cumulés. VCN = valeur brute de clôture moins amortissements de clôture.',M,y+21,W-2*M,14,{size:8.5,color:muted});

  cover();
  const pages=pdf.getPages();
  for (let i=1;i<pages.length;i++) {
    page=pages[i]; W=page.getWidth(); H=page.getHeight();
    rect(M,H-39,W-2*M,.5,grey,0);
    text([name,N,...gaps].join('  /  '),M,H-36,W-2*M-82,19,{pad:0,size:8,color:gaps.length?warn:muted});
    text(`Page ${i} / ${pages.length-1}`,W-M-80,H-36,80,19,{pad:0,size:8,font:bold,align:'right'});
  }
  return pdf.save();
}
