// 給率計算・報酬シミュレーションの計算部分（画面とは独立。売上記録は読むだけ）
(function (root) {
  'use strict';
  const f50 = n => Math.floor(n / 50) * 50;           // 今のアプリと同じ50円未満切り捨て
  const ymKey = d => String(d).slice(0, 7);             // '2026-11'
  const norm = s => String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, '').trim();
  // ひらがな・カタカナの違いを無視して比べる（台帳との照合の候補表示用）
  const kanaKey = s => norm(s).replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60)).toLowerCase();

  // ── 複数担当の候補（同じ店舗・日・お客様・金額で2件以上） ──
  function groupKey(r) { return [r.store_id, r.date, norm(r.guest), Number(r.amount)].join('|'); }
  function findSplitCandidates(records) {
    const g = new Map();
    for (const r of records) { if (r.deleted_at) continue; const k = groupKey(r); if (!g.has(k)) g.set(k, []); g.get(k).push(r); }
    const out = [];
    for (const [k, rs] of g) {
      if (rs.length < 2) continue;
      const a = Number(rs[0].amount), n = rs.length;
      out.push({ key: k, store_id: rs[0].store_id, date: rs[0].date, guest: rs[0].guest, amount: a, n, records: rs,
        // 目安：金額に端数があり、人数倍すると端数が消える → 分割済みの可能性が高い（確定はしない）
        hint: (a % 100 !== 0 && (a * n) % 100 === 0) ? 'likely_presplit' : 'unknown' });
    }
    return out;
  }

  // 記録1件ごとの「個人売上」と「本来ルールのバック」
  function recordShares(records, reviews, unreviewedDefault) {
    const rev = new Map((reviews || []).map(v => [[v.store_id, v.date, norm(v.guest), Number(v.amount)].join('|'), v.decision]));
    const cands = new Map(findSplitCandidates(records).map(c => [c.key, c]));
    const out = [];
    for (const r of records) {
      if (r.deleted_at) continue;
      const k = groupKey(r), c = cands.get(k);
      let decision = 'single', provisional = false, n = 1;
      if (c) { n = c.n; decision = rev.get(k); if (!decision) { decision = unreviewedDefault || 'presplit'; provisional = true; } }
      const divisor = decision === 'full' ? n : 1;
      const personal = Number(r.amount) / divisor;
      const dc = r.dohan ? Math.max(1, Number(r.dohan_count) || 1) : 0;
      const ruleBack = f50(Math.max(0, personal * 0.9 - 3000 * dc) * (Number(r.rate) / 100));
      out.push({ r, key: k, n, decision, provisional, personal, sales90: personal * 0.9, paidBack: Number(r.back) || 0, ruleBack,
        // 店舗総売上：全額を全員が登録した会計は1回だけ数える（先頭の1件だけに金額を持たせる）
        storeSales: (decision === 'full' && c && c.records[0] !== r) ? 0 : Number(r.amount) });
    }
    return out;
  }

  // ── キャスト台帳との照合 ──
  function buildCastIndex(casts) {
    const idx = new Map();
    for (const c of casts) for (const nm of [c.name, ...(c.aliases || [])]) idx.set(c.store_id + '|' + norm(nm), c);
    return idx;
  }
  function matchCast(idx, store_id, name) { return idx.get(store_id + '|' + norm(name)) || null; }
  function suggestCast(casts, store_id, name) {
    const k = kanaKey(name);
    return casts.filter(c => c.store_id === store_id && [c.name, ...(c.aliases || [])].some(x => kanaKey(x) === k));
  }

  // ── ランク判定 ──
  function floorDec(x, d) { const m = Math.pow(10, d == null ? 2 : d); return Math.floor(x * m + 1e-9) / m; }
  function rankFor(ratePct, s) {
    const v = floorDec(ratePct, s.rank_floor_decimals);
    for (const k of s.ranks) if (k.max == null || v < k.max) return k;
    return s.ranks[s.ranks.length - 1];
  }
  function contributionAdd(score, s) {
    if (score == null) return { grade: null, add: 0 };
    const list = [...s.contribution_adds].sort((a, b) => b.min - a.min);
    for (const c of list) if (score >= c.min) return { grade: c.grade, add: c.add };
    return { grade: null, add: 0 };
  }
  const clamp = (v, lo, hi) => Math.min(hi == null ? v : hi, Math.max(lo == null ? v : lo, v));

  // 入店日から「査定対象か」を判定（月の途中入店はその月は対象外。1日入店は対象）
  function isAssessable(joinDate, ym) {
    if (!joinDate) return true;
    const first = ym + '-01';
    return String(joinDate) <= first;
  }

  // ── 1か月分のシミュレーション ──
  // opts: { ym:'2026-11', records, casts, monthly, otherItems, reviews, settings, scores(castId→点数), stores }
  function simulateMonth(o) {
    const s = o.settings;
    const shares = recordShares(o.records.filter(r => ymKey(r.date) === o.ym), o.reviews, s.unreviewed_split);
    const idx = buildCastIndex(o.casts);
    const includeItem = new Map((o.otherItems || []).map(i => [i.name, !!i.include_in_rate]));
    const per = new Map();       // castId or 'unmatched|store|name'
    const unmatched = new Map();
    const storeAgg = new Map();
    for (const sh of shares) {
      const r = sh.r; const c = matchCast(idx, r.store_id, r.staff);
      const st = storeAgg.get(r.store_id) || { store_id: r.store_id, storeSales: 0, provisional: false };
      st.storeSales += sh.storeSales; st.provisional = st.provisional || sh.provisional; storeAgg.set(r.store_id, st);
      if (!c) { const k = r.store_id + '|' + r.staff; const u = unmatched.get(k) || { store_id: r.store_id, name: r.staff, count: 0 }; u.count++; unmatched.set(k, u); continue; }
      const p = per.get(c.id) || { cast: c, sales: 0, sales90: 0, paidBack: 0, ruleBack: 0, visits: 0, dohan: 0, provisional: false };
      p.sales += sh.personal; p.sales90 += sh.sales90; p.paidBack += sh.paidBack; p.ruleBack += sh.ruleBack; p.visits++;
      if (r.dohan) p.dohan++; p.provisional = p.provisional || sh.provisional; per.set(c.id, p);
    }
    // 売上が無くても勤務データがあるキャストも対象にする
    for (const m of o.monthly) if (ymKey(m.ym) === o.ym && !per.has(m.cast_id)) {
      const c = o.casts.find(x => x.id === m.cast_id); if (c) per.set(c.id, { cast: c, sales: 0, sales90: 0, paidBack: 0, ruleBack: 0, visits: 0, dohan: 0, provisional: false });
    }
    const rows = [];
    for (const p of per.values()) {
      const c = p.cast; const m = o.monthly.find(x => x.cast_id === c.id && ymKey(x.ym) === o.ym) || null;
      const row = { cast: c, store_id: c.store_id, ym: o.ym, sales: p.sales, sales90: p.sales90, visits: p.visits, dohan: p.dohan,
        paidBack: p.paidBack, ruleBack: p.ruleBack, back: s.back_basis === 'rule' ? p.ruleBack : p.paidBack,
        provisional: p.provisional, hours: m ? m.hours : null, days: m ? m.days : null, curWage: m ? m.wage : null,
        otherAll: 0, otherIncluded: 0, missing: [], status: 'ok' };
      if (m) for (const [k, v] of Object.entries(m.other || {})) { const a = Number(v) || 0; row.otherAll += a; if (includeItem.get(k) !== false) row.otherIncluded += a; }
      if (!m || m.hours == null) row.missing.push('勤務時間');
      if (!m || m.wage == null) row.missing.push('時給');
      row.assessable = isAssessable(c.join_date, o.ym);
      if (row.missing.length) { row.status = 'undetermined'; rows.push(row); continue; }
      // A：現行
      row.totalA = row.curWage * row.hours + row.back + row.otherAll;
      // 査定用給率（基準時給は全員一律）
      if (!row.assessable) {
        row.status = 'not_assessed'; row.assessRate = null; row.rank = null;
        row.wageB = row.curWage; row.wageC = row.curWage; row.contrib = { grade: null, add: 0 }; row.wageB_noG = row.wageB_G = row.wageC_noG = row.wageC_G = row.curWage; row.oldContract = c.contract_type === '旧契約';
      } else {
        if (row.sales90 > 0) {
          row.assessRate = (s.base_wage * row.hours + (s.include_back ? row.back : 0) + row.otherIncluded) / row.sales90 * 100;
          row.rank = rankFor(row.assessRate, s);
        } else { row.assessRate = null; row.rank = s.ranks[s.ranks.length - 1]; row.rateNote = '給率算定不可（売上0円）・暫定F'; }
        const baseW = clamp(row.rank.wage, s.min_wage, s.max_wage);
        // 店舗貢献度：評価機能ができるまでは「仮評価」。パターン：none（加算なし）／fixed（全員同じ点）／percast（キャストごと）
        const mode = o.contribMode || 'fixed';
        let score = null;
        if (mode === 'fixed') score = (o.fixedScore != null ? o.fixedScore : s.assumed_score);
        else if (mode === 'percast') score = (o.scores && o.scores[c.id] != null) ? o.scores[c.id] : null;
        row.score = score; row.scoreAssumed = true; row.contribMode = mode;
        row.contrib = mode === 'none' ? { grade: null, add: 0 } : contributionAdd(score, s);
        const isOld = c.contract_type === '旧契約'; row.oldContract = isOld;
        const withG = (w) => (isOld ? Math.max(w, row.curWage) : w);
        const bNo = baseW, cNo = clamp(baseW + row.contrib.add, s.min_wage, s.max_wage_with_contribution);
        row.wageB_noG = bNo; row.wageC_noG = cNo; row.wageB_G = withG(bNo); row.wageC_G = withG(cNo);
        const useG = isOld && (o.guarantee != null ? o.guarantee : s.guarantee_old_contract);
        row.guaranteed = useG && row.wageC_G > cNo;
        row.wageB = useG ? row.wageB_G : bNo;
        row.wageC = useG ? row.wageC_G : cNo;
      }
      row.totalB = row.wageB * row.hours + row.back + row.otherAll;
      row.totalC = row.wageC * row.hours + row.back + row.otherAll;
      row.totalC_G = row.wageC_G * row.hours + row.back + row.otherAll;      // 旧契約者の時給を保証した場合
      row.totalC_noG = row.wageC_noG * row.hours + row.back + row.otherAll;  // 保証しない場合
      row.realRateA = row.sales90 > 0 ? row.totalA / row.sales90 * 100 : null;
      row.realRateC = row.sales90 > 0 ? row.totalC / row.sales90 * 100 : null;
      row.diffB = row.totalB - row.totalA; row.diffC = row.totalC - row.totalA;
      row.diffRateC = row.totalA > 0 ? row.diffC / row.totalA * 100 : null;
      rows.push(row);
    }
    // 店舗別・全体
    const stores = [];
    const sum = (arr, f) => arr.reduce((a, x) => a + (f(x) || 0), 0);
    const mk = (store_id, rs, storeSales, provisional) => {
      const ok = rs.filter(x => x.status === 'ok' || x.status === 'not_assessed');
      const A = sum(ok, x => x.totalA), B = sum(ok, x => x.totalB), C = sum(ok, x => x.totalC);
      const CG = sum(ok, x => x.totalC_G), CN = sum(ok, x => x.totalC_noG);
      return { store_id, storeSales, provisional, casts: rs.length, counted: ok.length, undetermined: rs.length - ok.length,
        totalC_G: CG, totalC_noG: CN, diffC_G: CG - A, diffC_noG: CN - A, oldContract: ok.filter(x => x.oldContract).length,
        totalA: A, totalB: B, totalC: C, diffB: B - A, diffC: C - A, annualB: (B - A) * 12, annualC: (C - A) * 12,
        up: ok.filter(x => x.wageC > x.curWage).length, down: ok.filter(x => x.wageC < x.curWage).length, same: ok.filter(x => x.wageC === x.curWage).length,
        payRatioA: storeSales > 0 ? A / storeSales * 100 : null, payRatioC: storeSales > 0 ? C / storeSales * 100 : null,
        profitImpactC: -(C - A) };
    };
    for (const st of storeAgg.values()) stores.push(mk(st.store_id, rows.filter(x => x.store_id === st.store_id), st.storeSales, st.provisional));
    for (const r of rows) if (!storeAgg.has(r.store_id)) { storeAgg.set(r.store_id, {}); stores.push(mk(r.store_id, rows.filter(x => x.store_id === r.store_id), 0, false)); }
    const all = mk('all', rows, sum(stores, x => x.storeSales), stores.some(x => x.provisional));
    return { ym: o.ym, rows, stores, all, unmatched: [...unmatched.values()] };
  }

  // ── 取り込み（Excel・貼り付け・CSV）の行を確認する ──
  const COLS = { '対象年月': 'ym', '店舗名': 'store', 'キャスト名': 'name', '勤務時間': 'hours', '出勤日数': 'days', '時給（円）': 'wage', '時給': 'wage',
    '契約区分': 'contract_type', '入店日': 'join_date', '備考': 'note' };
  function parseYm(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number' && v > 20000 && v < 80000) { const d = new Date(Math.round((v - 25569) * 864e5)); return d.toISOString().slice(0, 7); }
    const m = String(v).normalize('NFKC').match(/(\d{4})\s*[-\/年.]\s*(\d{1,2})/);
    return m ? m[1] + '-' + String(m[2]).padStart(2, '0') : null;
  }
  function parseDate(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 864e5)).toISOString().slice(0, 10);
    const m = String(v).normalize('NFKC').match(/(\d{4})\s*[-\/年.]\s*(\d{1,2})\s*[-\/月.]\s*(\d{1,2})/);
    return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : 'invalid';
  }
  function parseNum(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return v;
    const s = String(v).normalize('NFKC').replace(/[,円\s]/g, '');
    const hm = s.match(/^(\d+):(\d{1,2})$/); if (hm) return Number(hm[1]) + Number(hm[2]) / 60;
    return s === '' ? null : (isFinite(Number(s)) ? Number(s) : NaN);
  }
  // rows: 2次元配列（1行目が見出し）。stores:[{id,name}], casts, existing monthly
  function checkImport(table, ctx) {
    const head = (table[0] || []).map(h => String(h == null ? '' : h).normalize('NFKC').trim());
    const map = []; const otherCols = [];
    head.forEach((h, i) => {
      const hh = h.replace(/\(/g, '（').replace(/\)/g, '）');
      if (COLS[hh]) map[i] = COLS[hh];
      else { const m = hh.match(/^その他報酬（(.+)）$/); if (m) { map[i] = 'other'; otherCols[i] = m[1].trim(); } }
    });
    const problems = [];
    if (!map.includes('ym') || !map.includes('store') || !map.includes('name')) problems.push('見出しに「対象年月」「店舗名」「キャスト名」が必要です');
    const idx = buildCastIndex(ctx.casts);
    const out = []; const seen = new Map();
    for (let li = 1; li < table.length; li++) {
      const line = table[li] || []; if (line.every(v => v == null || String(v).trim() === '')) continue;
      const row = { line: li + 1, other: {}, errors: [], warnings: [] };
      line.forEach((v, i) => { const k = map[i]; if (!k) return; if (k === 'other') { const n = parseNum(v); if (n != null) row.other[otherCols[i]] = n; } else row[k] = v; });
      row.ym = parseYm(row.ym); if (!row.ym) row.errors.push('対象年月がありません');
      const st = ctx.stores.find(x => norm(x.name) === norm(row.store)); row.store_id = st ? st.id : null;
      if (!row.store_id) row.errors.push('店舗名が違います');
      row.name = row.name == null ? '' : String(row.name).trim(); if (!row.name) row.errors.push('キャスト名がありません');
      for (const k of ['hours', 'days', 'wage']) { const n = parseNum(row[k]); row[k] = n; if (Number.isNaN(n)) { row.errors.push((k === 'hours' ? '勤務時間' : k === 'days' ? '出勤日数' : '時給') + 'が数字ではありません'); row[k] = null; } }
      if (row.hours != null && (row.hours < 0 || row.hours > 400)) row.errors.push('勤務時間が0〜400の範囲外です');
      if (row.days != null && (row.days < 0 || row.days > 31 || !Number.isInteger(row.days))) row.errors.push('出勤日数が0〜31の整数ではありません');
      if (row.hours == null) row.warnings.push('勤務時間が空欄（未入力として扱います）');
      if (row.wage == null) row.warnings.push('時給が空欄（未入力として扱います）');
      for (const [k, v] of Object.entries(row.other)) { if (Number.isNaN(v)) { row.errors.push(`その他報酬（${k}）が数字ではありません`); delete row.other[k]; } else if (!(ctx.otherItems || []).some(i => i.name === k)) row.warnings.push(`その他報酬の項目「${k}」が未登録です（取り込み時に追加します）`); }
      if (row.contract_type != null && row.contract_type !== '' && !['新契約', '旧契約'].includes(String(row.contract_type).trim())) row.errors.push('契約区分は「新契約」か「旧契約」です');
      if (row.join_date != null && row.join_date !== '') { row.join_date = parseDate(row.join_date); if (row.join_date === 'invalid') { row.errors.push('入店日の形が違います'); row.join_date = null; } } else row.join_date = null;
      if (row.store_id && row.name) {
        const c = matchCast(idx, row.store_id, row.name); row.cast_id = c ? c.id : null;
        if (!c) { row.suggest = suggestCast(ctx.casts, row.store_id, row.name); row.warnings.push(row.suggest.length ? `台帳に無い名前です（候補：${row.suggest.map(x => x.name).join('、')}）` : '台帳に無い名前です（新しいキャストとして追加します）'); }
        const dk = row.store_id + '|' + norm(c ? c.id : row.name) + '|' + row.ym;
        if (seen.has(dk)) { row.errors.push(`${seen.get(dk)}行目と重複しています`); } else seen.set(dk, row.line);
        if (c && row.ym) { const ex = (ctx.monthly || []).find(m => m.cast_id === c.id && ymKey(m.ym) === row.ym); if (ex) { row.existing = ex; row.warnings.push('登録済みの月です（上書きするか選べます）'); } }
      }
      out.push(row);
    }
    return { problems, rows: out, otherCols: otherCols.filter(Boolean) };
  }

  // 貼り付け・CSVの文字列を2次元配列に（タブ区切り・カンマ区切り。引用符に対応）
  function parseDelimited(text) {
    text = String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    const first = text.split('\n')[0] || ''; const sep = first.includes('\t') ? '\t' : ',';
    const rows = []; let row = [], cur = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
      else if (ch === '"' && cur === '') q = true;
      else if (ch === sep) { row.push(cur); cur = ''; }
      else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
      else cur += ch;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows;
  }

  // ── xlsx を読む（外部ライブラリを使わない。zipを展開してシートのXMLを読む） ──
  async function readXlsx(buf, preferSheet) {
    const u8 = new Uint8Array(buf), dv = new DataView(buf);
    let eocd = -1; for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('Excelファイル（xlsx）ではありません');
    const cnt = dv.getUint16(eocd + 10, true); let p = dv.getUint32(eocd + 16, true);
    const files = {};
    for (let k = 0; k < cnt; k++) {
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), lho = dv.getUint32(p + 42, true);
      const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nlen));
      files[name] = { method, csize, lho }; p += 46 + nlen + elen + clen;
    }
    async function get(name) {
      const f = files[name]; if (!f) return null;
      const l = f.lho, start = l + 30 + dv.getUint16(l + 26, true) + dv.getUint16(l + 28, true);
      const data = u8.subarray(start, start + f.csize);
      if (f.method === 0) return new TextDecoder().decode(data);
      const ds = new DecompressionStream('deflate-raw');
      const out = await new Response(new Blob([data]).stream().pipeThrough(ds)).arrayBuffer();
      return new TextDecoder().decode(out);
    }
    const P = s => new DOMParser().parseFromString(s, 'application/xml');
    const ss = []; const sst = await get('xl/sharedStrings.xml');
    if (sst) for (const si of P(sst).getElementsByTagName('si')) ss.push([...si.getElementsByTagName('t')].map(t => t.textContent).join(''));
    const wb = P(await get('xl/workbook.xml')); const rels = P(await get('xl/_rels/workbook.xml.rels'));
    const relMap = {}; for (const r of rels.getElementsByTagName('Relationship')) relMap[r.getAttribute('Id')] = r.getAttribute('Target');
    const sheets = [...wb.getElementsByTagName('sheet')].map(s => ({ name: s.getAttribute('name'), target: relMap[s.getAttribute('r:id') || s.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id')] }));
    const readSheet = async (sh) => {
      const t = sh.target.replace(/^\//, ''); const path = t.startsWith('xl/') ? t : 'xl/' + t;
      const doc = P(await get(path)); const table = [];
      for (const row of doc.getElementsByTagName('row')) {
        const ri = Number(row.getAttribute('r')) - 1; const arr = table[ri] = table[ri] || [];
        for (const c of row.getElementsByTagName('c')) {
          const ref = c.getAttribute('r'); let col = 0; for (const ch of ref.replace(/\d+/g, '')) col = col * 26 + (ch.charCodeAt(0) - 64); col--;
          const t = c.getAttribute('t'); const v = c.getElementsByTagName('v')[0]; let val = null;
          if (t === 's') val = v ? ss[Number(v.textContent)] : null;
          else if (t === 'inlineStr') val = [...c.getElementsByTagName('t')].map(x => x.textContent).join('');
          else if (t === 'str') val = v ? v.textContent : null;
          else if (t === 'b') val = v ? v.textContent === '1' : null;
          else if (v) val = Number(v.textContent);
          arr[col] = val;
        }
      }
      for (let i = 0; i < table.length; i++) if (!table[i]) table[i] = [];
      return table;
    };
    // 「入力」シート、なければ見出しに「キャスト名」があるシート
    let target = sheets.find(s => s.name === (preferSheet || '入力'));
    if (!target) for (const s of sheets) { const tb = await readSheet(s); if ((tb[0] || []).some(h => String(h).includes('キャスト名'))) return tb; }
    if (!target) throw new Error('「入力」シートが見つかりません');
    return readSheet(target);
  }

  const api = { f50, ymKey, norm, kanaKey, findSplitCandidates, recordShares, buildCastIndex, matchCast, suggestCast, rankFor, contributionAdd, isAssessable, simulateMonth, checkImport, parseDelimited, parseYm, parseNum, readXlsx };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.PayCalc = api;
})(this);
