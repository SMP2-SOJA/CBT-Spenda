// DIBANGUN OTOMATIS dari src/server.js + src/lib/scoring.js — edit di src/ lalu jalankan: npm run build
// ============================================================
// CBT SPENDA-DIGI — SERVER API v4
// Express + Supabase (dijalankan sebagai Serverless Function Vercel)
// ============================================================
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { AsyncLocalStorage } = require('async_hooks');
const multer = require('multer');
const XLSX = require('xlsx');
const mammoth = require('mammoth');
const fs = require('fs');
const os = require('os');
// ---- Mesin penilaian (digabung dari src/lib/scoring.js) ----

const ABJAD = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
const MATRIX_TYPES = ['BS', 'TS', 'NK', 'SIFAT'];

const splitOpsi = q => (q.opsi_json ? String(q.opsi_json).split(/\|\|\|/).map(o => o.trim()).filter(o => o) : []);

// Teks bacaan (stimulus) disimpan di awal kolom tanya: [stimulus]…[/stimulus]
const STIM_RE = /^\s*\[stimulus\][\s\S]*?\[\/stimulus\]\s*/i;
const tanpaStimulus = t => String(t || '').replace(STIM_RE, '').replace(SALAH_RE, '').replace(POIN_RE, '');
// [poin 2;1;1] = poin tiap pilihan benar PGK menurut urutan kunci (mis. kunci A,B,C → A=2, B=1, C=1)
const POIN_RE = /\s*\[poin\s*:?\s*([\d.;\s]+)\]/i;
const poinOpsi = q => { const m = String(q.tanya || '').match(POIN_RE); return m ? m[1].split(';').map(x => parseFloat(x)).filter(x => !isNaN(x)) : []; };
const SALAH_RE = /\s*\[salah\s*:?\s*(\d+(?:[.,]\d+)?)\]/i;
const pengurangSalah = q => { const m = String(q.tanya || '').match(SALAH_RE); return m ? (parseFloat(m[1].replace(',', '.')) || 0) : 0; };

// Jumlah pasangan menjodohkan (dipakai klien tanpa perlu tahu kunci)
function jodohPairCount(q) {
    if (q.kunci && String(q.kunci).trim()) return String(q.kunci).split(',').filter(x => x.trim()).length;
    const premises = tanpaStimulus(q.tanya).split(/\r?\n|<br\s*\/?>/i).filter(l => /^\s*\d+[.)]\s?/.test(l));
    return premises.length || 4;
}

// Apakah sebuah jawaban dianggap "terjawab lengkap"
function isAnswered(q, ans) {
    const a = ans || '';
    if (a === '') return false;
    if (MATRIX_TYPES.includes(q.tipe)) return a.indexOf('-') === -1;
    if (q.tipe === 'JODOH') return a.split(',').filter(x => x).length >= jodohPairCount(q);
    return true;
}

function getFullAnswerText(q, rawAnswer, isKey) {
    if (!rawAnswer || rawAnswer === '-') return '-';
    rawAnswer = String(rawAnswer);
    const opsiArray = splitOpsi(q);
    if (q.tipe === 'PG') { const idx = ABJAD.indexOf(rawAnswer); return idx !== -1 && opsiArray[idx] ? `${rawAnswer}. ${opsiArray[idx]}` : rawAnswer; }
    if (q.tipe === 'PGK') {
        return rawAnswer.split(',').map(a => { const idx = ABJAD.indexOf(a); return idx !== -1 && opsiArray[idx] ? `${a}. ${opsiArray[idx]}` : a; }).join(', ');
    }
    if (q.tipe === 'JODOH') {
        return rawAnswer.split(',').map(a => {
            const num = a.replace(/[a-zA-Z]/g, ''); const letPart = a.replace(/[0-9]/g, '');
            const idx = ABJAD.indexOf(letPart.toUpperCase());
            return idx !== -1 && opsiArray[idx] ? `No.${num} -> ${opsiArray[idx]}` : a;
        }).join(' | ');
    }
    if (MATRIX_TYPES.includes(q.tipe)) {
        let hd = [];
        const hm = (opsiArray[0] || '').match(/^HEADER\[(.+)\]$/i);
        if (q.tipe === 'BS') hd = ['Benar', 'Salah'];
        else if (q.tipe === 'TS') hd = ['Sesuai', 'Tidak Sesuai'];
        else if (q.tipe === 'NK') hd = hm ? hm[1].split(',').map(h => h.trim()).filter(h => h) : ['Numerik', 'Kategorik'];
        else hd = hm ? hm[1].split(',').map(h => h.trim()).filter(h => h) : ['Sifat Komutatif', 'Sifat Asosiatif', 'Sifat Distributif'];
        let parts = rawAnswer.replace(/\s/g, '').toUpperCase().split(',');
        // Kunci BS/TS boleh ditulis notasi B/S (B=Benar, S=Salah) → konversi ke kolom A/B
        if (isKey && ((q.tipe === 'BS' && !parts.includes('A')) || (q.tipe === 'TS' && parts.includes('S')))) parts = parts.map(k => k === 'B' ? 'A' : (k === 'S' ? 'B' : k));
        return parts.map((a, i) => {
            const idx = ABJAD.indexOf(a);
            return (idx !== -1 && hd[idx]) ? `No.${i + 1}:${hd[idx]}` : `No.${i + 1}:-`;
        }).join(', ');
    }
    return isKey ? rawAnswer.replace(/^\s*\[min\s*:?\s*(\d+)\]\s*/i, '(minimal $1 jawaban) ').replace(/^\s*(\(minimal \d+ jawaban\) )?\[(sebanding|urut)\]\s*/i, '$1(nilai sebanding) ') : rawAnswer;
}

// Nilai satu butir soal → { status, poin, maks, benar(bool|null) }
// lama=true: aturan penilaian lama (bobot soal dibagi rata, satu pilihan keliru pada PGK = 0); dipakai hanya untuk memeriksa hasil lama saat dihitung ulang.
// Per jawaban = 1 poin: berlaku untuk PGK. Untuk Benar/Salah, Sesuai/Tidak, Numerik/Kategorik, Sifat, Menjodohkan tetap 1 soal = bobot soal (sebagian benar dapat poin sebagian).
// Ubah ke true bila semua tipe ingin dihitung per jawaban.
const PER_JAWABAN_SEMUA = false; // Menjodohkan
const PER_JAWABAN_MATRIX = true; // Benar/Salah, Sesuai/Tidak, Numerik/Kategorik, Sifat: tiap pernyataan benar = 1 poin (bobot >1 dibagi rata)
// lama: true = aturan lama semua tipe; 'matriks' = PGK aturan baru, tipe matriks aturan lama (hasil yang sudah dihitung ulang tahap PGK)
function scoreQuestion(q, ans, lama) {
    ans = ans || '';
    const bobot = q.skor ? parseFloat(q.skor) || 1 : 1;
    const kunci = String(q.kunci || '');
    if (kunci.trim() === '' && q.tipe !== 'ISIAN' && q.tipe !== 'ESAI') {
        return { status: 'Menunggu Koreksi', poin: 0, maks: 0, hit: null };
    }
    if (q.tipe === 'PG') {
        const ok = ans && ans.replace(/\s/g, '').toLowerCase() === kunci.replace(/\s/g, '').toLowerCase();
        if (ok) return { status: 'Benar', poin: bobot, maks: bobot, hit: true };
        const kurang = ans ? pengurangSalah(q) : 0; // dikosongkan = tidak dikurangi
        return { status: kurang ? `Salah (−${kurang})` : 'Salah', poin: kurang ? -kurang : 0, maks: bobot, hit: false };
    }
    if (q.tipe === 'PGK') {
        const kArr = kunci.replace(/\s/g, '').toLowerCase().split(',').filter(x => x);
        const aArr = ans.replace(/\s/g, '').toLowerCase().split(',').filter(x => x);
        if (!kArr.length) return { status: 'Salah', poin: 0, maks: 0, hit: false };
        // Aturan: memilih satu saja jawaban yang salah (termasuk memilih lebih banyak dari kunci) → poin 0.
        // Semua pilihan sesuai kunci → poin penuh. Pilihan benar tetapi belum lengkap → poin sebanding.
        let betul = 0, salah = 0; aArr.forEach(a => { if (kArr.includes(a)) betul++; else salah++; });
        const kurang = pengurangSalah(q), wPil = poinOpsi(q), adaW = wPil.length === kArr.length;
        if (kurang || adaW) { // mode poin per pilihan: tiap pilihan benar = poinnya (bawaan bobot/jumlah kunci), tiap pilihan keliru = −pengurang
            const bw = adaW ? wPil : kArr.map(() => bobot / kArr.length);
            let dapat = 0; aArr.forEach(a => { const ix = kArr.indexOf(a); if (ix >= 0) dapat += bw[ix]; });
            const poin = dapat - salah * kurang;
            if (adaW) return { status: salah ? `${betul}/${kArr.length} benar, ${salah} keliru${kurang ? ` (−${Math.round(salah * kurang * 100) / 100})` : ''}` : (betul === kArr.length ? 'Benar' : betul ? `Sebagian Benar (${betul}/${kArr.length})` : 'Salah'), poin, maks: bw.reduce((a, b) => a + b, 0), hit: betul === kArr.length && !salah };
            return { status: salah ? `${betul}/${kArr.length} benar, ${salah} keliru (−${Math.round(salah * kurang * 100) / 100})` : (betul === kArr.length ? 'Benar' : betul ? `Sebagian Benar (${betul}/${kArr.length})` : 'Salah'), poin, maks: bobot, hit: betul === kArr.length && !salah };
        }
        if (lama !== true) { // Aturan per jawaban: tiap pilihan benar = 1 poin (bila bobot soal diatur >1, bobot itu dibagi rata); pilihan keliru tidak membuat soal 0
            const n = kArr.length, per = bobot > 1 ? bobot / n : 1, lebih = Math.max(0, aArr.length - n); // memilih lebih banyak dari jumlah kunci mengurangi poin (mencegah memilih semua opsi)
            const poin = Math.max(0, betul - lebih) * per;
            return { status: betul === n && !salah ? 'Benar' : salah ? `${betul}/${n} benar, ${salah} keliru` : betul ? `Sebagian Benar (${betul}/${n})` : 'Salah', poin, maks: n * per, hit: salah ? false : betul > 0 };
        }
        if (salah > 0) return { status: `Salah (${salah} pilihan keliru)`, poin: 0, maks: bobot, hit: false };
        if (betul === kArr.length) return { status: 'Benar', poin: bobot, maks: bobot, hit: true };
        if (betul > 0) return { status: `Sebagian Benar (${betul}/${kArr.length})`, poin: (betul / kArr.length) * bobot, maks: bobot, hit: true };
        return { status: 'Salah', poin: 0, maks: bobot, hit: false };
    }
    if (MATRIX_TYPES.includes(q.tipe)) {
        let kArr = kunci.replace(/\s/g, '').toUpperCase().split(',').filter(x => x);
        if ((q.tipe === 'BS' && !kArr.includes('A')) || (q.tipe === 'TS' && kArr.some(k => k === 'S'))) kArr = kArr.map(k => k === 'B' ? 'A' : (k === 'S' ? 'B' : k));
        const aArr = ans.replace(/\s/g, '').toUpperCase().split(',');
        let cor = 0; for (let j = 0; j < kArr.length; j++) if (aArr[j] === kArr[j] && aArr[j] !== '-' && aArr[j] !== '') cor++;
        if (!lama && PER_JAWABAN_MATRIX && kArr.length > 0) { const n = kArr.length, per = bobot > 1 ? bobot / n : 1; return { status: cor === n ? 'Benar' : cor ? `Sebagian Benar (${cor}/${n})` : 'Salah', poin: cor * per, maks: n * per, hit: cor > 0 }; }
        if (cor === kArr.length && kArr.length > 0) return { status: 'Benar', poin: bobot, maks: bobot, hit: true };
        if (cor > 0) return { status: `Sebagian Benar (${cor}/${kArr.length})`, poin: (cor / kArr.length) * bobot, maks: bobot, hit: true };
        return { status: 'Salah', poin: 0, maks: bobot, hit: false };
    }
    if (q.tipe === 'JODOH') {
        let kArr = kunci.replace(/\s/g, '').toLowerCase().split(',').filter(x => x);
        // Kunci bernomor tidak mulai dari 1 (mis. 18b,19c,…): layar siswa menomori 1..n, jadi samakan berdasarkan urutan
        const nomorK = [...new Set(kArr.map(k => parseInt(k)).filter(n => !isNaN(n)))].sort((x, y) => x - y);
        if (nomorK.length && nomorK.some((n, i) => n !== i + 1)) kArr = kArr.map(k => { const n = parseInt(k); return isNaN(n) ? k : (nomorK.indexOf(n) + 1) + k.replace(/\d+/, ''); });
        const aArr = ans.replace(/\s/g, '').toLowerCase().split(',').filter(x => x);
        let cor = 0; kArr.forEach(k => { if (aArr.includes(k)) cor++; });
        if (!lama && PER_JAWABAN_SEMUA && kArr.length > 0) { const n = kArr.length, per = bobot > 1 ? bobot / n : 1; return { status: cor === n ? 'Benar' : cor ? `Sebagian Benar (${cor}/${n})` : 'Salah', poin: cor * per, maks: n * per, hit: cor > 0 }; }
        if (cor === kArr.length && kArr.length > 0) return { status: 'Benar', poin: bobot, maks: bobot, hit: true };
        if (cor > 0) return { status: `Sebagian Benar (${cor}/${kArr.length})`, poin: (cor / kArr.length) * bobot, maks: bobot, hit: true };
        return { status: 'Salah', poin: 0, maks: bobot, hit: false };
    }
    if (q.tipe === 'ISIAN' || q.tipe === 'ESAI') {
        // Penilaian otomatis yang toleran:
        //  • angka dibandingkan nilainya (1/2 = 0,5), kata dicocokkan dengan toleransi salah ketik & imbuhan (menabung ≈ tabungan)
        //  • kata penghubung (yang, dan, untuk, …) diabaikan
        //  • ≥ 80% kata kunci ditemukan → poin penuh; 40–79% → setengah poin; di bawah itu → 0
        //  • kunci boleh berisi beberapa alternatif jawaban dipisah ";" atau "|"
        //  • kunci diawali [min N] = cukup N jawaban benar dari daftar alternatif (mis. "[min 4] SAGU;UBI;JAGUNG;SINGKONG;ROTI;KENTANG;NASI")
        let kk = String(kunci), perlu = 0, sebanding = false, mt;
        let urut = false;
        while ((mt = kk.match(/^\s*\[(min|sebanding|urut)\s*:?\s*(\d*)\]\s*/i))) { if (/^min/i.test(mt[1])) perlu = parseInt(mt[2]) || 0; else if (/^urut/i.test(mt[1])) { urut = true; sebanding = true; } else sebanding = true; kk = kk.slice(mt[0].length); }
        //  • [urut] = seperti [sebanding], tetapi urutan butir harus sama dengan kunci (butir yang urutannya terbalik tidak dihitung)
        //  • [sebanding] = nilai sebanding dengan jumlah butir benar (4 dari 5 butir → 80% bobot); tanpa [min N] semua butir daftar wajib
        const daftar = perlu > 0 || sebanding;
        let alts = String(kk).split(/\s*[;|\n]\s*/).map(x => x.trim()).filter(Boolean);
        if (daftar) alts = alts.map(x => x.replace(/^\d{1,2}\s*[.)]\s*(?=[^\d\s])/, '')).filter(Boolean); // nomor urut butir tidak dihitung
        if (sebanding && !perlu) perlu = alts.length;
        const posisiButir = (alt, seq) => { // posisi butir pada jawaban (urutan kata), -1 bila tidak ada; "usus halus/usus kecil" = dua penulisan yang sama-sama benar
            if (alt.includes('/')) { for (const v of alt.split('/')) { const p = posisiButir(v.trim(), seq); if (p >= 0) return p; } return -1; }
            const kt0 = tokIsian(alt); let kw0 = kt0.words.filter(w => !STOP_ID.has(w)); if (!kw0.length) kw0 = kt0.words; if (!kw0.length) return -1;
            if (kw0.length > 1) { const gab0 = kw0.join(''); const pg = seq.findIndex(x => x === gab0 || (gab0.length >= 6 && kataMirip(gab0, x))); if (pg >= 0) return pg; } // jawaban ditulis rapat ("ususbesar")
            let first = -1; // butir lebih dari satu kata: posisi = kata terakhirnya ("usus besar" tidak boleh ikut posisi "usus" milik "usus halus")
            for (const w of kw0) {
                let p = seq.findIndex(x => kataMirip(w, x));
                if (p < 0 && w.length >= 6) for (let i = 0; i < seq.length && p < 0; i++) for (const n of [2, 3]) { if (i + n > seq.length) continue; const gab = seq.slice(i, i + n).join(''); if (gab === w || kataMirip(w, gab)) { p = i; break; } }
                if (p < 0) return -1; first = Math.max(first, p);
            }
            return first;
        };
        const at = tokIsian(ans); let best = null; const rasio = [];
        for (const alt of alts) {
            // Kunci "1/2 = 0,5" (dua penulisan nilai yang sama) dihitung satu angka saja
            let altU = alt; const pm = alt.match(/^([^=a-zA-Z]+?)\s*=\s*([^=a-zA-Z]+)$/);
            if (pm) { const na1 = tokIsian(pm[1]).nums, nb1 = tokIsian(pm[2]).nums; if (na1.length === 1 && nb1.length === 1 && Math.abs(na1[0] - nb1[0]) < 1e-9) altU = pm[1]; }
            // Kunci berdaftar nomor ("1. Lambung 2. Usus besar ...") → nomor urut tidak dihitung sebagai angka yang harus dijawab
            if (/(^|\s)1\s*[.)]\s*[^\d\s]/.test(altU) && /\s2\s*[.)]\s*[^\d\s]/.test(altU)) altU = altU.replace(/(^|[\s,;])\d{1,2}\s*[.)]\s*(?=[^\d\s])/g, '$1 ');
            const kt = tokIsian(altU);
            let kw = kt.words.filter(w => !STOP_ID.has(w)); if (!kw.length) kw = kt.words;
            const total = kt.nums.length + kw.length;
            if (!total) continue;
            const pool = at.nums.slice(), wpool = at.words.slice(); let m = 0;
            kt.nums.forEach(n => { const ix = pool.findIndex(x => Math.abs(x - n) <= 1e-9 * Math.max(1, Math.abs(n), Math.abs(x))); if (ix >= 0) { pool.splice(ix, 1); m++; } });
            kw.forEach(w => {
                const ix = wpool.findIndex(x => kataMirip(w, x)); if (ix >= 0) { wpool.splice(ix, 1); m++; return; }
                if (w.length < 6) return; // kunci tertulis tanpa spasi ("ususbesar") sedangkan jawaban "usus besar": gabungkan 2-3 kata berurutan
                const sq = at.seq;
                for (let i = 0; i < sq.length; i++) for (const n of [2, 3]) {
                    if (i + n > sq.length) continue; const gab = sq.slice(i, i + n).join('');
                    if (gab === w || kataMirip(w, gab)) { sq.slice(i, i + n).forEach(t => { const j = wpool.indexOf(t); if (j >= 0) wpool.splice(j, 1); }); m++; return; }
                }
            });
            let ratio = m / total;
            const na = normIsian(alt), nb = normIsian(ans); // jawaban hampir sama persis dengan kunci (mis. salah ketik 1-2 huruf)
            if (na && nb && na.length <= 300 && nb.length <= 300 && 1 - lev(na, nb) / Math.max(na.length, nb.length) >= 0.88) ratio = 1;
            rasio.push(ratio);
            if (!best || ratio > best.ratio) best = { ratio, m, total };
        }
        if (urut && alts.length) { // hitung butir yang ada DAN berurutan (runtutan terpanjang yang naik)
            const pos = alts.map(x => posisiButir(x, at.seq)), L = pos.map(() => 0); let lis = 0;
            pos.forEach((p, i) => { if (p < 0) return; L[i] = 1; for (let j = 0; j < i; j++) if (pos[j] >= 0 && pos[j] < p && L[j] + 1 > L[i]) L[i] = L[j] + 1; lis = Math.max(lis, L[i]); });
            best = { ratio: lis / alts.length, m: lis, total: alts.length };
        } else if (best && perlu > 0) { const cocok = Math.min(rasio.filter(r => r >= 0.8).length, perlu); best = { ratio: cocok / perlu, m: cocok, total: perlu }; }
        if (!best) return { status: 'Menunggu Koreksi', poin: 0, maks: 0, hit: null };
        if (sebanding && perlu > 0) { if (best.ratio >= 1) return { status: 'Benar', poin: bobot, maks: bobot, hit: true }; if (best.m > 0) return { status: `Sebagian Benar (${best.m}/${best.total})`, poin: Math.round(best.ratio * bobot * 100) / 100, maks: bobot, hit: true }; return { status: 'Salah', poin: 0, maks: bobot, hit: false }; }
        if (best.ratio >= 0.8) return { status: 'Benar', poin: bobot, maks: bobot, hit: true };
        if (best.ratio >= 0.4) return { status: `Sebagian Benar (${best.m}/${best.total})`, poin: bobot / 2, maks: bobot, hit: true };
        return { status: 'Salah', poin: 0, maks: bobot, hit: false };
    }
    return { status: 'Menunggu Koreksi', poin: 0, maks: 0, hit: null };
}

// ---- Bantuan penilaian isian/esai: kata penghubung, jarak edit, kemiripan kata ----
const STOP_ID = new Set(['yang', 'dan', 'di', 'ke', 'dari', 'untuk', 'dengan', 'pada', 'adalah', 'ialah', 'itu', 'ini', 'atau', 'dalam', 'sebagai', 'karena', 'agar', 'supaya', 'oleh', 'akan', 'juga', 'para', 'sebuah', 'suatu', 'dapat', 'bisa', 'telah', 'sudah', 'saya', 'kita', 'kami', 'nya', 'si', 'sang', 'tersebut', 'bahwa', 'serta', 'maka', 'jadi', 'lebih', 'sangat']);
function lev(a, b) {
    if (a === b) return 0; if (!a.length) return b.length; if (!b.length) return a.length;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) { const cur = [i]; for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; }
    return prev[b.length];
}
function stemId(w) {
    if (w.length < 6) return w;
    let r = w.replace(/(nya|kan|lah|kah|an|i)$/, ''); if (r.length < 4) r = w;
    const p = r.replace(/^(meng|meny|mem|men|me|peng|peny|pem|pen|pe|ber|ter|per|di|ke|se)/, ''); return p.length >= 4 ? p : r;
}
function kataMirip(k, a) {
    if (k === a) return true;
    const sk = stemId(k), sa = stemId(a); if (sk === sa) return true;
    const L = Math.min(sk.length, sa.length); if (L < 5) return false; // kata pendek harus persis
    return lev(sk, sa) <= (L >= 7 ? 2 : 1);
}
const normIsian = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s/,.-]/g, ' ').replace(/\s+/g, ' ').trim();

// Memecah jawaban isian menjadi angka (pecahan, desimal, campuran, ½, \frac{a}{b}) dan kata
const UF_PECAHAN = { '½': '1/2', '¼': '1/4', '¾': '3/4', '⅓': '1/3', '⅔': '2/3', '⅕': '1/5', '⅖': '2/5', '⅗': '3/5', '⅘': '4/5', '⅙': '1/6', '⅚': '5/6', '⅛': '1/8', '⅜': '3/8', '⅝': '5/8', '⅞': '7/8' };
function tokIsian(str) {
    let s = String(str || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[−–—]/g, '-').replace(/\\frac\s*\{([^}]*)\}\s*\{([^}]*)\}/g, '$1/$2').replace(/\\dfrac\s*\{([^}]*)\}\s*\{([^}]*)\}/g, '$1/$2')
        .replace(/[½¼¾⅓⅔⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞]/g, m => ' ' + UF_PECAHAN[m] + ' ').replace(/÷/g, '/').replace(/\brp\.?\s*(?=\d)/g, ' '); // awalan Rp diabaikan
    const nums = [];
    s = s.replace(/(?<![\w.,/])(-?)(\d+)\s+(\d+)\s*\/\s*(\d+)(?![\d/])/g, (m, sg, a, b, c) => { if (+c) { nums.push((sg ? -1 : 1) * (+a + +b / +c)); return ' '; } return m; }); // pecahan campuran "1 1/2"
    s = s.replace(/(?<![\w.,])-?\d+(?:\.\d{3})+(?![\d.,])|(?<![\w.,])-?\d+(?:[.,]\d+)?(?:\s*\/\s*\d+(?:[.,]\d+)?)?(?![\d])/g, m => {
        const t = m.replace(/\s+/g, '');
        const num = x => /^-?\d+(?:\.\d{3})+$/.test(x) ? parseFloat(x.replace(/\./g, '')) : parseFloat(x.replace(',', '.'));
        if (t.includes('/')) { const [p, q] = t.split('/'); const d = num(q); if (d) nums.push(num(p) / d); }
        else nums.push(num(t));
        return ' ';
    });
    return { nums: nums.filter(Number.isFinite), words: [...new Set(s.match(/[a-z]+/g) || [])].filter(w => w !== 'derajat'), seq: (s.match(/[a-z]+/g) || []).filter(w => w !== 'derajat') }; // "derajat" setara dengan simbol ° (yang memang diabaikan)
}

// answers: { [question_id]: "jawaban" }
function scoreExam(questions, answers) {
    answers = answers || {};
    if (questions.length > 0 && questions[0].tipe === 'GFORM') {
        return { nilai: 'Cek G-Form', benar: 0, salah: 0, detail: [], terjawab: questions.length, total: questions.length };
    }
    let benar = 0, salah = 0, maks = 0, dapat = 0, terjawab = 0;
    const detail = questions.map((q, i) => {
        const ans = answers[q.id] || '';
        if (isAnswered(q, ans)) terjawab++;
        const r = scoreQuestion(q, ans);
        maks += r.maks; dapat += r.poin;
        if (r.hit === true) benar++; else if (r.hit === false) salah++;
        return {
            no: i + 1, qid: q.id, tipe: q.tipe, tanya: tanpaStimulus(q.tanya),
            jawab: getFullAnswerText(q, ans), kunci: getFullAnswerText(q, q.kunci, true),
            status: r.status, poin: Math.round(r.poin * 100) / 100,
        };
    });
    const nilai = maks > 0 ? Math.max(0, Math.round((dapat / maks) * 100)) : 0; // pengurangan tidak membuat nilai di bawah 0
    return { nilai, benar, salah, detail, terjawab, total: questions.length };
}

// Versi soal yang aman dikirim ke siswa (tanpa kunci)
function sanitizeQuestion(q) {
    const out = { id: q.id, exam_id: q.exam_id, tipe: q.tipe, tanya: q.tanya, opsi_json: q.opsi_json, media_path: q.media_path, gform_url: q.gform_url, skor: q.skor };
    if (q.tipe === 'JODOH') out.pair_count = jodohPairCount(q);
    return out;
}



// ── Konfigurasi (bisa diatur lewat Environment Variables di Vercel) ──
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://uftiednbhdmexxlabhad.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'sb_publishable_TAEkdHBM3n5nY-I4bm-zaA_C5y9sEwH';
const APP_SECRET = process.env.APP_SECRET || crypto.createHash('sha256').update('cbt-spenda::' + SUPABASE_KEY).digest('hex');
const RECOVERY_KEY = process.env.RECOVERY_KEY || '';          // kosong = jalur darurat nonaktif
const SHOW_SCORE_TO_STUDENT = process.env.SHOW_SCORE !== '0';   // tampilkan nilai ke siswa setelah selesai

// ============================================================
// MULTI-SEKOLAH (SaaS): satu aplikasi & satu database milik penyedia, data tiap sekolah dipisah oleh kolom `sekolah`.
// Aktif bila env MULTI_SEKOLAH=1 (jalankan supabase-multisekolah.sql lebih dulu). Mati = perilaku lama (satu sekolah).
// Semua query ke tabel data otomatis dibatasi ke sekolah milik permintaan (lihat middleware tenant di bawah).
// ============================================================
const MULTI = String(process.env.MULTI_SEKOLAH || '').trim() === '1';
const SUPERADMIN_USER = String(process.env.SUPERADMIN_USER || '').trim(), SUPERADMIN_PASS = String(process.env.SUPERADMIN_PASS || '').trim(); // spasi/baris baru tak sengaja saat menempel diabaikan
const DEMO = process.env.DEMO_MODE === '1';
const als = new AsyncLocalStorage();
const curSk = () => (als.getStore() || {}).sk || 'utama';
// Mode demo: proyek khusus demo (DEMO_MODE=1) ATAU sekolah berkode "demo" di dalam aplikasi multi-sekolah
const isDemo = () => DEMO || (MULTI && curSk() === 'demo');
const rawSupabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const TABEL_SEKOLAH = new Set(['users', 'schedules', 'questions', 'media', 'results', 'activity', 'exam_sessions', 'config']);
const KONFLIK = { users: { username: 'sekolah,username' }, config: { key: 'sekolah,key' }, activity: { 'student_name,exam_name': 'sekolah,student_name,exam_name' } };
const supabase = !MULTI ? rawSupabase : {
    from(t) {
        const q = rawSupabase.from(t);
        if (!TABEL_SEKOLAH.has(t)) return q;
        const tag = rows => { const sk = curSk(); return Array.isArray(rows) ? rows.map(r => ({ ...r, sekolah: sk })) : { ...rows, sekolah: sk }; };
        return {
            select: (...a) => q.select(...a).eq('sekolah', curSk()),
            insert: (rows, o) => q.insert(tag(rows), o),
            upsert: (rows, o) => q.upsert(tag(rows), o && o.onConflict && KONFLIK[t] && KONFLIK[t][o.onConflict] ? { ...o, onConflict: KONFLIK[t][o.onConflict] } : o),
            update: (v, o) => q.update(v, o).eq('sekolah', curSk()),
            delete: o => q.delete(o).eq('sekolah', curSk()),
        };
    },
    rpc: (...a) => rawSupabase.rpc(...a),
};
const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 15 * 1024 * 1024 } });

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// ---- Middleware tenant: menentukan sekolah tiap permintaan (token > header > cookie > ?s= > subdomain > 'utama') ----
const normKode = v => String(v || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30);
const regCache = new Map();
async function infoSekolah(kode) {
    const hit = regCache.get(kode);
    if (hit && hit.until > Date.now()) return hit.data;
    const { data, error } = await rawSupabase.from('sekolah').select('*').eq('kode', kode).maybeSingle();
    const d = error ? { _tanpaTabel: true } : data;
    regCache.set(kode, { data: d, until: Date.now() + 30000 });
    return d;
}
const cookieDari = (req, nama) => { const m = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + nama + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : ''; };
app.use((req, res, next) => {
    if (!MULTI) return als.run({ sk: 'utama' }, next);
    if (!req.path.startsWith('/api') && req.path !== '/skor') return next();
    (async () => {
        const h = req.headers.authorization || '';
        const tok = verify(h.startsWith('Bearer ') ? h.slice(7) : '');
        let sk = tok ? (tok.sk || 'utama') : ''; // token lama (tanpa sk) = sekolah utama
        if (!sk) {
            const host = String(req.headers.host || '').split(':')[0], base = process.env.BASE_DOMAIN || '';
            const sub = base && host.endsWith('.' + base) ? host.slice(0, -(base.length + 1)).split('.')[0] : '';
            sk = normKode(req.headers['x-sekolah'] || (req.body && req.body.sekolah) || cookieDari(req, 'sekolah') || req.query.s || sub) || 'utama';
        }
        if (sk !== 'pusat') {
            let inf = await infoSekolah(sk);
            if (sk === 'demo' && inf === null) { await rawSupabase.from('sekolah').insert([{ kode: 'demo', nama: 'Sekolah Demo CBT', status: 'aktif', catatan: 'Sekolah contoh untuk dicoba calon pelanggan' }]); regCache.delete('demo'); inf = await infoSekolah('demo'); }
            if (inf && inf._tanpaTabel) { if (sk !== 'utama') return res.status(404).json({ status: 'error', code: 'sekolah', message: 'Sistem multi-sekolah belum disiapkan.' }); }
            else if (!inf) { if (sk !== 'utama') return res.status(404).json({ status: 'error', code: 'sekolah', message: 'Kode sekolah tidak ditemukan.' }); }
            else {
                const habis = inf.berlaku_sampai && new Date(inf.berlaku_sampai + 'T23:59:59+08:00').getTime() < Date.now();
                if (inf.status !== 'aktif' || habis) return res.status(403).json({ status: 'error', code: 'lisensi', message: habis ? 'Masa berlaku lisensi sekolah ini sudah berakhir. Hubungi penyedia aplikasi.' : 'Akses sekolah ini sedang dinonaktifkan. Hubungi penyedia aplikasi.' });
            }
        }
        als.run({ sk }, next);
    })().catch(e => res.status(500).json({ status: 'error', message: e.message }));
});

// Bungkus handler async agar error tidak membuat function crash
const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(err => {
    console.error(err);
    res.status(500).json({ status: 'error', message: err.message || 'Server error' });
});

// ============================================================
// TOKEN (HMAC, tanpa tabel tambahan — cocok untuk serverless)
// ============================================================
const b64 = s => Buffer.from(s).toString('base64url');
function sign(payload, ttlSec) {
    const body = b64(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSec }));
    const sig = crypto.createHmac('sha256', APP_SECRET).update(body).digest('base64url');
    return body + '.' + sig;
}
function verify(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [body, sig] = token.split('.');
    const expect = crypto.createHmac('sha256', APP_SECRET).update(body).digest('base64url');
    if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
    try {
        const data = JSON.parse(Buffer.from(body, 'base64url').toString());
        if (data.exp && data.exp < Date.now() / 1000) return null;
        return data;
    } catch (e) { return null; }
}

function auth(...roles) {
    return (req, res, next) => {
        const h = req.headers.authorization || '';
        const user = verify(h.startsWith('Bearer ') ? h.slice(7) : '');
        if (!user || user.t !== 'session') return res.status(401).json({ status: 'error', message: 'Sesi berakhir. Silakan login ulang.' });
        if (roles.length && !roles.includes(user.role)) return res.status(403).json({ status: 'error', message: 'Anda tidak memiliki akses untuk tindakan ini.' });
        req.user = user; next();
    };
}
const STAFF = auth('admin', 'guru');
const ADMIN = auth('admin');
const SISWA = auth('siswa');

// ------------------------------------------------------------
// AKSES GURU MAPEL — guru hanya melihat/mengelola paket & kelas yang diampu
// Isi kolom Mapel guru: "PAI" | "MTK-7" (semua kelas 7) | "MTK-7A,IPA-8B" | kosong/"Semua" = semua mapel
// Pemantauan (aktivitas, jadwal/PIN, token) tetap terbuka untuk semua guru.
// ------------------------------------------------------------
const alnumLow = v => String(v || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
function normKelas(k) { return String(k || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^(viii|vii|ix)/, r => ({ viii: '8', vii: '7', ix: '9' })[r]); }
function parseAksesGuru(mapelStr) {
    const raw = String(mapelStr || '').trim();
    if (!raw || /^semua/i.test(raw)) return null;
    return raw.split(/[,;\n]/).map(x => x.trim()).filter(Boolean).map(x => {
        const t = alnumLow(x), m = t.match(/^([a-z]*?)(\d+)([a-z]?)$/);
        return { t, subject: m ? m[1] : t, grade: m ? m[2] : '', letter: m ? m[3] : '' };
    });
}
function tokenCocokExam(tk, examId) {
    const e = alnumLow(examId);
    if (!e || !tk.t) return false;
    if (e.includes(tk.t)) return true;
    if (tk.letter && tk.subject && e.includes(tk.subject)) return String(examId).split(/[^a-zA-Z0-9]+/).some(sg => sg === tk.grade);
    return false;
}
function tokenCocokKelas(tk, kelas) {
    const k = normKelas(kelas);
    if (!k || k === '-') return true;
    if (tk.grade && tk.letter) return k === tk.grade + tk.letter;
    if (tk.grade) return k.startsWith(tk.grade);
    return true;
}
const aksesGuru = req => (req.user && req.user.role === 'guru') ? parseAksesGuru(req.user.mapel) : null; // null = tanpa batasan
const guruBolehExam = (ak, examId) => ak === null || ak.some(tk => tokenCocokExam(tk, examId));
const guruBolehRow = (ak, examId, kelas) => ak === null || ak.some(tk => tokenCocokExam(tk, examId) && tokenCocokKelas(tk, kelas));
const tolakMapel = res => res.status(403).json({ status: 'error', message: 'Bukan mapel yang Anda ampu.' });

// Jadwal baru dibuka setelah tanggal & jam mulai (WITA, UTC+8). Format tanggal jadwal: "YYYY-MM-DD|HH:MM"
function jadwalSudahMulai(j) {
    const [tgl, jam] = String(j.tanggal || '').split('|');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tgl || '')) return true;
    const hm = /^\d{1,2}:\d{2}$/.test(jam || '') ? jam.padStart(5, '0') : '00:00';
    const t = new Date(`${tgl}T${hm}:00+08:00`);
    return isNaN(t.getTime()) || Date.now() >= t.getTime();
}
const infoMulai = j => { const [tgl, jam] = String(j.tanggal || '').split('|'); return `${tgl}${jam ? ' pukul ' + jam : ''} WITA`; };

// Tiket ujian: membuktikan siswa sudah memasukkan PIN yang valid
function readTicket(req) {
    const t = verify(req.body.ticket);
    if (!t || t.t !== 'exam' || t.u !== req.user.username) return null;
    return t;
}

// Soal menjodohkan hasil impor lama: nomor soal ("25. Pasangkan…") ikut terbaca sebagai premis ke-1 sehingga premis bergeser dan kunci ikut bergeser (2B,3A,4C).
// Dirapikan saat soal dimuat: baris perintah tanpa nomor, premis 1..n, kunci 1..n. Soal yang sudah benar tidak disentuh.
function jodohPerbaiki(q) {
    try {
        if (!q || q.tipe !== 'JODOH') return q;
        const kp = String(q.kunci || '').split(',').map(x => x.trim()).filter(Boolean); if (!kp.length) return q;
        const lines = String(q.tanya || '').split('\n');
        const idx = []; lines.forEach((l, i) => { if (/^\s*\d+\s*[.)]\s*\S/.test(l)) idx.push(i); });
        if (idx.length !== kp.length + 1) return q;
        const no0 = parseInt(lines[idx[0]]), nums = kp.map(x => parseInt(x));
        if (nums.some(n => !Number.isFinite(n))) return q;
        const strip = l => l.replace(/^\s*\d+\s*[.)]\s*/, '');
        if (no0 === 1 && Math.min(...nums) === 2) { // premis bergeser satu
            let k = 0; const baru = lines.map((l, i) => i === idx[0] ? strip(l) : idx.includes(i) ? `${++k}. ${strip(l)}` : l);
            return { ...q, tanya: baru.join('\n'), kunci: kp.map(x => x.replace(/^\d+/, m => String(parseInt(m) - 1))).join(',') };
        }
        if (no0 !== 1 && Math.min(...nums) === 1 && /^\s*1\s*[.)]/.test(lines[idx[1]])) { // nomor soal menempel, premis sudah benar
            return { ...q, tanya: lines.map((l, i) => i === idx[0] ? strip(l) : l).join('\n') };
        }
    } catch (e) { /* biarkan apa adanya */ }
    return q;
}

// Cache soal per paket (mengurangi beban Supabase saat ping massal)
const qCache = new Map();
async function getQuestions(mapelStr) {
    const key = curSk() + '|' + mapelStr;
    const hit = qCache.get(key);
    if (hit && hit.until > Date.now()) return hit.data;
    const ids = mapelStr.split(',').map(m => m.trim()).filter(Boolean);
    const { data, error } = await supabase.from('questions').select('*').in('exam_id', ids).order('id', { ascending: true });
    if (error) throw error;
    const qs = (data || []).map(jodohPerbaiki);
    qCache.set(key, { data: qs, until: Date.now() + 60 * 1000 });
    return qs;
}
const clearQCache = () => qCache.clear();
// Soal khusus: siswa tertentu mengerjakan paket lain (satu paket khusus per mapel, dipakai bersama). Nilai tetap tersimpan di paket biasa.
const khususMap = new Map();
async function getKhusus() {
    const khususCache = khususMap.get(curSk()) || { until: 0, data: { siswa: [], map: {} } }; khususMap.set(curSk(), khususCache);
    if (khususCache.until > Date.now()) return khususCache.data;
    let d = { siswa: [], map: {} };
    try { const { data: row } = await supabase.from('config').select('*').eq('key', 'soal_khusus').maybeSingle(); if (row && row.value) { const v = JSON.parse(row.value); d = { siswa: Array.isArray(v.siswa) ? v.siswa : [], map: v.map && typeof v.map === 'object' ? v.map : {} }; } } catch (e) { /* belum ada */ }
    khususCache.data = d; khususCache.until = Date.now() + 20 * 1000;
    return d;
}
async function getQuestionsSiswa(username, mapelStr) {
    const k = await getKhusus();
    if (!k.siswa.includes(username) || !Object.keys(k.map).length) return getQuestions(mapelStr);
    const out = [];
    for (const id of mapelStr.split(',').map(m => m.trim()).filter(Boolean)) {
        let qs = k.map[id] ? await getQuestions(k.map[id]) : [];
        if (!qs.length) qs = await getQuestions(id); // paket khusus kosong → pakai paket biasa
        out.push(...qs);
    }
    return out;
}

// Insert/update dengan fallback jika kolom opsional belum ada di database
async function withOptionalCols(run, payload, optionalCols) {
    let { error } = await run(payload);
    if (error && optionalCols.some(c => (error.message || '').includes(c))) {
        const p = { ...payload }; optionalCols.forEach(c => delete p[c]);
        ({ error } = await run(p));
        return { error, droppedCols: true };
    }
    return { error, droppedCols: false };
}

const nowTime = () => new Date().toLocaleTimeString('id-ID', { timeZone: process.env.TZ_DISPLAY || 'Asia/Makassar' });
const nowDate = () => new Date().toLocaleDateString('id-ID', { timeZone: process.env.TZ_DISPLAY || 'Asia/Makassar' });
const fmtDur = sec => `${Math.floor(sec / 60)}m ${sec % 60}s`;

// ============================================================
// PANEL PUSAT (penyedia aplikasi): kelola sekolah pelanggan. Hanya akun superadmin (env SUPERADMIN_USER / SUPERADMIN_PASS).
// ============================================================
const PUSAT = auth('superadmin');
const kodeOk = k => /^[a-z0-9-]{2,30}$/.test(k) && k !== 'pusat';
async function hitung(tabel, kode, filter) {
    let q = rawSupabase.from(tabel).select('id', { count: 'exact', head: true }).eq('sekolah', kode);
    if (filter) q = filter(q);
    const { count } = await q; return count || 0;
}
app.get('/api/pusat/sekolah', PUSAT, wrap(async (req, res) => {
    const { data, error } = await rawSupabase.from('sekolah').select('*').order('dibuat', { ascending: true });
    if (error) return res.json({ status: 'error', message: 'Tabel sekolah belum ada. Jalankan supabase-multisekolah.sql di Supabase.' });
    const out = [];
    for (const r of data || []) out.push({ ...r, siswa: await hitung('users', r.kode, q => q.eq('role', 'siswa')), guru: await hitung('users', r.kode, q => q.eq('role', 'guru')), hasil: await hitung('results', r.kode) });
    res.json({ status: 'success', sekolah: out });
}));
app.post('/api/pusat/sekolah', PUSAT, wrap(async (req, res) => {
    const b = req.body || {}, kode = normKode(b.kode), nama = String(b.nama || '').trim().slice(0, 120);
    const au = String(b.admin_user || 'admin').trim().slice(0, 40), ap = String(b.admin_pass || '').trim();
    if (!kodeOk(kode)) return res.json({ status: 'error', message: 'Kode sekolah 2–30 karakter: huruf kecil, angka, strip (tidak boleh "pusat").' });
    if (!nama) return res.json({ status: 'error', message: 'Nama sekolah wajib diisi.' });
    if (ap.length < 4) return res.json({ status: 'error', message: 'Password admin sekolah minimal 4 karakter.' });
    const { error } = await rawSupabase.from('sekolah').insert([{ kode, nama, status: 'aktif', berlaku_sampai: b.berlaku_sampai || null, catatan: String(b.catatan || '').slice(0, 300) }]);
    if (error) return res.json({ status: 'error', message: /duplicate|unique/i.test(error.message) ? 'Kode sekolah sudah dipakai.' : error.message });
    const { error: e2 } = await rawSupabase.from('users').insert([{ sekolah: kode, name: 'Administrator ' + nama, username: au, password: ap, role: 'admin', kelas: 'Admin', mapel: 'Semua' }]);
    regCache.delete(kode);
    if (e2) return res.json({ status: 'error', message: 'Sekolah dibuat, tetapi akun admin gagal: ' + e2.message });
    res.json({ status: 'success' });
}));
app.put('/api/pusat/sekolah/:kode', PUSAT, wrap(async (req, res) => {
    const kode = normKode(req.params.kode), b = req.body || {}, upd = {};
    if (b.nama !== undefined) upd.nama = String(b.nama).trim().slice(0, 120);
    if (b.status !== undefined) upd.status = b.status === 'aktif' ? 'aktif' : 'nonaktif';
    if (b.berlaku_sampai !== undefined) upd.berlaku_sampai = b.berlaku_sampai || null;
    if (b.catatan !== undefined) upd.catatan = String(b.catatan).slice(0, 300);
    const { error } = await rawSupabase.from('sekolah').update(upd).eq('kode', kode);
    regCache.delete(kode); sekolahMap.delete(kode);
    res.json(error ? { status: 'error', message: error.message } : { status: 'success' });
}));
app.post('/api/pusat/sekolah/:kode/reset-admin', PUSAT, wrap(async (req, res) => {
    const kode = normKode(req.params.kode), au = String(req.body.username || 'admin').trim(), ap = String(req.body.password || '').trim();
    if (ap.length < 4) return res.json({ status: 'error', message: 'Password minimal 4 karakter.' });
    const { error } = await rawSupabase.from('users').upsert([{ sekolah: kode, name: 'Administrator', username: au, password: ap, role: 'admin', kelas: 'Admin', mapel: 'Semua' }], { onConflict: 'sekolah,username' });
    res.json(error ? { status: 'error', message: error.message } : { status: 'success' });
}));
// Hapus SEMUA data satu sekolah (siswa, soal, nilai, pengaturan) lalu sekolahnya. Sekolah "utama" tidak bisa dihapus.
app.post('/api/pusat/sekolah/:kode/hapus', PUSAT, wrap(async (req, res) => {
    const kode = normKode(req.params.kode);
    if (kode === 'utama') return res.json({ status: 'error', message: 'Sekolah utama tidak bisa dihapus.' });
    if (normKode(req.body.konfirmasi) !== kode) return res.json({ status: 'error', message: 'Ketik kode sekolah untuk konfirmasi.' });
    for (const t of TABEL_SEKOLAH) { const { error } = await rawSupabase.from(t).delete().eq('sekolah', kode); if (error) return res.json({ status: 'error', message: `${t}: ${error.message}` }); }
    await rawSupabase.from('sekolah').delete().eq('kode', kode);
    regCache.delete(kode); sekolahMap.delete(kode);
    res.json({ status: 'success' });
}));

// ============================================================
// VERSI DEMO (env DEMO_MODE=1): data contoh, kembali ke contoh tiap 12 jam, fitur berisiko dinonaktifkan
// ============================================================
const DEMO_PASS = 'demo123';
const DEMO_AKUN = { admin: { username: 'admin', password: DEMO_PASS }, guru: { username: 'guru1', password: DEMO_PASS }, siswa: { username: 'siswa01', password: DEMO_PASS }, pin: '123456' };
let demoTerakhir = 0, demoSibuk = null;
async function demoIsi() {
    for (const t of ['exam_sessions', 'results', 'activity', 'questions', 'schedules', 'users', 'media']) await supabase.from(t).delete().neq('id', t === 'media' ? '___' : -1);
    await supabase.from('config').delete().neq('key', '___');
    const nama = ['Andi Saputra', 'Budi Prasetyo', 'Citra Lestari', 'Dewi Anggraini', 'Eka Putra', 'Fitri Handayani', 'Gilang Ramadhan', 'Hana Pertiwi', 'Indra Wijaya', 'Jihan Maulida'];
    const users = [
        { name: 'Administrator Demo', username: 'admin', password: DEMO_PASS, role: 'admin', kelas: 'Admin', mapel: 'Semua' },
        { name: 'Guru Matematika (Demo)', username: 'guru1', password: DEMO_PASS, role: 'guru', kelas: '', mapel: 'DEMO-7' },
        { name: 'Guru Pengawas (Demo)', username: 'guru2', password: DEMO_PASS, role: 'guru', kelas: '', mapel: 'Semua' },
        ...nama.map((n, i) => ({ name: n, username: 'siswa' + String(i + 1).padStart(2, '0'), password: DEMO_PASS, role: 'siswa', kelas: '7A', jk: i % 2 ? 'P' : 'L', ruang: i < 5 ? 'R1' : 'R2' })),
    ];
    await tulisUser(p => supabase.from('users').insert(p), users);
    await supabase.from('schedules').insert([{ mapel: 'DEMO-7', tanggal: '', durasi: 30, pin: DEMO_AKUN.pin, status: 'Aktif', acak_soal: false, acak_opsi: false, wajib_token: false, wajib_lokasi: false }]);
    const Q = (tipe, tanya, opsi, kunci, skor = 1) => ({ exam_id: 'DEMO-7', tipe, tanya, opsi_json: opsi ? opsi.join('|||') : '', kunci, skor });
    await supabase.from('questions').insert([
        Q('PG', 'Hasil dari 7 × 8 adalah ....', ['54', '56', '58', '64'], 'B'),
        Q('PG', 'Hasil dari (1/2) + (1/4) adalah ....', ['(1/2)', '(3/4)', '(2/6)', '1'], 'B'),
        Q('PGK', 'Pilihlah semua bilangan prima (jawaban boleh lebih dari satu).', ['2', '4', '5', '9'], 'A,C', 2),
        Q('BS', 'Tentukan Benar atau Salah pada pernyataan berikut.', ['Bilangan 12 habis dibagi 3', '15 adalah bilangan prima', 'Hasil dari 9 × 9 adalah 81'], 'A,B,A', 3),
        Q('ISIAN', 'Hasil dari 15 + 27 = ....', null, '42'),
        Q('ESAI', 'Jelaskan dengan kata-katamu sendiri apa yang dimaksud dengan bilangan prima.', null, '', 5),
    ]);
    const tgl = nowDate(), skor = [90, 80, 75, 60, 85, 70];
    for (let i = 0; i < skor.length; i++) {
        const u = users[3 + i];
        await supabase.from('results').insert([{ student_name: u.name, mapel: 'DEMO-7', nilai: String(skor[i]), benar: Math.round(skor[i] / 100 * 6), salah: 6 - Math.round(skor[i] / 100 * 6), detail_jawaban: '[]', tanggal: tgl + '|' + (12 + i) + 'm 0s', kelas: '7A' }]);
        await supabase.from('activity').insert([{ student_name: u.name, exam_name: 'DEMO-7', status: 'Selesai', score: String(skor[i]), last_seen: `${nowTime()} (${12 + i}m 0s | 6/6 Soal)`, kelas: '7A' }]);
    }
    await supabase.from('config').upsert([{ key: 'sekolah', value: JSON.stringify({ nama_sekolah: 'Sekolah Demo CBT', singkatan: 'Demo', instansi_1: '', instansi_2: '', kabupaten: '', provinsi: '' }) }, { key: 'demo_seed', value: String(Date.now()) }], { onConflict: 'key' });
    clearQCache(); sekolahMap.clear(); khususMap.clear();
}
async function demoSiapkan(paksa) {
    if (!paksa && Date.now() - demoTerakhir < 60000) return;
    if (demoSibuk) return demoSibuk;
    demoSibuk = (async () => {
        try {
            const { data: row } = await supabase.from('config').select('value').eq('key', 'demo_seed').maybeSingle();
            const t = row ? parseInt(row.value) : 0;
            if (paksa || !t || Date.now() - t > 12 * 3600 * 1000) await demoIsi();
            demoTerakhir = Date.now();
        } finally { demoSibuk = null; }
    })();
    return demoSibuk;
}
// Fitur yang tidak boleh dipakai di demo: kirim WA sungguhan, pulihkan/impor cadangan, ganti password akun demo
app.use((req, res, next) => {
    if (!isDemo()) return next();
    const blok = (req.method !== 'GET' && /^\/api\/(admin\/pulihkan|account\/password)/.test(req.path)) || (req.path === '/api/admin/wa-kirim' && !(req.body && (req.body.dryRun || req.body.tes)));
    if (blok) return res.json({ status: 'error', message: 'Fitur ini dinonaktifkan pada versi demo.' });
    next();
});
app.post('/api/admin/demo-reset', ADMIN, wrap(async (req, res) => { if (!isDemo()) return res.status(404).json({ status: 'error' }); await demoSiapkan(true); res.json({ status: 'success' }); }));

// ============================================================
// 0. JALUR DARURAT (PEMULIHAN ADMIN) — wajib RECOVERY_KEY
// ============================================================
app.get('/api/admin/darurat', wrap(async (req, res) => {
    if (!RECOVERY_KEY) return res.status(403).send('<h3>Jalur darurat nonaktif.</h3><p>Set environment variable <b>RECOVERY_KEY</b> di Vercel lalu buka /api/admin/darurat?key=KUNCI_ANDA</p>');
    if (req.query.key !== RECOVERY_KEY) return res.status(403).send('Kunci pemulihan salah.');
    const { error } = await supabase.from('users').upsert({ username: 'admin', password: '123', name: 'Administrator Utama', role: 'admin', kelas: 'Admin', mapel: 'Semua' }, { onConflict: 'username' });
    if (error) return res.send('Gagal memulihkan admin: ' + error.message);
    res.send('<h1>BERHASIL!</h1><p>Akun admin dipulihkan. Username: <b>admin</b>, Password: <b>123</b>. Segera ganti password setelah login.</p>');
}));

// ============================================================
// 1. OTENTIKASI
// ============================================================
app.post('/api/login', wrap(async (req, res) => {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (!username || !password) return res.status(400).json({ status: 'error', message: 'Username dan password wajib diisi.' });
    // Akun penyedia aplikasi (kode sekolah "pusat"): dari env SUPERADMIN_USER / SUPERADMIN_PASS, tidak disimpan di database
    if (MULTI && curSk() === 'pusat') {
        const h = v => crypto.createHash('sha256').update(String(v)).digest();
        const okU = crypto.timingSafeEqual(h(username), h(SUPERADMIN_USER || '\u0000'));
        const okP = crypto.timingSafeEqual(h(password), h(SUPERADMIN_PASS || '\u0000'));
        if (!SUPERADMIN_USER || !SUPERADMIN_PASS || !okU || !okP) return res.status(401).json({ status: 'error', message: 'Username atau password salah!' });
        const su = { id: 0, name: 'Penyedia Aplikasi', username, role: 'superadmin', kelas: '', mapel: '', sk: 'pusat' };
        return res.json({ status: 'success', user: su, token: sign({ t: 'session', ...su }, 12 * 3600) });
    }
    if (isDemo()) await demoSiapkan();
    const { data } = await supabase.from('users').select('*').eq('username', username).eq('password', password).maybeSingle();
    if (!data) return res.status(401).json({ status: 'error', message: 'Username atau password salah!' });
    const role = String(data.role || 'siswa').toLowerCase();
    const user = { id: data.id, name: data.name, username: data.username, role, kelas: data.kelas || '', mapel: data.mapel || '', ...(MULTI ? { sk: curSk() } : {}) };
    // Satu akun satu perangkat: siswa yang sedang mengerjakan di perangkat A tidak bisa login dari perangkat B
    if (role === 'siswa' && SESI_AKTIF) {
        const dev = String(req.body.device_id || '').slice(0, 64);
        const { data: sess } = await supabase.from('exam_sessions').select('*').eq('student_name', data.name);
        for (const se of (sess || [])) {
            if (!se.device_id || se.device_id === dev) continue;
            const { data: act } = await supabase.from('activity').select('status').eq('student_name', data.name).eq('exam_name', se.mapel).maybeSingle();
            const st = (act && act.status) || '';
            if (st.startsWith('Mengerjakan')) {
                await supabase.from('exam_sessions').update({ percobaan: (se.percobaan || 0) + 1, percobaan_info: `${nowTime()} — Login dari perangkat lain (${String(req.body.device_info || '?').slice(0, 60)}, IP ${clientIp(req)})` }).eq('id', se.id);
                return res.json({ status: 'error', code: 'device', message: 'Akun ini sedang dipakai mengerjakan ujian di perangkat lain. Jika perangkatmu rusak/berganti, minta pengawas menekan "Reset perangkat".' });
            }
        }
    }
    const token = sign({ t: 'session', ...user }, role === 'siswa' ? 12 * 3600 : 24 * 3600);
    res.json({ status: 'success', user, token });
}));

app.get('/api/me', auth(), (req, res) => {
    const { t, exp, ...user } = req.user;
    res.json({ status: 'success', user });
});

// ============================================================
// 2. SISWA: CEK PIN, AMBIL SOAL, PING, SUBMIT
// ============================================================
// ============================================================
// ANTI JOKI: kunci perangkat, token pengawas, lokasi
// ============================================================
const clientIp = req => String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket.remoteAddress || '').split(',')[0].trim();

// Token pengawas: 6 karakter, berganti tiap TOKEN_MENIT menit, dihitung dari
// rahasia server + PIN (tidak perlu disimpan di database).
const TOKEN_MENIT = Math.max(2, parseInt(process.env.TOKEN_MENIT || '15'));
const TOKEN_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const tokenWindow = () => Math.floor(Date.now() / (TOKEN_MENIT * 60000));
function tokenFor(sch, w) {
    const h = crypto.createHmac('sha256', APP_SECRET).update(`tok|${sch.id}|${sch.pin}|${w}`).digest();
    let t = ''; for (let i = 0; i < 6; i++) t += TOKEN_CHARS[h[i] % TOKEN_CHARS.length];
    return t;
}
function cekToken(schs, input) {
    const v = String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const w = tokenWindow();
    return schs.some(s => tokenFor(s, w) === v || tokenFor(s, w - 1) === v); // token sebelumnya masih diterima (toleransi pergantian)
}
function jarakMeter(lat1, lng1, lat2, lng2) {
    const R = 6371000, r = d => d * Math.PI / 180;
    const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lng2 - lng1) / 2) ** 2;
    return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}
// Periode ujian (mis. "ASAS Ganjil 2026/2027"): membedakan hasil lama dan baru. Disimpan di config; kolom results.periode (lihat supabase-migration.sql)
const periodeCache = new Map(); // dibaca di setiap ping/kirim: cukup di-cache singkat agar tidak membebani database
const getPeriode = async () => {
    const k = curSk(), c = periodeCache.get(k);
    if (c && c.until > Date.now()) return c.data;
    const data = await getCfg('periode', { aktif: '', daftar: [] });
    periodeCache.set(k, { data, until: Date.now() + 15000 });
    return data;
};

// Sesi perangkat per siswa per paket (tabel exam_sessions, lihat supabase-migration.sql)
let SESI_AKTIF = true;
async function getSesi(studentName, mapel) {
    if (!SESI_AKTIF) return null;
    const { data, error } = await supabase.from('exam_sessions').select('*').eq('student_name', studentName).eq('mapel', mapel).maybeSingle();
    if (error) { if (/exam_sessions/.test(error.message || '')) SESI_AKTIF = false; return null; }
    return data;
}
async function cekPerangkat(req, mapel) {
    // null = boleh; objek = ditolak
    const sesi = await getSesi(req.user.name, mapel);
    const dev = String(req.body.device_id || '');
    if (!sesi || !sesi.device_id || sesi.device_id === dev) return { ok: true, sesi };
    return { ok: false, sesi }; // sesi sudah terikat ke satu perangkat: perangkat lain (atau tanpa device_id) ditolak
}

async function catatPercobaan(req, mapel, ket) {
    if (!SESI_AKTIF) return;
    const sesi = await getSesi(req.user.name, mapel);
    if (!sesi) return;
    const log = `${nowTime()} — ${ket}`;
    await supabase.from('exam_sessions').update({ percobaan: (sesi.percobaan || 0) + 1, percobaan_info: log }).eq('id', sesi.id);
}

// Batas waktu ujian dihitung SERVER (bukan jam/penyimpanan browser siswa): waktu mulai dicatat saat soal pertama diambil
const GRACE_PING = 20, GRACE_SUBMIT = 120; // detik toleransi (sinyal lambat / jeda ping)
const kunciMulai = (user, mapel) => `mulai|${user}|${mapel}`;
async function ambilMulai(user, mapel, { buat = false, elapsedKlien = 0, durasiDtk = 0 } = {}) {
    const k = kunciMulai(user, mapel);
    const { data: row } = await supabase.from('config').select('value').eq('key', k).maybeSingle();
    let t = 0; try { t = row && row.value ? JSON.parse(row.value).t : 0; } catch (e) { t = 0; }
    if (t > 0) return t;
    if (!buat) return 0;
    // Belum tercatat (mis. siswa sudah mengerjakan sebelum pembaruan ini): pakai lama pengerjaan versi klien, dibatasi durasi
    t = Date.now() - Math.max(0, Math.min(elapsedKlien, durasiDtk)) * 1000;
    await setCfg(k, { t });
    return t;
}
// Jawaban terakhir siswa disimpan di server (tiap ping) agar bisa dilanjutkan dari perangkat lain setelah "Reset perangkat"
const kunciJawab = (user, mapel) => `jawab|${user}|${mapel}`;
const hapusMulai = async (user, mapel) => {
    if (user) { await supabase.from('config').delete().in('key', [kunciMulai(user, mapel), kunciJawab(user, mapel)]); return; }
    await supabase.from('config').delete().like('key', 'mulai|%'); await supabase.from('config').delete().like('key', 'jawab|%');
};

function kelasCocokan(examCode, studentKelas) {
    // MTK-7A → hanya 7A | MTK-7 → semua kelas 7 | IPA → semua kelas
    const e = examCode.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    const s = studentKelas.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    const sMatch = s.match(/(\d+)([a-z]?)/);
    if (!sMatch) return e.includes(s);
    const [, sGrade, sLetter] = sMatch;
    if (sLetter && e.includes(sGrade + sLetter)) return true;
    const gradeOnlyRe = new RegExp(sGrade + '(?![a-z])');
    const hasClassLetter = new RegExp(sGrade + '[a-z]').test(e);
    return gradeOnlyRe.test(e) && !hasClassLetter;
}

// Sudah ada nilai tersimpan pada periode berjalan = ujian sudah dikumpulkan (tidak boleh dikerjakan ulang kecuali direset admin)
async function sudahKumpul(nama, mapel) {
    const per = (await getPeriode()).aktif || '';
    let q = supabase.from('results').select('nilai').eq('student_name', nama).eq('mapel', mapel);
    if (per) q = q.eq('periode', per);
    const { data } = await q.limit(1);
    return !!(data && data.length);
}

app.post('/api/siswa/cek-pin', SISWA, wrap(async (req, res) => {
    const pin = String(req.body.pin || '').trim();
    const studentName = req.user.name;
    const kelas = String(req.user.kelas || '').trim();
    let { data, error } = await supabase.from('schedules').select('*').eq('pin', pin).eq('status', 'Aktif');
    if (error || !data || data.length === 0) return res.json({ status: 'error', message: 'PIN salah atau ujian sudah ditutup.' });
    const sudahMulai = data.filter(jadwalSudahMulai);
    if (!sudahMulai.length) return res.json({ status: 'error', message: `Ujian belum dimulai. Jadwal mulai: ${infoMulai(data[0])}.` });
    data = sudahMulai;

    const allMapels = [];
    data.forEach(d => { if (d.mapel) d.mapel.split(',').forEach(m => { if (m.trim()) allMapels.push(m.trim()); }); });

    let mapelList = allMapels;
    if (kelas) {
        const cocok = allMapels.filter(m => kelasCocokan(m, kelas));
        if (cocok.length) mapelList = cocok;
        else if (!allMapels.every(m => !/\d/.test(m.replace(/[^a-zA-Z0-9]/g, '')))) {
            return res.json({ status: 'error', message: `Paket soal pada PIN ini tidak tersedia untuk kelas ${kelas}.` });
        }
    }
    const mapel = mapelList.join(', ');

    const { data: actData } = await supabase.from('activity').select('status').eq('student_name', studentName).eq('exam_name', mapel);
    if (actData && actData.length) {
        if (actData.some(a => a.status && a.status.includes('Terkunci'))) return res.json({ status: 'locked', message: 'Akun Anda terkunci karena pelanggaran. Hubungi guru/pengawas untuk membuka akses, lalu masuk kembali.' });
        if (actData.some(a => a.status === 'Selesai')) return res.json({ status: 'finished', message: 'Anda sudah menyelesaikan ujian ini. Hasil telah tersimpan.' });
    }
    if (await sudahKumpul(studentName, mapel)) return res.json({ status: 'finished', message: 'Anda sudah menyelesaikan ujian ini. Hasil telah tersimpan.' });

    const questions = await getQuestionsSiswa(req.user.username, mapel);
    if (!questions.length) return res.json({ status: 'error', message: 'Paket soal untuk kelas Anda belum tersedia pada PIN ini.' });

    const durasi = data.reduce((s, d) => s + parseInt(d.durasi || 0), 0) || 60;
    const acakSoal = data.some(d => d.acak_soal === true);
    const acakOpsi = data.some(d => d.acak_opsi === true);
    const tanggal = (data[0].tanggal || '').split('|');
    const wajibToken = data.some(d => d.wajib_token === true);
    const wajibLokasi = data.some(d => d.wajib_lokasi === true);
    const exam = { mapel, durasi, jumlah_soal: questions.length, acak_soal: acakSoal, acak_opsi: acakOpsi, wajib_token: wajibToken, wajib_lokasi: wajibLokasi, tanggal: tanggal[0] || '', jam: tanggal[1] || '', resume: !!(actData && actData.length) };
    const ticket = sign({ t: 'exam', u: req.user.username, mapel, durasi, acakSoal, acakOpsi, sids: data.map(d => d.id) }, (durasi + 24 * 60) * 60);
    res.json({ status: 'success', exam, ticket });
}));

app.post('/api/siswa/get-soal', SISWA, wrap(async (req, res) => {
    const tk = readTicket(req);
    if (!tk) return res.status(403).json({ status: 'error', message: 'Tiket ujian tidak valid. Masukkan PIN kembali.' });
    // Tiket lama (sebelum pembaruan) tidak membawa id jadwal → lewati pemeriksaan token/lokasi
    const { data: schs } = tk.sids ? await supabase.from('schedules').select('*').in('id', tk.sids) : { data: null };
    const aktifSemua = (schs || []).filter(s => s.status === 'Aktif');
    const aktif = aktifSemua.filter(jadwalSudahMulai);
    if (tk.sids && aktifSemua.length && !aktif.length) return res.json({ status: 'error', code: 'notstarted', message: `Ujian belum dimulai. Jadwal mulai: ${infoMulai(aktifSemua[0])}.` });
    if (tk.sids && !aktif.length) return res.json({ status: 'error', code: 'closed', message: 'Ujian sudah ditutup oleh pengawas.' });

    // 1) Token pengawas
    if (aktif.some(s => s.wajib_token === true) && !cekToken(aktif.filter(s => s.wajib_token === true), req.body.token)) {
        return res.json({ status: 'error', code: 'token', message: 'Token salah atau sudah kedaluwarsa. Lihat token terbaru di layar pengawas.' });
    }

    // 2) Lokasi (jika diwajibkan dan koordinat sekolah sudah diisi)
    let lokasi = null;
    if (aktif.some(s => s.wajib_lokasi === true)) {
        const sk = await getSekolah();
        const L = req.body.lokasi || {};
        if (!isFinite(L.lat) || !isFinite(L.lng)) return res.json({ status: 'error', code: 'lokasi', message: 'Ujian ini hanya bisa dikerjakan di sekolah. Izinkan akses lokasi (GPS) lalu coba lagi.' });
        const sLat = parseFloat(sk.lat), sLng = parseFloat(sk.lng), radius = parseFloat(sk.radius_m) || 300;
        const akurasi = Math.round(Math.max(0, parseFloat(L.acc) || 0));
        if (isFinite(sLat) && isFinite(sLng)) {
            const jarak = jarakMeter(sLat, sLng, +L.lat, +L.lng);
            lokasi = { lat: +L.lat, lng: +L.lng, jarak, akurasi };
            // Ditolak hanya bila yakin berada di luar radius (jarak dikurangi ketidakpastian GPS)
            if (jarak - akurasi > radius) {
                const km = jarak >= 1000 ? (jarak / 1000).toFixed(1).replace('.', ',') + ' km' : jarak + ' m';
                await catatPercobaan(req, tk.mapel, `Lokasi di luar sekolah (${km})`);
                return res.json({ status: 'error', code: 'lokasi', message: `Kamu terdeteksi berada ${km} dari sekolah. Ujian ini hanya bisa dikerjakan di sekolah.` });
            }
        } else lokasi = { lat: +L.lat, lng: +L.lng, jarak: null, akurasi };
    }

    // 3) Satu akun satu perangkat
    const dev = String(req.body.device_id || '').slice(0, 64);
    const cek = await cekPerangkat(req, tk.mapel);
    if (!cek.ok) {
        await catatPercobaan(req, tk.mapel, `Perangkat lain (${String(req.body.device_info || '?').slice(0, 60)}, IP ${clientIp(req)})`);
        return res.json({ status: 'error', code: 'device', message: 'Akun ini sedang dipakai di perangkat lain untuk ujian ini. Jika perangkatmu rusak/berganti, minta pengawas menekan "Reset perangkat".' });
    }
    if (SESI_AKTIF && dev) {
        const row = { student_name: req.user.name, username: req.user.username, kelas: req.user.kelas || '-', mapel: tk.mapel, device_id: dev, device_info: String(req.body.device_info || '').slice(0, 120), ip: clientIp(req), lokasi: lokasi ? JSON.stringify(lokasi) : null, updated_at: new Date().toISOString() };
        if (cek.sesi) await supabase.from('exam_sessions').update(row).eq('id', cek.sesi.id);
        else { const { error } = await supabase.from('exam_sessions').insert([row]); if (error && /exam_sessions/.test(error.message || '')) SESI_AKTIF = false; }
    }
    const questions = await getQuestionsSiswa(req.user.username, tk.mapel);
    // Waktu mulai: percobaan baru (belum ada aktivitas) memulai dari sekarang; melanjutkan memakai waktu mulai yang sudah tercatat
    const durDtk = (parseInt(tk.durasi) || 60) * 60;
    const { data: adaAct } = await supabase.from('activity').select('id').eq('student_name', req.user.name).eq('exam_name', tk.mapel).maybeSingle();
    if (!adaAct) await hapusMulai(req.user.username, tk.mapel);
    const t0 = await ambilMulai(req.user.username, tk.mapel, { buat: true, elapsedKlien: adaAct ? (parseInt(req.body.elapsed) || 0) : 0, durasiDtk: durDtk });
    const sisa = Math.max(0, durDtk - Math.floor((Date.now() - t0) / 1000));
    let jawaban = {};
    if (adaAct) { const sv = await getCfg(kunciJawab(req.user.username, tk.mapel), { a: {} }); jawaban = (sv && sv.a && typeof sv.a === 'object') ? sv.a : {}; }
    res.json({ status: 'success', questions: questions.map(sanitizeQuestion), sisa, jawaban });
}));

const jawabTerakhir = new Map(); // jawaban terakhir yang sudah ditulis ke config (hindari tulis ulang bila tidak berubah)
const rtCache = new Map(); // cache singkat layar Pemantauan (beberapa tab admin = satu query)
app.post('/api/siswa/ping', SISWA, wrap(async (req, res) => {
    const tk = readTicket(req);
    if (!tk) return res.status(403).json({ status: 'error' });
    if (!(await cekPerangkat(req, tk.mapel)).ok) return res.json({ status: 'device_locked' });
    const durDtk = (parseInt(tk.durasi) || 60) * 60;
    const t0 = await ambilMulai(req.user.username, tk.mapel, { buat: true, elapsedKlien: parseInt(req.body.elapsed) || 0, durasiDtk: durDtk });
    if (Date.now() > t0 + (durDtk + GRACE_PING) * 1000) return res.json({ status: 'expired' }); // waktu habis: jawaban baru tidak dinilai lagi
    { const aj = req.body.answers; if (aj && typeof aj === 'object' && Object.keys(aj).length) { const js = JSON.stringify(aj); const kj = kunciJawab(req.user.username, tk.mapel); if (js.length < 200000 && jawabTerakhir.get(kj) !== js) { await setCfg(kj, { a: aj }); if (jawabTerakhir.size > 3000) jawabTerakhir.clear(); jawabTerakhir.set(kj, js); } } }
    const name = req.user.name;
    const { data: cur } = await supabase.from('activity').select('status').eq('student_name', name).eq('exam_name', tk.mapel).maybeSingle();
    const curStatus = (cur && cur.status) || '';
    if (curStatus.includes('Terkunci') || curStatus === 'Selesai') return res.json({ status: 'protected', state: curStatus });
    if (await sudahKumpul(name, tk.mapel)) return res.json({ status: 'protected', state: 'Selesai' });

    const questions = await getQuestionsSiswa(req.user.username, tk.mapel);
    const r = scoreExam(questions, req.body.answers || {});
    const elapsed = Math.max(0, parseInt(req.body.elapsed || 0));
    const keepWarning = curStatus.includes('Peringatan') || curStatus.includes('Curang');
    const payload = { student_name: name, exam_name: tk.mapel, status: keepWarning ? curStatus : 'Mengerjakan', score: r.nilai, last_seen: `${nowTime()} (${fmtDur(elapsed)} | ${r.terjawab}/${r.total} Soal)` };
    const { error } = await supabase.from('activity').upsert({ ...payload, kelas: req.user.kelas || '-' }, { onConflict: 'student_name,exam_name' });
    if (error) await supabase.from('activity').upsert(payload, { onConflict: 'student_name,exam_name' });
    res.json({ status: 'success', state: payload.status });
}));

app.post('/api/siswa/submit', SISWA, wrap(async (req, res) => {
    const tk = readTicket(req);
    if (!tk) return res.status(403).json({ status: 'error', message: 'Tiket ujian tidak valid.' });
    if (!(await cekPerangkat(req, tk.mapel)).ok) {
        await catatPercobaan(req, tk.mapel, `Perangkat lain mencoba mengumpulkan (IP ${clientIp(req)})`);
        return res.json({ status: 'error', code: 'device', message: 'Jawaban ditolak: akun ini terdaftar di perangkat lain untuk ujian ini. Hubungi pengawas.' });
    }
    const name = req.user.name;
    const isCurang = req.body.is_curang === true || req.body.is_curang === 'true';
    if (!isCurang && await sudahKumpul(name, tk.mapel)) return res.json({ status: 'success', skipped: true, show_score: false, nilai: null }); // sudah dikumpulkan: tidak menimpa nilai
    const questions = await getQuestionsSiswa(req.user.username, tk.mapel);
    const r = scoreExam(questions, req.body.answers || {});
    // Dikumpulkan lewat batas waktu server: nilai dibatasi pada skor terakhir yang tercatat sebelum waktu habis
    const durDtk = (parseInt(tk.durasi) || 60) * 60;
    const t0 = await ambilMulai(req.user.username, tk.mapel, { buat: false });
    const terlambat = t0 > 0 && Date.now() > t0 + (durDtk + GRACE_SUBMIT) * 1000;
    if (terlambat) {
        const { data: ak } = await supabase.from('activity').select('score').eq('student_name', req.user.name).eq('exam_name', tk.mapel).maybeSingle();
        const sk = ak ? parseFloat(String(ak.score).split('|')[0]) : NaN;
        r.nilai = Number.isFinite(sk) ? Math.min(Number(r.nilai), sk) : 0;
    }
    const elapsed = Math.min(Math.max(0, parseInt(req.body.elapsed || 0)), terlambat ? durDtk : 1e9);
    const durasiTxt = `${fmtDur(elapsed)} | ${r.terjawab}/${r.total} Soal${terlambat ? ' | Terlambat' : ''}`;

    const per = (await getPeriode()).aktif || '';
    const { data: existing } = await (per ? supabase.from('results').select('nilai').eq('student_name', name).eq('mapel', tk.mapel).eq('periode', per) : supabase.from('results').select('nilai').eq('student_name', name).eq('mapel', tk.mapel)).maybeSingle();
    if (isCurang && existing && Number(existing.nilai) >= Number(r.nilai)) return res.json({ status: 'success', skipped: true });
    if (existing) { let dq = supabase.from('results').delete().eq('student_name', name).eq('mapel', tk.mapel); if (per) dq = dq.eq('periode', per); await dq; }

    const row = { student_name: name, mapel: tk.mapel, nilai: r.nilai, benar: r.benar, salah: r.salah, detail_jawaban: JSON.stringify(r.detail), tanggal: nowDate() + '|' + durasiTxt, kelas: req.user.kelas || '-' };
    if (per) row.periode = per;
    const { error: insErr } = await withOptionalCols(p => supabase.from('results').insert([p]), row, ['kelas']);
    if (insErr) return res.json({ status: 'error', message: 'Gagal simpan: ' + insErr.message });

    await supabase.from('config').delete().eq('key', kunciJawab(req.user.username, tk.mapel)); // jawaban sementara tidak diperlukan lagi
    const act = { status: isCurang ? 'Curang (Terkunci)' : 'Selesai', score: r.nilai, last_seen: `${nowTime()} (${durasiTxt})` };
    const { data: hasAct } = await supabase.from('activity').select('id').eq('student_name', name).eq('exam_name', tk.mapel).maybeSingle();
    if (hasAct) await supabase.from('activity').update(act).eq('student_name', name).eq('exam_name', tk.mapel);
    else await withOptionalCols(p => supabase.from('activity').insert([p]), { student_name: name, exam_name: tk.mapel, kelas: req.user.kelas || '-', ...act }, ['kelas']);

    res.json({ status: 'success', show_score: SHOW_SCORE_TO_STUDENT, nilai: SHOW_SCORE_TO_STUDENT ? r.nilai : null, terjawab: r.terjawab, total: r.total });
}));

app.post('/api/siswa/flag-curang', SISWA, wrap(async (req, res) => {
    const tk = readTicket(req);
    if (!tk) return res.status(403).json({ status: 'error' });
    // perangkat lain yang terbukti berbeda ditolak; permintaan tanpa device_id (klien lama) tetap dicatat agar pelanggaran tidak hilang
    if (req.body.device_id && !(await cekPerangkat(req, tk.mapel)).ok) return res.json({ status: 'device_locked' });
    const count = parseInt(req.body.count) || 1;
    const statusText = count >= 4 ? 'Curang (Terkunci)' : `Mengerjakan (Peringatan ${count}x)`;
    const upd = { status: statusText };
    if (req.body.answers) {
        // sertakan progres terakhir agar pengawas melihat kondisi saat pelanggaran
        const r = scoreExam(await getQuestionsSiswa(req.user.username, tk.mapel), req.body.answers);
        upd.score = r.nilai;
        upd.last_seen = `${nowTime()} (${fmtDur(Math.max(0, parseInt(req.body.elapsed || 0)))} | ${r.terjawab}/${r.total} Soal)`;
    }
    await supabase.from('activity').update(upd).eq('student_name', req.user.name).eq('exam_name', tk.mapel);
    res.json({ status: 'success' });
}));

// ============================================================
// 3. PUBLIK: LIVE SCORE (tanpa data sensitif)
// ============================================================
// PUBLIC_SCORE: 'on' (default) = skor sementara & akhir tampil
//               'final' = skor hanya tampil setelah siswa selesai
//               'off'  = papan skor dimatikan
const PUBLIC_SCORE = ['on', 'final', 'off'].includes(process.env.PUBLIC_SCORE) ? process.env.PUBLIC_SCORE : 'on';
app.get('/api/public/config', (req, res) => res.json({ live_score: PUBLIC_SCORE, multi: MULTI, sekolah: MULTI ? curSk() : 'utama', demo: isDemo() ? DEMO_AKUN : null, ...(MULTI ? { pusat_siap: { user: !!SUPERADMIN_USER, pass: !!SUPERADMIN_PASS } } : {}) }));

// ============================================================
// PROFIL SEKOLAH (nama, alamat, kepala sekolah, logo) — untuk
// tampilan aplikasi & kop surat. Disimpan di tabel `config`
// (key = 'sekolah'), logo sebagai data URL yang sudah dikompres.
// ============================================================
const SEKOLAH_DEFAULT = {
    nama_sekolah: 'SMP Negeri 2 Soyo Jaya', singkatan: 'Spenda', npsn: '',
    instansi_1: 'PEMERINTAH KABUPATEN MOROWALI UTARA', instansi_2: 'DINAS PENDIDIKAN DAN KEBUDAYAAN',
    alamat: '', kecamatan: 'Soyo Jaya', kabupaten: 'Morowali Utara', provinsi: 'Sulawesi Tengah', kode_pos: '',
    telepon: '', email: '', website: '', kepala_sekolah: '', nip_kepala: '', tahun_pelajaran: '', tempat_ttd: '', lat: '', lng: '', radius_m: '300',
    logo_sekolah: '', logo_pemda: '', updated_at: 0,
};
const SEKOLAH_FIELDS = Object.keys(SEKOLAH_DEFAULT).filter(k => !['logo_sekolah', 'logo_pemda', 'updated_at'].includes(k));
const sekolahMap = new Map();
async function getSekolah() {
    const ck = sekolahMap.get(curSk()); if (ck && ck.until > Date.now()) return ck.data;
    let data = { ...SEKOLAH_DEFAULT };
    if (MULTI && curSk() !== 'utama') { const inf = await infoSekolah(curSk()); data = { ...data, nama_sekolah: (inf && inf.nama) || 'Sekolah', singkatan: '', instansi_1: '', instansi_2: '', kecamatan: '', kabupaten: '', provinsi: '', alamat: '', kepala_sekolah: '', nip_kepala: '' }; }
    try {
        const { data: row } = await supabase.from('config').select('*').eq('key', 'sekolah').maybeSingle();
        if (row && row.value) data = { ...data, ...JSON.parse(row.value) };
    } catch (e) { /* tabel config belum ada → pakai bawaan */ }
    sekolahMap.set(curSk(), { data, until: Date.now() + 60 * 1000 });
    return data;
}
const DATA_URL_RE = /^data:image\/(png|jpeg|webp|svg\+xml);base64,([A-Za-z0-9+/=]+)$/;

app.get('/api/public/sekolah', wrap(async (req, res) => {
    const s = await getSekolah();
    const { logo_sekolah, logo_pemda, logo_app, logo_app_192, ...rest } = s;
    res.set('Cache-Control', 'no-cache');
    res.json({ ...rest, has_logo_sekolah: !!logo_sekolah, has_logo_pemda: !!logo_pemda, has_logo_app: !!logo_app });
}));

// Gambar logo: /api/public/logo (sekolah) atau /api/public/logo?jenis=pemda
app.get('/api/public/logo', wrap(async (req, res) => {
    const s = await getSekolah();
    const src = req.query.jenis === 'pemda' ? s.logo_pemda : s.logo_sekolah;
    const m = String(src || '').match(DATA_URL_RE);
    if (!m) return req.query.jenis === 'pemda' ? res.status(404).end() : res.redirect(302, '/logo-sekolah.png');
    res.set('Content-Type', 'image/' + m[1]);
    res.set('Cache-Control', 'public, max-age=300');
    res.send(Buffer.from(m[2], 'base64'));
}));

// Ikon aplikasi (tab browser, layar HP): memakai gambar yang diunggah admin di Profil sekolah.
// Jika belum diunggah, dipakai file bawaan /icon-192.png dan /icon-512.png.
app.get('/api/public/icon', wrap(async (req, res) => {
    const size = req.query.size === '512' ? 512 : 192;
    const s = await getSekolah();
    const src = size === 512 ? s.logo_app : (s.logo_app_192 || s.logo_app);
    const m = String(src || '').match(DATA_URL_RE);
    if (!m) { res.set('Cache-Control', 'no-cache'); return res.redirect(302, `/icon-${size}.png`); }
    res.set('Content-Type', 'image/' + m[1]);
    res.set('Cache-Control', 'public, max-age=300');
    res.send(Buffer.from(m[2], 'base64'));
}));
app.get('/api/public/manifest', wrap(async (req, res) => {
    const s = await getSekolah();
    const v = s.updated_at || 0, custom = !!s.logo_app;
    const src = sz => custom ? `/api/public/icon?size=${sz}&v=${v}` : `/icon-${sz}.png`;
    res.set('Content-Type', 'application/manifest+json');
    res.set('Cache-Control', 'no-cache');
    res.json({
        name: 'CBT SMP Negeri 2 Soyo Jaya', short_name: 'CBT Spenda',
        description: 'Ujian berbasis komputer & smartphone SMP Negeri 2 Soyo Jaya',
        start_url: '/', display: 'standalone', background_color: '#F3F5F9', theme_color: '#14306B',
        icons: [{ src: src(192), sizes: '192x192', type: 'image/png', purpose: 'any' }, { src: src(512), sizes: '512x512', type: 'image/png', purpose: 'any' }],
    });
}));

// ============================================================
// CADANGAN & PEMULIHAN DATA (pindah akun/proyek Supabase)
// Diambil per tabel per halaman agar tidak melewati batas ukuran
// permintaan Vercel (±4,5 MB). Gambar soal diambil sedikit-sedikit.
// ============================================================
const TABEL_CADANGAN = { users: 'id', schedules: 'id', questions: 'id', media: 'id', results: 'id', activity: 'id', exam_sessions: 'id', config: 'key' };
const tabelTidakAda = e => e && /(does not exist|schema cache|relation)/i.test(e.message || '') && !/column/i.test(e.message || '');
app.get('/api/admin/cadangan/:tabel', ADMIN, wrap(async (req, res) => {
    const t = req.params.tabel, key = TABEL_CADANGAN[t];
    if (!key) return res.status(400).json({ status: 'error', message: 'Tabel tidak dikenal' });
    const from = Math.max(0, parseInt(req.query.from) || 0), n = Math.min(1000, Math.max(1, parseInt(req.query.n) || 500));
    const { data, error } = await supabase.from(t).select('*').order(key, { ascending: true }).range(from, from + n - 1);
    if (error) return tabelTidakAda(error) ? res.json({ status: 'success', rows: [], selesai: true, catatan: 'tabel belum ada' }) : res.json({ status: 'error', message: error.message });
    res.json({ status: 'success', rows: data || [], selesai: (data || []).length < n });
}));
app.post('/api/admin/pulihkan/:tabel', ADMIN, wrap(async (req, res) => {
    const t = req.params.tabel, key = TABEL_CADANGAN[t];
    if (!key) return res.status(400).json({ status: 'error', message: 'Tabel tidak dikenal' });
    let rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    if (req.body.kosongkan) {
        const { error } = await supabase.from(t).delete().neq(key, key === 'id' && t !== 'media' ? -1 : '___');
        if (error) return res.json({ status: 'error', message: `Gagal mengosongkan ${t}: ${error.message}` });
    }
    // Kolom lama yang tidak ada di tabel baru dibuang otomatis
    const dibuang = [];
    for (let i = 0; rows.length && i < 15; i++) {
        const { error } = await supabase.from(t).upsert(rows, { onConflict: key });
        if (!error) break;
        const m = (error.message || '').match(/Could not find the '([^']+)' column/i) || (error.message || '').match(/column "([^"]+)" of relation/i);
        if (!m) return res.json({ status: 'error', message: `${t}: ${error.message}` });
        dibuang.push(m[1]); rows = rows.map(r => { const c = { ...r }; delete c[m[1]]; return c; });
    }
    res.json({ status: 'success', n: rows.length, dibuang });
}));
app.post('/api/admin/pulihkan-selesai', ADMIN, wrap(async (req, res) => {
    // Nomor id berikutnya dilanjutkan dari data yang dipulihkan
    const { error } = await supabase.rpc('cbt_reset_sequences');
    clearQCache(); mediaCache.clear();
    res.json({ status: 'success', peringatan: error ? 'Fungsi cbt_reset_sequences belum ada — jalankan supabase-schema-lengkap.sql. (' + error.message + ')' : '' });
}));

// ============================================================
// KEEP-ALIVE: dipanggil Vercel Cron setiap hari agar proyek
// Supabase gratis tidak dijeda saat lama tidak ada ujian.
// Buka /api/keep-alive di browser untuk cek koneksi database.
// ============================================================
function jenisKunci(k) {
    if (/^sb_secret_/.test(k)) return 'secret';
    if (/^sb_publishable_/.test(k)) return 'publishable';
    try { return JSON.parse(Buffer.from(k.split('.')[1], 'base64').toString()).role || 'tidak dikenal'; } catch (e) { return 'tidak dikenal'; }
}
app.get('/api/keep-alive', wrap(async (req, res) => {
    const t0 = Date.now();
    const { count, error } = await supabase.from('users').select('id', { count: 'exact', head: true });
    const kunci = jenisKunci(SUPABASE_KEY);
    res.set('Cache-Control', 'no-store');
    res.json({
        status: error ? 'error' : 'ok',
        database: error ? 'GAGAL: ' + error.message : 'terhubung',
        proyek: (SUPABASE_URL.match(/https:\/\/([^.]+)\./) || [])[1] || SUPABASE_URL,
        jumlah_pengguna: error ? null : count,
        jenis_kunci: kunci,
        peringatan: ['secret', 'service_role'].includes(kunci) ? '' : 'SUPABASE_KEY sebaiknya memakai Secret key (bukan publishable/anon). Dengan tabel ber-RLS, kunci publishable tidak bisa membaca data.',
        waktu_ms: Date.now() - t0,
    });
}));

// ============================================================
// GAMBAR SOAL (tanpa Google Drive) — disimpan di tabel `media`
// Gambar sudah dikompres di browser (maks ±1280 px) sebelum dikirim.
// URL: /api/media/<id acak>  — di-cache browser & CDN Vercel.
// ============================================================
const MEDIA_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;
const mediaCache = new Map();
app.post('/api/admin/media', STAFF, wrap(async (req, res) => {
    const m = String(req.body.data || '').match(MEDIA_RE);
    if (!m) return res.json({ status: 'error', message: 'Format gambar harus PNG, JPG, WEBP, atau GIF.' });
    if (m[2].length > 2.5 * 1024 * 1024) return res.json({ status: 'error', message: 'Gambar terlalu besar (maks ±1,8 MB setelah dikompres).' });
    const id = crypto.randomUUID().replace(/-/g, '');
    const { error } = await supabase.from('media').insert([{ id, mime: m[1], data: m[2], size: Math.round(m[2].length * 0.75), uploader: req.user.username }]);
    if (error) {
        const missing = /media/.test(error.message || '') && /(exist|schema cache|relation)/i.test(error.message || '');
        return res.json({ status: 'error', message: missing ? 'Tabel "media" belum ada. Jalankan file supabase-migration.sql di Supabase lalu coba lagi.' : error.message });
    }
    res.json({ status: 'success', url: '/api/media/' + id });
}));
app.get('/api/media/:id', wrap(async (req, res) => {
    const id = String(req.params.id || '').replace(/[^a-f0-9]/g, '').slice(0, 40);
    let row = mediaCache.get(id);
    if (!row) {
        const { data } = await supabase.from('media').select('mime,data').eq('id', id).maybeSingle();
        if (!data) return res.status(404).end();
        row = { mime: data.mime, buf: Buffer.from(data.data, 'base64') };
        if (mediaCache.size > 200) mediaCache.delete(mediaCache.keys().next().value);
        mediaCache.set(id, row);
    }
    res.set('Content-Type', row.mime);
    res.set('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
    res.send(row.buf);
}));

app.put('/api/admin/sekolah', ADMIN, wrap(async (req, res) => {
    const cur = await getSekolah();
    const next = { ...cur };
    SEKOLAH_FIELDS.forEach(k => { if (req.body[k] !== undefined) next[k] = String(req.body[k] || '').trim().slice(0, 300); });
    if (!next.nama_sekolah) return res.json({ status: 'error', message: 'Nama sekolah wajib diisi.' });
    for (const k of ['logo_sekolah', 'logo_pemda', 'logo_app', 'logo_app_192']) {
        if (req.body[k] === undefined) continue;
        const v = String(req.body[k] || '');
        if (v === '') { next[k] = ''; continue; }
        if (!DATA_URL_RE.test(v)) return res.json({ status: 'error', message: 'Format logo harus PNG, JPG, WEBP, atau SVG.' });
        if (v.length > 700 * 1024) return res.json({ status: 'error', message: 'Ukuran logo terlalu besar (maks ±500 KB).' });
        next[k] = v;
    }
    next.updated_at = Date.now();
    const { error } = await supabase.from('config').upsert({ key: 'sekolah', value: JSON.stringify(next) }, { onConflict: 'key' });
    if (error) {
        const missing = /config/.test(error.message || '') && /(exist|schema cache|relation)/i.test(error.message || '');
        return res.json({ status: 'error', message: missing ? 'Tabel "config" belum ada. Jalankan file supabase-migration.sql di Supabase (SQL Editor) lalu coba lagi.' : error.message });
    }
    sekolahMap.delete(curSk());
    res.json({ status: 'success', updated_at: next.updated_at });
}));

app.get('/api/public/live-score', wrap(async (req, res) => {
    if (PUBLIC_SCORE === 'off') return res.status(403).json({ status: 'off', message: 'Papan skor dinonaktifkan oleh sekolah.' });
    const data = await ambilSemua(() => supabase.from('activity').select('*').order('id', { ascending: true }));
    res.set('Cache-Control', 'no-store');
    res.json((data || []).map(a => {
        const selesai = a.status === 'Selesai';
        const m = String(a.last_seen || '').match(/\|\s*(\d+)\/(\d+)/);
        return {
            student_name: a.student_name, kelas: a.kelas || '-', exam_name: a.exam_name,
            // Status pelanggaran (peringatan/terkunci) tidak ditampilkan ke publik
            status: selesai ? 'Selesai' : 'Mengerjakan',
            score: (PUBLIC_SCORE === 'final' && !selesai) ? null : (a.score === null || a.score === undefined ? null : parseFloat(String(a.score).split('|')[0])),
            done: m ? +m[1] : null, total: m ? +m[2] : null,
        };
    }));
}));

// ============================================================
// 4. DASHBOARD & MONITORING (admin + guru)
// ============================================================
// Supabase membatasi satu permintaan maksimal 1000 baris: ambil bertahap supaya seluruh bank soal terbaca.
async function semuaSoal(kolom) {
    const hasil = [];
    for (let dari = 0; ; dari += 1000) {
        const { data, error } = await supabase.from('questions').select(kolom).order('id', { ascending: true }).range(dari, dari + 999);
        if (error) break;
        hasil.push(...(data || []));
        if (!data || data.length < 1000) break;
    }
    return hasil;
}
// Versi umum: buat = () => query (dengan order yang stabil); dibaca per 1000 baris sampai habis.
async function ambilSemua(buat) {
    const hasil = [];
    for (let dari = 0; ; dari += 1000) {
        const { data, error } = await buat().range(dari, dari + 999);
        if (error) break;
        hasil.push(...(data || []));
        if (!data || data.length < 1000) break;
    }
    return hasil;
}
app.get('/api/admin/stats', STAFF, wrap(async (req, res) => {
    const [{ count: cSiswa }, { count: cGuru }, { data: qs }] = await Promise.all([
        supabase.from('users').select('*', { count: 'exact', head: true }).eq('role', 'siswa'),
        supabase.from('users').select('*', { count: 'exact', head: true }).eq('role', 'guru'),
        semuaSoal('id, exam_id').then(data => ({ data })),
    ]);
    res.json({ total_siswa: cSiswa || 0, total_guru: cGuru || 0, total_soal: (qs || []).length, total_paket: new Set((qs || []).map(q => q.exam_id)).size });
}));

// Menutup otomatis ujian siswa yang waktunya sudah habis tetapi tidak pernah mengirim (aplikasi ditutup, HP mati, dll.).
// Dijalankan saat pemantauan dibuka: jawaban terakhir yang tersimpan di server dinilai dan disimpan sebagai hasil.
async function tutupOtomatis(rows) {
    const calon = rows.filter(a => a.status && a.status.startsWith('Mengerjakan')).slice(0, 5);
    if (!calon.length) return;
    const [{ data: sch }, { data: us }] = await Promise.all([
        supabase.from('schedules').select('mapel, durasi'),
        ambilSemua(() => supabase.from('users').select('username, name, kelas, role').in('name', [...new Set(calon.map(a => a.student_name))]).order('id', { ascending: true })).then(data => ({ data })),
    ]);
    const per = (await getPeriode()).aktif || '';
    for (const a of calon) {
        try {
            const parts = String(a.exam_name || '').split(',').map(x => x.trim()).filter(Boolean);
            const durMenit = (sch || []).filter(x => String(x.mapel || '').split(',').some(m => parts.includes(m.trim()))).reduce((t, x) => t + (parseInt(x.durasi) || 0), 0);
            if (!durMenit) continue;
            const cocok = (us || []).filter(u => u.name === a.student_name && (!a.kelas || a.kelas === '-' || u.kelas === a.kelas) && (!u.role || u.role === 'siswa'));
            if (cocok.length !== 1) continue; // nama ganda: tidak ditebak
            const username = cocok[0].username, durDtk = durMenit * 60;
            const t0 = await ambilMulai(username, a.exam_name, { buat: false });
            if (!(t0 > 0) || Date.now() <= t0 + (durDtk + GRACE_SUBMIT) * 1000) continue; // belum melewati batas waktu
            const { data: sdh } = await (per ? supabase.from('results').select('id').eq('student_name', a.student_name).eq('mapel', a.exam_name).eq('periode', per) : supabase.from('results').select('id').eq('student_name', a.student_name).eq('mapel', a.exam_name)).limit(1);
            if (sdh && sdh.length) continue; // sudah punya nilai (diselaraskan di tempat lain)
            const sv = await getCfg(kunciJawab(username, a.exam_name), { a: {} });
            const jawab = (sv && sv.a && typeof sv.a === 'object') ? sv.a : {};
            const questions = await getQuestionsSiswa(username, a.exam_name);
            if (!questions.length) continue;
            const r = scoreExam(questions, jawab);
            const sk = parseFloat(String(a.score).split('|')[0]);
            r.nilai = Number.isFinite(sk) ? Math.min(Number(r.nilai), sk) : Number(r.nilai); // paling tinggi skor terakhir yang tercatat sebelum waktu habis
            const durasiTxt = `${fmtDur(durDtk)} | ${r.terjawab}/${r.total} Soal | Ditutup otomatis`;
            const row = { student_name: a.student_name, mapel: a.exam_name, nilai: r.nilai, benar: r.benar, salah: r.salah, detail_jawaban: JSON.stringify(r.detail), tanggal: nowDate() + '|' + durasiTxt, kelas: a.kelas || '-' };
            if (per) row.periode = per;
            const { error } = await withOptionalCols(p => supabase.from('results').insert([p]), row, ['kelas']);
            if (error) continue;
            await supabase.from('config').delete().eq('key', kunciJawab(username, a.exam_name));
            const upd = { status: 'Selesai', score: r.nilai, last_seen: `${nowTime()} (${durasiTxt})` };
            await supabase.from('activity').update(upd).eq('student_name', a.student_name).eq('exam_name', a.exam_name);
            Object.assign(a, upd);
        } catch (e) { /* dilewati; dicoba lagi pada penyegaran berikutnya */ }
    }
}

const lastSelaras = new Map();
app.get('/api/admin/recent-activity', STAFF, wrap(async (req, res) => {
    const ckRt = curSk() + '|' + (req.query.v || ''), hitRt = rtCache.get(ckRt);
    if (hitRt && Date.now() - hitRt.t < 4000) return res.json(hitRt.body);
    const data = await ambilSemua(() => supabase.from('activity').select('*').order('last_seen', { ascending: false }).order('id', { ascending: true }));
    const bolehSelaras = Date.now() - (lastSelaras.get(curSk()) || 0) > 20000; // pemeriksaan tambahan cukup tiap 20 detik per sekolah
    if (bolehSelaras) lastSelaras.set(curSk(), Date.now());
    if (bolehSelaras) { // Penyelarasan: siswa yang nilainya sudah tersimpan tetapi statusnya masih "Mengerjakan" (kiriman terakhir saling menimpa) → tandai Selesai
        const gantung = (data || []).filter(a => a.status && a.status.startsWith('Mengerjakan'));
        if (gantung.length) {
            const per = (await getPeriode()).aktif || '';
            const rs = await ambilSemua(() => { let rq = supabase.from('results').select('student_name, mapel, nilai').in('mapel', [...new Set(gantung.map(a => a.exam_name))]).order('id', { ascending: true }); if (per) rq = rq.eq('periode', per); return rq; });
            const ada = new Map((rs || []).map(r => [r.student_name + '|' + r.mapel, r.nilai]));
            for (const a of gantung) {
                const k = a.student_name + '|' + a.exam_name;
                if (!ada.has(k)) continue;
                a.status = 'Selesai'; a.score = ada.get(k);
                await supabase.from('activity').update({ status: 'Selesai', score: ada.get(k) }).eq('student_name', a.student_name).eq('exam_name', a.exam_name);
            }
        }
    }
    if (bolehSelaras) await tutupOtomatis(data || []);
    let sesiMap = {};
    if (SESI_AKTIF) {
        const { data: ss, error } = await supabase.from('exam_sessions').select('*');
        if (error && /exam_sessions/.test(error.message || '')) SESI_AKTIF = false;
        (ss || []).forEach(x => { sesiMap[x.student_name + '|' + x.mapel] = { device_info: x.device_info, ip: x.ip, lokasi: x.lokasi ? JSON.parse(x.lokasi) : null, percobaan: x.percobaan || 0, percobaan_info: x.percobaan_info || '' }; });
    }
    const bodyRt = req.query.v === '2' ? { sesi_aktif: SESI_AKTIF, rows: (data || []).map(a => ({ ...a, sesi: sesiMap[a.student_name + '|' + a.exam_name] || null })) } : (data || []);
    rtCache.set(ckRt, { t: Date.now(), body: bodyRt });
    res.json(bodyRt);
}));

app.get('/api/admin/results', STAFF, wrap(async (req, res) => {
    const [{ data: results }, { data: activity }, { data: users }] = await Promise.all([
        ambilSemua(() => supabase.from('results').select('*').order('id', { ascending: false })).then(data => ({ data })),
        ambilSemua(() => supabase.from('activity').select('student_name, exam_name, kelas').order('id', { ascending: true })).then(data => ({ data })),
        ambilSemua(() => supabase.from('users').select('name, kelas').eq('role', 'siswa').order('id', { ascending: true })).then(data => ({ data })),
    ]);
    const actMap = {}, userMap = {};
    (activity || []).forEach(a => { actMap[`${a.student_name}|${a.exam_name}`] = a.kelas || '-'; });
    (users || []).forEach(u => { if (u.name) userMap[u.name] = u.kelas || '-'; });
    const seen = new Set();
    const merged = (results || []).map(r => {
        let kelas = (r.kelas && r.kelas !== '-') ? r.kelas : (actMap[`${r.student_name}|${r.mapel}`] || '-');
        if (kelas === '-') kelas = userMap[r.student_name] || '-';
        return { ...r, kelas };
    }).filter(r => { const k = `${r.student_name}|${r.mapel}`; if (seen.has(k)) return false; seen.add(k); return true; });
    const akG = aksesGuru(req);
    res.json(akG === null ? merged : merged.filter(r => guruBolehRow(akG, r.mapel, r.kelas)));
}));

app.get('/api/admin/exam-roster', STAFF, wrap(async (req, res) => {
    const { mapel } = req.query;
    if (!mapel) return res.json([]);
    const akG = aksesGuru(req);
    if (!guruBolehExam(akG, mapel)) return res.json([]);
    const [{ data: actData }, { data: resData }, { data: usersData }] = await Promise.all([
        ambilSemua(() => supabase.from('activity').select('student_name, kelas').eq('exam_name', mapel).order('id', { ascending: true })).then(data => ({ data })),
        (async () => { const pr = (await getPeriode()).aktif || ''; let q = supabase.from('results').select('*').eq('mapel', mapel); if (pr) q = q.eq('periode', pr); return q; })(),
        ambilSemua(() => supabase.from('users').select('name, kelas').eq('role', 'siswa').order('id', { ascending: true })).then(data => ({ data })),
    ]);
    const userMap = {};
    (usersData || []).forEach(u => { if (u.name) userMap[u.name] = u.kelas || '-'; });
    const kelasIkut = new Set();
    [...(actData || []), ...(resData || [])].forEach(a => {
        const k = (a.kelas && a.kelas !== '-') ? a.kelas : (userMap[a.student_name] || null);
        if (k && k !== '-') kelasIkut.add(k);
    });
    if (!kelasIkut.size) return res.json([]);
    const roster = new Map();
    (usersData || []).filter(u => kelasIkut.has(u.kelas)).forEach(u => roster.set(u.name, u.kelas || '-'));
    (actData || []).forEach(a => {
        if (!roster.has(a.student_name)) {
            const k = (a.kelas && a.kelas !== '-') ? a.kelas : (userMap[a.student_name] || '-');
            if (kelasIkut.has(k)) roster.set(a.student_name, k);
        }
    });
    res.json([...roster.entries()].map(([name, kelas]) => ({ name, kelas })).filter(r => guruBolehRow(akG, mapel, r.kelas)));
}));

// Buka akses siswa terkunci (status kembali 'Mengerjakan', jawaban lokal tetap)
app.post('/api/admin/reset-siswa', STAFF, wrap(async (req, res) => { rtCache.clear(); // semua guru/pengawas boleh membuka akses siswa terkunci

    await supabase.from('activity').update({ status: 'Mengerjakan' }).eq('student_name', req.body.student_name).eq('exam_name', req.body.mapel).neq('status', 'Selesai'); // siswa yang sudah selesai tidak bisa dibuka lewat sini
    res.json({ status: 'success' });
}));

// Izinkan siswa masuk dari perangkat baru (HP rusak/berganti)
app.post('/api/admin/reset-perangkat', STAFF, wrap(async (req, res) => { rtCache.clear(); // semua guru/pengawas boleh

    if (SESI_AKTIF) await supabase.from('exam_sessions').delete().eq('student_name', req.body.student_name).eq('mapel', req.body.mapel);
    res.json({ status: 'success' });
}));

// Token pengawas untuk jadwal aktif
app.get('/api/admin/tokens', STAFF, wrap(async (req, res) => {
    const { data } = await supabase.from('schedules').select('*').eq('status', 'Aktif');
    const w = tokenWindow(), berakhir = (w + 1) * TOKEN_MENIT * 60000;
    res.json({ menit: TOKEN_MENIT, berakhir, server_now: Date.now(), tokens: (data || []).filter(s => s.wajib_token === true).map(s => ({ id: s.id, mapel: s.mapel, pin: s.pin, token: tokenFor(s, w) })) });
}));

// Izinkan siswa mengulang ujian dari awal (hapus aktivitas + nilai)
app.post('/api/admin/ulang-ujian', ADMIN, wrap(async (req, res) => {
    await supabase.from('activity').delete().eq('student_name', req.body.student_name).eq('exam_name', req.body.mapel);
    { const { data: uu } = await supabase.from('users').select('username').eq('name', req.body.student_name); if (uu && uu.length) for (const x of uu) await hapusMulai(x.username, req.body.mapel); }
    const perU = (await getPeriode()).aktif || '';
    { // simpan nilai lama ke riwayat sebelum dihapus (tanpa detail jawaban)
        let sq = supabase.from('results').select('student_name, mapel, nilai, benar, salah, tanggal, kelas').eq('student_name', req.body.student_name).eq('mapel', req.body.mapel);
        if (perU) sq = sq.eq('periode', perU);
        const { data: lama } = await sq;
        if (lama && lama.length) {
            const rw = await getCfg('riwayat_nilai', { items: [] });
            lama.forEach(r => rw.items.unshift({ nama: r.student_name, mapel: r.mapel, kelas: r.kelas || '-', nilai: r.nilai, benar: r.benar, salah: r.salah, tanggal: r.tanggal, periode: perU, direset: nowDate() + ' ' + nowTime(), oleh: req.user.name }));
            rw.items = rw.items.slice(0, 300);
            await setCfg('riwayat_nilai', rw);
        }
    }
    let dr = supabase.from('results').delete().eq('student_name', req.body.student_name).eq('mapel', req.body.mapel); if (perU) dr = dr.eq('periode', perU); await dr; // hanya periode berjalan; hasil periode lama aman
    if (SESI_AKTIF) await supabase.from('exam_sessions').delete().eq('student_name', req.body.student_name).eq('mapel', req.body.mapel);
    res.json({ status: 'success' });
}));

app.delete('/api/admin/remove-activity/:id', ADMIN, wrap(async (req, res) => { rtCache.clear(); await supabase.from('activity').delete().eq('id', req.params.id); res.json({ status: 'success' }); }));
app.delete('/api/admin/clear-monitoring', ADMIN, wrap(async (req, res) => { rtCache.clear();
    await supabase.from('activity').delete().neq('id', 0);
    await hapusMulai(null);
    if (SESI_AKTIF) await supabase.from('exam_sessions').delete().neq('id', 0);
    res.json({ status: 'success' });
}));
// Hapus semua hasil satu periode (mis. tahun lalu). Periode yang sedang berjalan tidak boleh dihapus lewat jalur ini.
app.post('/api/admin/hapus-periode', ADMIN, wrap(async (req, res) => { rtCache.clear();
    const nama = String(req.body.periode || '').trim(), cur = await getPeriode();
    if (!nama) return res.json({ status: 'error', message: 'Pilih periode yang akan dihapus.' });
    if (nama !== '__tanpa' && nama === cur.aktif) return res.json({ status: 'error', message: 'Periode yang sedang berjalan tidak bisa dihapus di sini.' });
    if (nama === '__tanpa' && !cur.aktif) return res.json({ status: 'error', message: 'Belum ada periode berjalan. Gunakan tombol hapus semua nilai.' });
    const { error } = await (nama === '__tanpa' ? supabase.from('results').delete().is('periode', null) : supabase.from('results').delete().eq('periode', nama));
    if (error) return res.json({ status: 'error', message: error.message });
    if (nama !== '__tanpa') {
        await setCfg('periode', { aktif: cur.aktif, daftar: (cur.daftar || []).filter(x => x !== nama) });
        const rw = await getCfg('riwayat_nilai', { items: [] }); rw.items = (rw.items || []).filter(x => x.periode !== nama); await setCfg('riwayat_nilai', rw);
    }
    res.json({ status: 'success' });
}));
// Hapus hasil terpilih (mis. berdasarkan rentang tanggal yang dipilih di layar Hasil)
// Beri nilai penuh untuk satu nomor soal pada semua hasil satu paket (mis. soal yang ternyata tidak bisa dijawab siswa).
// Pemakaian: body { mapel, no, dry: true|false }. dry=true hanya menghitung, tidak mengubah data.
app.post('/api/admin/nilai-penuh', ADMIN, wrap(async (req, res) => {
    const mapel = String(req.body.mapel || '').trim(), no = parseInt(req.body.no), dry = req.body.dry !== false, catatan = String(req.body.catatan || '').trim().slice(0, 80);
    if (!mapel || !(no > 0)) return res.json({ status: 'error', message: 'mapel dan no wajib diisi.' });
    const qs = await getQuestions(mapel); const qt = qs[no - 1];
    if (!qt) return res.json({ status: 'error', message: `Soal nomor ${no} tidak ada di paket ${mapel}.` });
    const bobot = qt.skor ? parseFloat(qt.skor) || 1 : 1;
    const maksTot = qs.reduce((t, q, i) => t + (i === no - 1 ? bobot : scoreQuestion(q, '').maks), 0);
    const per = (await getPeriode()).aktif || '';
    let sq = supabase.from('results').select('*').eq('mapel', mapel); if (per) sq = sq.eq('periode', per);
    const { data: rows, error } = await sq; if (error) return res.json({ status: 'error', message: error.message });
    const hasil = []; let diubah = 0;
    for (const r of rows || []) {
        let det; try { det = JSON.parse(r.detail_jawaban || '[]'); } catch (e) { det = null; }
        const it = Array.isArray(det) ? det.find(d => d.no === no) : null;
        if (!it) { hasil.push({ nama: r.student_name, catatan: 'detail tidak ditemukan, dilewati' }); continue; }
        if (it.status === 'Benar' && Number(it.poin) >= bobot) {
            if (catatan && (!it.jawab || it.jawab === '-')) { // nilai sudah penuh: hanya isi keterangan di kolom jawaban
                it.jawab = `${catatan} (+${bobot} poin)`; hasil.push({ nama: r.student_name, catatan: 'keterangan ditulis' });
                if (!dry) { await supabase.from('results').update({ detail_jawaban: JSON.stringify(det) }).eq('id', r.id); diubah++; }
            } else hasil.push({ nama: r.student_name, catatan: 'sudah penuh, dilewati' });
            continue;
        }
        const awal = it.status; const dapatLama = det.reduce((t, d) => t + (Number(d.poin) || 0), 0);
        it.poin = bobot; it.status = 'Benar'; if (catatan && (!it.jawab || it.jawab === '-')) it.jawab = `${catatan} (+${bobot} poin)`;
        const dapat = det.reduce((t, d) => t + (Number(d.poin) || 0), 0);
        const nilaiBaru = maksTot > 0 ? Math.max(0, Math.round(dapat / maksTot * 100)) : 0;
        const benar = (Number(r.benar) || 0) + 1, salah = Math.max(0, (Number(r.salah) || 0) - (/^Salah/.test(awal) ? 1 : 0));
        hasil.push({ nama: r.student_name, nilai_lama: r.nilai, nilai_baru: nilaiBaru, benar, salah });
        if (!dry) {
            await supabase.from('results').update({ nilai: nilaiBaru, benar, salah, detail_jawaban: JSON.stringify(det) }).eq('id', r.id);
            await supabase.from('activity').update({ score: nilaiBaru }).eq('student_name', r.student_name).eq('exam_name', mapel);
            diubah++;
        }
    }
    res.json({ status: 'success', dry, mapel, no, bobot, maks_total: maksTot, jumlah_hasil: (rows || []).length, diubah, hasil });
}));

// Hitung ulang soal Benar/Salah yang kuncinya salah terbaca (mis. kunci semua-Benar "B,B,B" dibaca sebagai Salah).
// Hanya mengubah butir BS yang hasilnya berbeda, nilai dihitung ulang dari detail. Hasil yang nilainya tidak cocok dengan detail
// (mis. sudah diberi nilai penuh manual / dibatasi karena terlambat) dilewati. Body { mapel (opsional), dry: true|false }.
app.post('/api/admin/hitung-ulang-bs', ADMIN, wrap(async (req, res) => {
    const dry = req.body.dry !== false, mapelF = String(req.body.mapel || '').trim();
    const per = (await getPeriode()).aktif || '';
    if (req.body.daftar) { // daftar soal Benar/Salah yang kuncinya hanya berisi huruf B (tidak ada A/S) → perlu dipastikan maksudnya Benar atau Salah
        const mr = await ambilSemua(() => { let mq = supabase.from('results').select('mapel').order('id', { ascending: true }); if (mapelF) mq = mq.eq('mapel', mapelF); if (per) mq = mq.eq('periode', per); return mq; }); const out = [];
        for (const m of [...new Set((mr || []).map(x => x.mapel))]) {
            let qs = []; try { qs = await getQuestions(m); } catch (e) {}
            qs.forEach((q, i) => { if (q.tipe !== 'BS') return; const k = String(q.kunci || '').toUpperCase().replace(/\s/g, '').split(',').filter(x => x); if (k.length && !k.includes('A') && !k.includes('S')) out.push({ mapel: m, no: i + 1, kunci_tersimpan: q.kunci, dibaca_sekarang: k.map(() => 'Benar').join(','), pernyataan: splitOpsi(q).map(o => String(o).slice(0, 90)) }); });
        }
        return res.json({ status: 'success', jumlah: out.length, soal: out });
    }
    const longgar = req.body.longgar === true; // true: hasil yang nilainya tidak cocok dengan detail tetap dikoreksi lewat selisih poin
    const lewatiSet = new Set((Array.isArray(req.body.lewati) ? req.body.lewati : []).map(x => String(x).trim()));
    const dari = Math.max(0, parseInt(req.body.dari) || 0), jml = Math.min(100, Math.max(1, parseInt(req.body.jumlah) || 30)); // diproses per kelompok agar tidak kena batas waktu
    let sq = supabase.from('results').select('*'); if (mapelF) sq = sq.eq('mapel', mapelF); if (per) sq = sq.eq('periode', per);
    const { data: rows, error } = await sq.order('id').range(dari, dari + jml - 1); if (error) return res.json({ status: 'error', message: error.message });
    const cache = {}, hasil = []; let diubah = 0, dilewati = 0;
    for (const r of rows || []) {
        let det; try { det = JSON.parse(r.detail_jawaban || '[]'); } catch (e) { det = null; }
        if (!Array.isArray(det) || !det.some(d => d.tipe === 'BS')) continue;
        if (!cache[r.mapel]) { let qs = []; try { qs = await getQuestions(r.mapel); } catch (e) {} cache[r.mapel] = { qs, byId: new Map(qs.map(q => [String(q.id), q])), maks: qs.reduce((t, q) => t + scoreQuestion(q, '').maks, 0) }; }
        const c = cache[r.mapel]; if (!c.qs.length) { dilewati++; hasil.push({ nama: r.student_name, mapel: r.mapel, catatan: 'paket soal tidak ditemukan, dilewati' }); continue; }
        const dapatLama = det.reduce((t, d) => t + (Number(d.poin) || 0), 0);
        const konsisten = c.maks > 0 && Math.round(dapatLama / c.maks * 100) === Math.round(Number(r.nilai));
        if (!konsisten && !(longgar && c.maks > 0)) { dilewati++; hasil.push({ nama: r.student_name, mapel: r.mapel, nilai: r.nilai, catatan: 'nilai tidak cocok dengan detail, dilewati' }); continue; }
        let benar = Number(r.benar) || 0, salah = Number(r.salah) || 0, ubah = [];
        for (const it of det) {
            if (it.tipe !== 'BS') continue;
            const q = c.byId.get(String(it.qid)); if (!q) continue;
            if (lewatiSet.has(`${r.mapel}:${it.no}`)) continue; // soal yang sengaja dikecualikan (maksud kuncinya belum pasti)
            const kode = []; String(it.jawab || '').replace(/No\.\d+:(Benar|Salah|-)/g, (m0, k) => { kode.push(k === 'Benar' ? 'A' : k === 'Salah' ? 'B' : '-'); return m0; });
            const nBaris = splitOpsi(q).length; if (!kode.length || (nBaris && kode.length !== nBaris)) continue;
            const hs = scoreQuestion(q, kode.join(','));
            const poinBaru = Math.round(hs.poin * 100) / 100;
            if (hs.status === it.status && Math.abs(poinBaru - (Number(it.poin) || 0)) < 0.005) continue;
            const hitLama = !/^Salah/.test(it.status || ''), hitBaru = hs.hit === true;
            if (hitLama && !hitBaru) { benar--; salah++; } else if (!hitLama && hitBaru) { benar++; salah = Math.max(0, salah - 1); }
            ubah.push(`no.${it.no}: ${it.status} → ${hs.status}`);
            it.status = hs.status; it.poin = poinBaru; it.kunci = getFullAnswerText(q, q.kunci, true);
        }
        if (!ubah.length) continue;
        const dapat = det.reduce((t, d) => t + (Number(d.poin) || 0), 0);
        // Nilai tidak cocok dengan detail (mis. sudah dikoreksi manual): hanya selisih poin yang ditambahkan ke nilai lama
        const nilaiBaru = konsisten ? Math.max(0, Math.round(dapat / c.maks * 100)) : Math.max(0, Math.min(100, Math.round(Number(r.nilai) + (dapat - dapatLama) / c.maks * 100)));
        hasil.push({ nama: r.student_name, mapel: r.mapel, nilai_lama: r.nilai, nilai_baru: nilaiBaru, soal: ubah, ...(konsisten ? {} : { catatan: 'nilai dihitung dari selisih poin' }) });
        if (!dry) {
            await supabase.from('results').update({ nilai: nilaiBaru, benar, salah, detail_jawaban: JSON.stringify(det) }).eq('id', r.id);
            await supabase.from('activity').update({ score: nilaiBaru }).eq('student_name', r.student_name).eq('exam_name', r.mapel);
        }
        diubah++;
    }
    res.json({ status: 'success', dry, jumlah_hasil: (rows || []).length, diubah, dilewati, hasil, berikut: (rows || []).length === jml ? dari + jml : null });
}));

// Nilai ulang SATU soal isian/uraian pada semua hasil satu paket (mis. setelah kunci diperbaiki).
// Body { mapel, no, dry: true|false, longgar }. Jawaban siswa diambil dari detail yang tersimpan; hanya butir itu yang diubah.
// Hitung ulang hasil lama dengan aturan "per jawaban": PGK, Benar/Salah, Sesuai/Tidak, Numerik/Kategorik, Sifat, Menjodohkan → tiap jawaban benar = 1 poin.
// body: { mapel (opsional), dry, dari, jumlah }. Jawaban siswa dibaca dari detail yang tersimpan; hasil yang nilainya tidak cocok dengan detail dilewati.
const headerMatriks = q => {
    const o0 = splitOpsi(q)[0] || '', hm = o0.match(/^HEADER\[(.+)\]$/i);
    if (q.tipe === 'BS') return ['Benar', 'Salah'];
    if (q.tipe === 'TS') return ['Sesuai', 'Tidak Sesuai'];
    if (q.tipe === 'NK') return hm ? hm[1].split(',').map(h => h.trim()).filter(h => h) : ['Numerik', 'Kategorik'];
    return hm ? hm[1].split(',').map(h => h.trim()).filter(h => h) : ['Sifat Komutatif', 'Sifat Asosiatif', 'Sifat Distributif'];
};
const jawabanDariDetail = (q, jawab) => { // balik dari teks detail ke kode jawaban; null bila tidak bisa dibaca
    const t = String(jawab || ''); if (!t || t === '-') return '';
    if (q.tipe === 'PGK') { const h = []; t.replace(/(?:^|,\s*)([A-G])(?:\.\s|\s*(?=,|$))/g, (m0, l) => { h.push(l); return m0; }); return h.join(','); }
    if (MATRIX_TYPES.includes(q.tipe)) {
        const hd = headerMatriks(q).map(x => x.toLowerCase()), kode = [];
        t.replace(/No\.(\d+):(.*?)(?=, No\.\d+:|$)/g, (m0, n, lab) => { const ix = hd.indexOf(String(lab).trim().toLowerCase()); kode[parseInt(n) - 1] = ix >= 0 ? ABJAD[ix] : '-'; return m0; });
        const nBaris = Math.max(0, splitOpsi(q).length - (/^HEADER\[/i.test(splitOpsi(q)[0] || '') ? 1 : 0));
        if (!kode.length || (nBaris && kode.length !== nBaris)) return null;
        return Array.from(kode, k => k || '-').join(',');
    }
    if (q.tipe === 'JODOH') {
        const op = splitOpsi(q), out = [];
        for (const seg of t.split(' | ')) { const m = seg.match(/^No\.(\d+) -> (.*)$/); if (!m) { if (/^\d+[a-z]$/i.test(seg.trim())) { out.push(seg.trim().toLowerCase()); continue; } return null; } const ix = op.findIndex(o => o === m[2].trim()); if (ix < 0) return null; out.push(m[1] + ABJAD[ix].toLowerCase()); }
        return out.join(',');
    }
    return null;
};
const TIPE_PERJAWABAN = ['PGK', ...MATRIX_TYPES]; // aturan per jawaban hanya untuk PGK (lihat PER_JAWABAN_SEMUA)
app.post('/api/admin/hitung-ulang-pergawaban', ADMIN, wrap(async (req, res) => {
    const paksa = req.body.bobotBaru === true && String(req.body.mapel || '').trim() !== ''; // true: bobot soal sekarang dianggap benar (bobot diubah sesudah ujian); semua PGK dihitung ulang dari jawaban siswa, wajib per mapel
    const longgar = req.body.longgar === true; // true: hasil yang nilainya sudah dikoreksi manual (tidak cocok dengan detail) dihitung dari selisih poin
    const dry = req.body.dry !== false, mapelF = String(req.body.mapel || '').trim();
    const kecuali = new Set((Array.isArray(req.body.kecuali) ? req.body.kecuali : []).map(x => String(x).trim())); // paket yang tidak diproses
    const dari = Math.max(0, parseInt(req.body.dari) || 0), jml = Math.min(100, Math.max(1, parseInt(req.body.jumlah) || 30));
    const per = (await getPeriode()).aktif || '';
    let sq = supabase.from('results').select('*'); if (mapelF) sq = sq.eq('mapel', mapelF); if (per) sq = sq.eq('periode', per);
    const { data: rows, error } = await sq.order('id').range(dari, dari + jml - 1); if (error) return res.json({ status: 'error', message: error.message });
    const cache = {}, hasil = []; let diubah = 0, dilewati = 0;
    for (const r of rows || []) {
        if (kecuali.has(String(r.mapel))) continue;
        let det; try { det = JSON.parse(r.detail_jawaban || '[]'); } catch (e) { det = null; }
        if (!Array.isArray(det) || !det.some(d => TIPE_PERJAWABAN.includes(d.tipe))) continue;
        if (!cache[r.mapel]) { let qs = []; try { qs = await getQuestions(r.mapel); } catch (e) {} cache[r.mapel] = { qs, byId: new Map(qs.map(q => [String(q.id), q])), maksLama: qs.reduce((t, q) => t + scoreQuestion(q, '', true).maks, 0), maksMat: qs.reduce((t, q) => t + scoreQuestion(q, '', 'matriks').maks, 0), maksBaru: qs.reduce((t, q) => t + scoreQuestion(q, '').maks, 0) }; }
        const c = cache[r.mapel]; if (!c.qs.length) { dilewati++; hasil.push({ nama: r.student_name, mapel: r.mapel, catatan: 'paket soal tidak ditemukan, dilewati' }); continue; }
        if (det[0] && det[0].pj >= 2) continue; // sudah dihitung ulang dengan aturan per jawaban (PGK + Benar/Salah dan sejenisnya)
        const ref = det[0] && det[0].pj === 1 ? 'matriks' : true, maksRef = ref === true ? c.maksLama : c.maksMat; // pj=1: PGK sudah aturan baru
        const dapatLama = det.reduce((t, d) => t + (Number(d.poin) || 0), 0), nl = Math.round(Number(r.nilai));
        const konsLama = maksRef > 0 && Math.round(dapatLama / maksRef * 100) === nl, konsBaru = c.maksBaru > 0 && Math.round(dapatLama / c.maksBaru * 100) === nl;
        if (!konsLama && !paksa) {
            if (konsBaru) continue;
            if (!(longgar && maksRef > 0)) { dilewati++; hasil.push({ nama: r.student_name, mapel: r.mapel, nilai: r.nilai, catatan: 'nilai tidak cocok dengan detail (sudah dikoreksi manual?), dilewati' }); continue; }
        }
        // Pengaman: poin yang tersimpan harus sesuai bobot soal sekarang. Bila bobot soal diubah sesudah ujian (mis. 6 → 1), hasil tidak dihitung ulang.
        let bobotBerubah = '';
        for (const it of det) {
            if (!TIPE_PERJAWABAN.includes(it.tipe)) continue;
            const q = c.byId.get(String(it.qid)); if (!q) continue;
            const mk = scoreQuestion(q, '', ref).maks, st = String(it.status || ''), p = Number(it.poin) || 0;
            const sb = st.match(/^Sebagian Benar \((\d+)\/(\d+)\)/);
            if ((st === 'Benar' && Math.abs(p - mk) > 0.02) || (sb && Math.abs(p - (Number(sb[1]) / Number(sb[2])) * mk) > 0.02)) { bobotBerubah = `no.${it.no}`; break; }
        }
        const norm = [];
        if (paksa) { // butir bukan PGK: poin disesuaikan ke bobot sekarang menurut statusnya (Benar = penuh, Sebagian x/y = sebanding, Salah/koreksi manual tidak disentuh)
            bobotBerubah = '';
            for (const it of det) {
                if (TIPE_PERJAWABAN.includes(it.tipe)) continue;
                const q = c.byId.get(String(it.qid)); if (!q) continue;
                const mk = scoreQuestion(q, '').maks, st = String(it.status || ''), p = Number(it.poin) || 0;
                if (st === 'Benar') { if (Math.abs(p - mk) > 0.02) { norm.push(`no.${it.no}: ${p}→${mk}`); it.poin = mk; } continue; }
                const sb = st.match(/^Sebagian Benar \((\d+)\/(\d+)\)/);
                if (sb) { const t = Math.round((Number(sb[1]) / Number(sb[2])) * mk * 100) / 100; if (Math.abs(p - t) > 0.02) { norm.push(`no.${it.no}: ${p}→${t}`); it.poin = t; } continue; }
                if (/^Salah/.test(st) && p === 0) continue;
                if (Math.abs(p) > 0.001 && Math.abs(p - mk) > 0.02) { bobotBerubah = `butir no.${it.no} berstatus "${st}" poin ${p} tidak bisa disesuaikan otomatis`; break; }
            }
        }
        if (bobotBerubah) { dilewati++; hasil.push({ nama: r.student_name, mapel: r.mapel, nilai: r.nilai, catatan: `bobot soal berubah sejak ujian (${bobotBerubah}), dilewati` }); continue; }
        let benar = Number(r.benar) || 0, salah = Number(r.salah) || 0; const ubah = []; let tdkTerbaca = 0;
        for (const it of det) {
            if (!TIPE_PERJAWABAN.includes(it.tipe)) continue;
            const q = c.byId.get(String(it.qid)); if (!q) continue;
            const kode = jawabanDariDetail(q, it.jawab); if (kode === null) { tdkTerbaca++; continue; }
            const hs = scoreQuestion(q, kode), poinBaru = Math.round(hs.poin * 100) / 100;
            if (hs.status === it.status && Math.abs(poinBaru - (Number(it.poin) || 0)) < 0.005) continue;
            const hitLama = !/^Salah/.test(it.status || '') && !/keliru/.test(it.status || ''), hitBaru = hs.hit === true;
            if (hitLama && !hitBaru) { benar--; salah++; } else if (!hitLama && hitBaru) { benar++; salah = Math.max(0, salah - 1); }
            ubah.push(`no.${it.no}: ${it.status} (${it.poin}) → ${hs.status} (${poinBaru})`);
            it.status = hs.status; it.poin = poinBaru;
        }
        if (tdkTerbaca) { dilewati++; hasil.push({ nama: r.student_name, mapel: r.mapel, catatan: `${tdkTerbaca} soal jawabannya tidak terbaca dari detail, hasil dilewati` }); continue; }
        const dapat = det.reduce((t, d) => t + (Number(d.poin) || 0), 0);
        // Nilai sudah dikoreksi manual: poin hasil koreksi (nilai lama × maks lama) ditambah selisih poin dari butir yang berubah
        const nilaiBaru = paksa ? Math.max(0, Math.min(100, Math.round(dapat / c.maksBaru * 100))) : konsLama ? Math.max(0, Math.round(dapat / c.maksBaru * 100)) : Math.max(0, Math.min(100, Math.round(((Number(r.nilai) / 100) * maksRef + (dapat - dapatLama)) / c.maksBaru * 100)));
        if (!ubah.length && nilaiBaru === nl) continue;
        hasil.push({ nama: r.student_name, mapel: r.mapel, nilai_lama: r.nilai, nilai_baru: nilaiBaru, soal: req.body.rinci ? ubah : ubah.length, ...(req.body.rinci ? { poin: Math.round(dapat * 100) / 100, maks_baru: Math.round(c.maksBaru * 100) / 100, maks_ref: Math.round(maksRef * 100) / 100, bobot_disesuaikan: norm } : {}), ...(konsLama ? {} : { catatan: 'dihitung dari selisih poin (nilai pernah dikoreksi)' }) });
        if (!dry) {
            if (det[0]) det[0].pj = 2;
            await supabase.from('results').update({ nilai: nilaiBaru, benar: Math.max(0, benar), salah, detail_jawaban: JSON.stringify(det) }).eq('id', r.id);
            await supabase.from('activity').update({ score: nilaiBaru }).eq('student_name', r.student_name).eq('exam_name', r.mapel);
        }
        diubah++;
    }
    res.json({ status: 'success', dry, jumlah_hasil: (rows || []).length, diubah, dilewati, hasil, berikut: (rows || []).length === jml ? dari + jml : null });
}));

// Penilaian PGK per pilihan: tiap pilihan benar = 1 poin (maks = jumlah kunci), pilihan keliru tidak membuat soal menjadi 0.
// Menambahkan [poin 1;1;…] pada soal PGK satu paket lalu menghitung ulang hasil yang sudah ada. body: { mapel, dry, dari, jumlah }
app.post('/api/admin/atur-poin-pgk', ADMIN, wrap(async (req, res) => {
    const mapel = String(req.body.mapel || '').trim(), dry = req.body.dry !== false;
    if (!mapel) return res.json({ status: 'error', message: 'mapel wajib diisi.' });
    const dari = Math.max(0, parseInt(req.body.dari) || 0), jml = Math.min(100, Math.max(1, parseInt(req.body.jumlah) || 30));
    const qs = await getQuestions(mapel); if (!qs.length) return res.json({ status: 'error', message: 'Paket tidak ditemukan.' });
    const tokenDari = n => ` [poin ${Array(n).fill(1).join(';')}]`;
    const qsLama = [], qsBaru = [], daftar = [];
    qs.forEach((q, i) => {
        if (q.tipe !== 'PGK') { qsLama.push(q); qsBaru.push(q); return; }
        const n = String(q.kunci || '').replace(/\s/g, '').split(',').filter(x => x).length;
        const tk = tokenDari(n);
        if (n < 2) { qsLama.push(q); qsBaru.push(q); return; }
        if (POIN_RE.test(q.tanya || '')) {
            if (String(q.tanya).endsWith(tk)) { qsBaru.push(q); qsLama.push({ ...q, tanya: String(q.tanya).slice(0, -tk.length) }); } else { qsLama.push(q); qsBaru.push(q); daftar.push({ no: i + 1, catatan: 'sudah punya [poin …] sendiri, tidak diubah' }); }
            return;
        }
        qsLama.push(q); qsBaru.push({ ...q, tanya: String(q.tanya || '') + tk }); daftar.push({ no: i + 1, kunci: q.kunci, tambah: tk.trim() });
    });
    if (!dry) {
        for (let i = 0; i < qs.length; i++) if (qsBaru[i] !== qs[i] && qsBaru[i].tanya !== qs[i].tanya) await supabase.from('questions').update({ tanya: qsBaru[i].tanya }).eq('id', qs[i].id);
        clearQCache();
    }
    const maksLama = qsLama.reduce((t, x) => t + scoreQuestion(x, '').maks, 0), maksBaru = qsBaru.reduce((t, x) => t + scoreQuestion(x, '').maks, 0);
    const byId = new Map(qsBaru.map(q => [String(q.id), q]));
    const per = (await getPeriode()).aktif || '';
    let sq = supabase.from('results').select('*').eq('mapel', mapel); if (per) sq = sq.eq('periode', per);
    const { data: rows, error } = await sq.order('id').range(dari, dari + jml - 1); if (error) return res.json({ status: 'error', message: error.message });
    const hasil = []; let diubah = 0, dilewati = 0;
    for (const r of rows || []) {
        let det; try { det = JSON.parse(r.detail_jawaban || '[]'); } catch (e) { det = null; }
        if (!Array.isArray(det)) { dilewati++; hasil.push({ nama: r.student_name, catatan: 'detail tidak terbaca, dilewati' }); continue; }
        const dapatLama = det.reduce((t, d) => t + (Number(d.poin) || 0), 0), nl = Number(r.nilai);
        if (maksLama !== maksBaru && Math.round(dapatLama / maksBaru * 100) === Math.round(nl) && Math.round(dapatLama / maksLama * 100) !== Math.round(nl)) continue; // sudah diperbarui sebelumnya
        if (Math.round(dapatLama / maksLama * 100) !== Math.round(nl)) { dilewati++; hasil.push({ nama: r.student_name, nilai: r.nilai, catatan: 'nilai tidak cocok dengan detail, dilewati' }); continue; }
        let benar = Number(r.benar) || 0, salah = Number(r.salah) || 0; const ubah = [];
        for (const it of det) {
            if (it.tipe !== 'PGK') continue;
            const q = byId.get(String(it.qid)); if (!q) continue;
            const huruf = []; String(it.jawab || '').replace(/(?:^|,\s*)([A-G])(?:\.\s|\s*(?=,|$))/g, (m0, l) => { huruf.push(l); return m0; }); // jawaban PGK tersimpan sebagai "A. teks, C. teks" (satu baris)
            const hs = scoreQuestion(q, huruf.join(','));
            const poinBaru = Math.round(hs.poin * 100) / 100;
            if (hs.status === it.status && Math.abs(poinBaru - (Number(it.poin) || 0)) < 0.005) continue;
            const hitLama = !/^Salah/.test(it.status || ''), hitBaru = hs.hit === true;
            if (hitLama && !hitBaru) { benar--; salah++; } else if (!hitLama && hitBaru) { benar++; salah = Math.max(0, salah - 1); }
            ubah.push(`no.${it.no}: ${it.status} (${it.poin}) → ${hs.status} (${poinBaru})`);
            it.status = hs.status; it.poin = poinBaru;
        }
        const dapat = det.reduce((t, d) => t + (Number(d.poin) || 0), 0);
        const nilaiBaru = Math.max(0, Math.round(dapat / maksBaru * 100));
        if (!ubah.length && nilaiBaru === Math.round(nl)) continue;
        hasil.push({ nama: r.student_name, nilai_lama: r.nilai, nilai_baru: nilaiBaru, soal: ubah });
        if (!dry) {
            await supabase.from('results').update({ nilai: nilaiBaru, benar, salah, detail_jawaban: JSON.stringify(det) }).eq('id', r.id);
            await supabase.from('activity').update({ score: nilaiBaru }).eq('student_name', r.student_name).eq('exam_name', r.mapel);
        }
        diubah++;
    }
    res.json({ status: 'success', dry, soal_diubah: daftar, maks_lama: maksLama, maks_baru: maksBaru, jumlah_hasil: (rows || []).length, diubah, dilewati, hasil, berikut: (rows || []).length === jml ? dari + jml : null });
}));

// Perbaiki kunci ISIAN/ESAI yang tersimpan tanpa spasi (akibat impor Excel lama). body: { mapel, kunci: { "27": "teks kunci", ... }, dry }
app.post('/api/admin/perbarui-kunci', ADMIN, wrap(async (req, res) => {
    const mapel = String(req.body.mapel || '').trim(), dry = req.body.dry !== false, map = req.body.kunci || {};
    if (!mapel || typeof map !== 'object') return res.json({ status: 'error', message: 'mapel dan kunci wajib diisi.' });
    const qs = await getQuestions(mapel); const hasil = [];
    for (const [k, val] of Object.entries(map)) {
        const no = parseInt(k), q = qs[no - 1], baru = String(val || '').trim().toUpperCase().replace(/\s+/g, ' ');
        if (!q) { hasil.push({ no, catatan: 'soal tidak ada' }); continue; }
        if (q.tipe !== 'ISIAN' && q.tipe !== 'ESAI') { hasil.push({ no, catatan: `bertipe ${q.tipe}, dilewati` }); continue; }
        if (!baru) { hasil.push({ no, catatan: 'kunci kosong, dilewati' }); continue; }
        // pengaman: kunci baru harus sama dengan kunci lama bila semua spasi dibuang
        if (baru.replace(/\s+/g, '') !== String(q.kunci || '').toUpperCase().replace(/\s+/g, '')) { hasil.push({ no, catatan: 'isi kunci berbeda dari yang tersimpan, dilewati', lama: String(q.kunci || '').slice(0, 60) }); continue; }
        if (baru === q.kunci) { hasil.push({ no, catatan: 'sudah benar' }); continue; }
        if (!dry) { const { error } = await supabase.from('questions').update({ kunci: baru }).eq('id', q.id); if (error) { hasil.push({ no, catatan: 'gagal: ' + error.message }); continue; } }
        hasil.push({ no, catatan: dry ? 'akan diperbaiki' : 'diperbaiki', kunci: baru.slice(0, 80) });
    }
    if (!dry) clearQCache();
    res.json({ status: 'success', dry, hasil });
}));
app.post('/api/admin/nilai-ulang-soal', ADMIN, wrap(async (req, res) => {
    const mapel = String(req.body.mapel || '').trim(), no = parseInt(req.body.no), dry = req.body.dry !== false, longgar = req.body.longgar === true;
    if (!mapel || !(no > 0)) return res.json({ status: 'error', message: 'mapel dan no wajib diisi.' });
    const qs = await getQuestions(mapel); const q = qs[no - 1];
    if (!q) return res.json({ status: 'error', message: `Soal nomor ${no} tidak ada di paket ${mapel}.` });
    if (q.tipe !== 'ISIAN' && q.tipe !== 'ESAI') return res.json({ status: 'error', message: `Soal ${no} bertipe ${q.tipe}; perintah ini hanya untuk ISIAN/ESAI.` });
    const maks = qs.reduce((t, x) => t + scoreQuestion(x, '').maks, 0);
    const per = (await getPeriode()).aktif || '';
    let sq = supabase.from('results').select('*').eq('mapel', mapel); if (per) sq = sq.eq('periode', per);
    const { data: rows, error } = await sq; if (error) return res.json({ status: 'error', message: error.message });
    const hasil = []; let diubah = 0; const semua = [];
    for (const r of rows || []) {
        let det; try { det = JSON.parse(r.detail_jawaban || '[]'); } catch (e) { det = null; }
        const it = Array.isArray(det) ? det.find(d => d.no === no) : null;
        if (!it || String(it.qid) !== String(q.id)) { hasil.push({ nama: r.student_name, catatan: 'detail soal tidak ditemukan, dilewati' }); continue; }
        const dapatLama = det.reduce((t, d) => t + (Number(d.poin) || 0), 0);
        const konsisten = maks > 0 && Math.round(dapatLama / maks * 100) === Math.round(Number(r.nilai));
        if (!konsisten && !longgar) { hasil.push({ nama: r.student_name, nilai: r.nilai, catatan: 'nilai tidak cocok dengan detail, dilewati' }); continue; }
        const ans = it.jawab === '-' ? '' : String(it.jawab || '');
        const hs = scoreQuestion(q, ans), poinBaru = Math.round(hs.poin * 100) / 100;
        if (req.body.semua) semua.push({ nama: r.student_name, jawaban: ans, status_tersimpan: it.status, status_sekarang: hs.status });
        if (hs.status === it.status && Math.abs(poinBaru - (Number(it.poin) || 0)) < 0.005) continue;
        let benar = Number(r.benar) || 0, salah = Number(r.salah) || 0;
        const hitLama = !/^Salah/.test(it.status || '') && it.status !== 'Menunggu Koreksi', hitBaru = hs.hit === true;
        if (hitLama && !hitBaru) { benar--; salah++; } else if (!hitLama && hitBaru) { benar++; salah = Math.max(0, salah - 1); }
        const awal = it.status; it.status = hs.status; it.poin = poinBaru; it.kunci = getFullAnswerText(q, q.kunci, true);
        const dapat = det.reduce((t, d) => t + (Number(d.poin) || 0), 0);
        const nilaiBaru = konsisten ? Math.max(0, Math.round(dapat / maks * 100)) : Math.max(0, Math.min(100, Math.round(Number(r.nilai) + (dapat - dapatLama) / maks * 100)));
        hasil.push({ nama: r.student_name, jawaban: ans, soal: `${awal} → ${hs.status}`, nilai_lama: r.nilai, nilai_baru: nilaiBaru });
        if (!dry) {
            await supabase.from('results').update({ nilai: nilaiBaru, benar, salah, detail_jawaban: JSON.stringify(det) }).eq('id', r.id);
            await supabase.from('activity').update({ score: nilaiBaru }).eq('student_name', r.student_name).eq('exam_name', mapel);
        }
        diubah++;
    }
    res.json({ status: 'success', dry, mapel, no, tipe: q.tipe, kunci_terbaca: q.kunci, jumlah_hasil: (rows || []).length, diubah, hasil, ...(req.body.semua ? { semua } : {}) });
}));

app.post('/api/admin/hapus-hasil', ADMIN, wrap(async (req, res) => {
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0);
    if (!ids.length) return res.json({ status: 'error', message: 'Tidak ada hasil yang dipilih.' });
    for (let i = 0; i < ids.length; i += 200) {
        const { error } = await supabase.from('results').delete().in('id', ids.slice(i, i + 200));
        if (error) return res.json({ status: 'error', message: error.message });
    }
    res.json({ status: 'success', dihapus: ids.length });
}));
app.get('/api/admin/riwayat-nilai', ADMIN, wrap(async (req, res) => res.json((await getCfg('riwayat_nilai', { items: [] })).items || [])));
app.get('/api/admin/periode', STAFF, wrap(async (req, res) => res.json(await getPeriode())));
// Mulai periode baru: hasil lama tetap tersimpan (diberi label), pemantauan & kunci perangkat dibersihkan agar siswa bisa mengerjakan ujian baru
app.post('/api/admin/periode-baru', ADMIN, wrap(async (req, res) => {
    const nama = String(req.body.nama || '').trim().slice(0, 80), lama = String(req.body.label_lama || '').trim().slice(0, 80);
    if (!nama) return res.json({ status: 'error', message: 'Nama periode wajib diisi.' });
    const { error: ce } = await supabase.from('results').select('periode').limit(1);
    if (ce) return res.json({ status: 'error', message: 'Kolom periode belum ada. Jalankan di Supabase SQL Editor: alter table results add column if not exists periode text;' });
    const cur = await getPeriode();
    if (cur.aktif === nama) return res.json({ status: 'error', message: 'Periode ini sudah aktif.' });
    if (lama) await supabase.from('results').update({ periode: lama }).is('periode', null);
    const daftar = [...new Set([...(cur.daftar || []), ...(lama ? [lama] : []), ...(cur.aktif ? [cur.aktif] : []), nama])];
    await setCfg('periode', { aktif: nama, daftar });
    await supabase.from('activity').delete().neq('id', 0);
    await hapusMulai(null);
    if (SESI_AKTIF) await supabase.from('exam_sessions').delete().neq('id', 0);
    res.json({ status: 'success' });
}));
app.delete('/api/admin/clear-results', ADMIN, wrap(async (req, res) => { await supabase.from('results').delete().neq('id', 0); res.json({ status: 'success' }); }));
app.delete('/api/admin/delete-result/:id', ADMIN, wrap(async (req, res) => { await supabase.from('results').delete().eq('id', req.params.id); res.json({ status: 'success' }); }));

// ============================================================
// 5. JADWAL UJIAN
// ============================================================
const genPin = () => String(crypto.randomInt(1000, 10000));

app.get('/api/admin/schedules', STAFF, wrap(async (req, res) => {
    const { data } = await supabase.from('schedules').select('*').order('id', { ascending: false });
    res.json(data || []);
}));
app.post('/api/admin/add-schedule', ADMIN, wrap(async (req, res) => {
    const row = { mapel: req.body.mapel, tanggal: req.body.tanggal, durasi: parseInt(req.body.durasi) || 60, pin: genPin(), status: 'Aktif', acak_soal: !!req.body.acak_soal, acak_opsi: !!req.body.acak_opsi, wajib_token: !!req.body.wajib_token, wajib_lokasi: !!req.body.wajib_lokasi };
    const { error, droppedCols } = await withOptionalCols(p => supabase.from('schedules').insert([p]), row, ['acak_soal', 'acak_opsi', 'wajib_token', 'wajib_lokasi']);
    if (error) return res.json({ status: 'error', message: error.message });
    res.json({ status: 'success', pin: row.pin, warning: droppedCols ? 'Acak soal, token pengawas & wajib lokasi belum aktif: jalankan file supabase-migration.sql di Supabase.' : null });
}));
app.put('/api/admin/update-schedule', ADMIN, wrap(async (req, res) => {
    const row = { mapel: req.body.mapel, tanggal: req.body.tanggal, durasi: parseInt(req.body.durasi) || 60, status: req.body.status };
    if (req.body.acak_soal !== undefined) row.acak_soal = !!req.body.acak_soal;
    if (req.body.acak_opsi !== undefined) row.acak_opsi = !!req.body.acak_opsi;
    if (req.body.wajib_token !== undefined) row.wajib_token = !!req.body.wajib_token;
    if (req.body.wajib_lokasi !== undefined) row.wajib_lokasi = !!req.body.wajib_lokasi;
    const { error, droppedCols } = await withOptionalCols(p => supabase.from('schedules').update(p).eq('id', req.body.id), row, ['acak_soal', 'acak_opsi', 'wajib_token', 'wajib_lokasi']);
    if (error) return res.json({ status: 'error', message: error.message });
    res.json({ status: 'success', warning: droppedCols ? 'Acak soal, token & lokasi belum aktif: jalankan supabase-migration.sql.' : null });
}));
app.post('/api/admin/schedule-status', ADMIN, wrap(async (req, res) => {
    await supabase.from('schedules').update({ status: req.body.status === 'Aktif' ? 'Aktif' : 'Ditutup' }).eq('id', req.body.id);
    res.json({ status: 'success' });
}));
app.post('/api/admin/regenerate-pin', ADMIN, wrap(async (req, res) => {
    const pin = genPin();
    await supabase.from('schedules').update({ pin }).eq('id', req.body.id);
    res.json({ status: 'success', pin });
}));
app.delete('/api/admin/delete-schedule/:id', ADMIN, wrap(async (req, res) => { await supabase.from('schedules').delete().eq('id', req.params.id); res.json({ status: 'success' }); }));
app.delete('/api/admin/clear-schedules', ADMIN, wrap(async (req, res) => { await supabase.from('schedules').delete().neq('id', 0); res.json({ status: 'success' }); }));

// ============================================================
// 6. BANK SOAL
// ============================================================
app.get('/api/admin/available-exams', STAFF, wrap(async (req, res) => {
    const data = await semuaSoal('id, exam_id');
    const counts = {};
    (data || []).forEach(q => { counts[q.exam_id] = (counts[q.exam_id] || 0) + 1; });
    const akG = aksesGuru(req);
    Object.keys(counts).forEach(k => { if (!guruBolehExam(akG, k)) delete counts[k]; });
    if (req.query.withCount) return res.json(counts);
    res.json(Object.keys(counts));
}));
app.get('/api/admin/questions', STAFF, wrap(async (req, res) => {
    const data = await semuaSoal('*');
    const akG = aksesGuru(req);
    res.json((data || []).filter(q => guruBolehExam(akG, q.exam_id)));
}));
app.post('/api/admin/add-soal-bulk', STAFF, wrap(async (req, res) => {
    const akG = aksesGuru(req);
    const qs = (req.body.questions || []).filter(q => q && q.exam_id && guruBolehExam(akG, q.exam_id) && (q.tanya || q.media_path || q.tipe === 'GFORM'));
    if (!qs.length) return res.json({ status: 'error', message: 'Tidak ada soal valid untuk disimpan.' });
    const { error } = await supabase.from('questions').insert(qs);
    clearQCache();
    if (error) return res.json({ status: 'error', message: error.message });
    res.json({ status: 'success', total: qs.length });
}));
app.put('/api/admin/update-soal', STAFF, wrap(async (req, res) => {
    const { id } = req.body;
    const akG = aksesGuru(req);
    if (akG !== null) {
        const { data: qrow } = await supabase.from('questions').select('exam_id').eq('id', id).maybeSingle();
        if (!qrow || !guruBolehExam(akG, qrow.exam_id)) return tolakMapel(res);
    }
    const update = {};
    ['kunci', 'tanya', 'opsi_json', 'tipe', 'media_path'].forEach(k => { if (req.body[k] !== undefined) update[k] = req.body[k]; });
    if (req.body.skor !== undefined) update.skor = parseFloat(req.body.skor) || 1;
    const { error } = await supabase.from('questions').update(update).eq('id', id);
    clearQCache();
    if (error) return res.json({ status: 'error', message: error.message });
    res.json({ status: 'success' });
}));
app.post('/api/admin/rename-exam', ADMIN, wrap(async (req, res) => {
    const from = String(req.body.from || '').trim(), to = String(req.body.to || '').trim();
    if (!from || !to) return res.json({ status: 'error', message: 'Kode lama & baru wajib diisi.' });
    await supabase.from('questions').update({ exam_id: to }).eq('exam_id', from);
    clearQCache();
    res.json({ status: 'success' });
}));
app.delete('/api/admin/delete-question/:id', ADMIN, wrap(async (req, res) => { await supabase.from('questions').delete().eq('id', req.params.id); clearQCache(); res.json({ status: 'success' }); }));
app.delete('/api/admin/delete-exam/:exam_id', ADMIN, wrap(async (req, res) => { await supabase.from('questions').delete().eq('exam_id', req.params.exam_id); clearQCache(); res.json({ status: 'success' }); }));
app.delete('/api/admin/clear-questions', ADMIN, wrap(async (req, res) => { await supabase.from('questions').delete().neq('id', 0); clearQCache(); res.json({ status: 'success' }); }));

app.post('/api/admin/upload-excel', STAFF, upload.single('file'), wrap(async (req, res) => {
    try {
        if (!req.file) return res.json({ status: 'error', message: 'File kosong!' });
        const examId = (req.body.exam_id || '').trim();
        if (examId && !guruBolehExam(aksesGuru(req), examId)) return res.json({ status: 'error', message: 'Kode ujian ini bukan mapel yang Anda ampu.' });
        if (!examId) return res.json({ status: 'error', message: 'Kode Ujian wajib diisi!' });
        const wb = XLSX.readFile(req.file.path);
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
        const bsMap = { B: 'A', S: 'B', BENAR: 'A', SALAH: 'B', T: 'A', TS: 'B', SESUAI: 'A', TIDAK: 'B' };
        const questions = rows.map(row => {
            const tipe = String(row.Tipe || row.tipe || 'PG').toUpperCase().trim();
            const tanya = String(row.Pertanyaan || row.pertanyaan || row.tanya || '').trim();
            if (!tanya) return null;
            const opts = ['Opsi_A', 'Opsi_B', 'Opsi_C', 'Opsi_D', 'Opsi_E', 'Opsi_F', 'Opsi_G'].map(c => String(row[c] || '').trim()).filter(o => o);
            const kunciRaw = String(row.Kunci || row.kunci || '').trim();
            let kunci = kunciRaw;
            if (tipe === 'BS' || tipe === 'TS') kunci = kunciRaw.split(',').map(k => bsMap[k.trim().toUpperCase()] || k.trim()).join(',');
            else if (tipe === 'PG') kunci = kunciRaw.toUpperCase().charAt(0);
            else if (tipe === 'PGK' || tipe === 'SIFAT') kunci = kunciRaw.toUpperCase().replace(/\s/g, '');
            return { exam_id: examId, tipe, tanya, opsi_json: opts.join('|||'), kunci, media_path: String(row.Link_Gambar || row.link_gambar || row.media_path || '').trim(), skor: parseFloat(row.Skor || row.skor || 1) || 1, gform_url: '' };
        }).filter(Boolean);
        if (!questions.length) return res.json({ status: 'error', message: 'Tidak ada data soal valid di file.' });
        const { error } = await supabase.from('questions').insert(questions);
        clearQCache();
        if (error) throw error;
        res.json({ status: 'success', message: `${questions.length} soal berhasil diimport dari Excel!`, total: questions.length });
    } finally {
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    }
}));

// Parsing Word di server (opsional; klien juga punya parser sendiri)
app.post('/api/admin/upload-word', STAFF, upload.single('file'), wrap(async (req, res) => {
    try {
        if (!req.file) return res.json({ status: 'error', message: 'File kosong!' });
        const examId = (req.body.exam_id || '').trim();
        if (examId && !guruBolehExam(aksesGuru(req), examId)) return res.json({ status: 'error', message: 'Kode ujian ini bukan mapel yang Anda ampu.' });
        const raw = await mammoth.convertToHtml({ path: req.file.path });
        const tableM = raw.value.match(/<table[\s\S]*?>([\s\S]*?)<\/table>/i);
        if (!tableM) {
            const txt = await mammoth.extractRawText({ path: req.file.path });
            return res.json({ status: 'no_table', text_mentah: txt.value });
        }
        const rows = (tableM[1].match(/<tr[\s\S]*?>([\s\S]*?)<\/tr>/gi) || []).map(tr =>
            (tr.match(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi) || []).map(tc => tc.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim()));
        const headers = (rows[0] || []).map(h => h.toLowerCase().replace(/\s+/g, '_'));
        const col = n => headers.indexOf(n);
        const get = (r, i) => (i >= 0 && r[i]) ? r[i].trim() : '';
        if (col('pertanyaan') < 0) return res.json({ status: 'error', message: "Kolom 'Pertanyaan' tidak ditemukan." });
        const questions = rows.slice(1).map(r => {
            const tanya = get(r, col('pertanyaan')); if (!tanya) return null;
            const tipe = (get(r, col('tipe')) || 'PG').toUpperCase();
            const opsi = ['opsi_a', 'opsi_b', 'opsi_c', 'opsi_d', 'opsi_e'].map(c => get(r, col(c))).filter(Boolean);
            return { exam_id: examId, tipe, tanya, opsi_json: opsi.join('|||'), kunci: get(r, col('kunci')).toUpperCase(), media_path: get(r, col('link_gambar')), skor: parseFloat(get(r, col('skor')).replace(',', '.')) || 1, gform_url: '' };
        }).filter(Boolean);
        res.json({ status: 'success', questions, total: questions.length });
    } finally {
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    }
}));

// ============================================================
// 7. MANAJEMEN PENGGUNA (admin)
// ============================================================
app.get('/api/admin/users', ADMIN, wrap(async (req, res) => {
    const data = await ambilSemua(() => supabase.from('users').select('*').order('id', { ascending: false }));
    res.json(data || []);
}));
// Kolom users.ruang (ruang ujian) & users.jk (jenis kelamin L/P) bersifat opsional:
// bila belum ada di database, data lain tetap tersimpan dan admin diberi peringatan.
let opsionalMatiSampai = 0;
const opsionalError = e => !!(e && /(ruang|\bjk\b|\bhp\b)/i.test(e.message || '') && /(column|schema cache)/i.test(e.message || ''));
const tanpaOpsional = p => Array.isArray(p) ? p.map(({ ruang, jk, hp, ...x }) => x) : (({ ruang, jk, hp, ...x }) => x)(p);
const adaIsiOpsional = p => (Array.isArray(p) ? p : [p]).some(x => x && (String(x.ruang || '').trim() !== '' || String(x.jk || '').trim() !== '' || String(x.hp || '').trim() !== ''));
async function tulisUser(run, payload) {
    if (Date.now() >= opsionalMatiSampai) {
        const r = await run(payload);
        if (!opsionalError(r.error)) return { error: r.error, ruangHilang: false };
        opsionalMatiSampai = Date.now() + 30000; // coba lagi 30 dtk kemudian (mis. setelah migrasi dijalankan)
    }
    const kosong = tanpaOpsional(payload);
    const r2 = (Array.isArray(kosong) ? kosong.length : Object.keys(kosong).length) ? await run(kosong) : { error: null };
    return { error: r2.error, ruangHilang: adaIsiOpsional(payload) };
}
// Nomor HP/WA orang tua (users.hp): dinormalkan ke 62xxx bila valid, bila tidak disimpan apa adanya
const hpDari = row => { const v = row.hp !== undefined ? row.hp : (row.no_hp !== undefined ? row.no_hp : (row.nohp !== undefined ? row.nohp : (row.wa !== undefined ? row.wa : row.nomor_hp))); if (v === undefined) return undefined; const t = String(v === null ? '' : v).trim(); return normWa(t) || t; };
const PESAN_RUANG = 'Kolom "ruang" / "jk" / "hp" belum ada di database: jalankan file supabase-migration.sql di Supabase (SQL Editor), lalu simpan ulang data ruang dan jenis kelamin.';
const JK_L = new Set(['l', 'lk', 'laki', 'laki-laki', 'laki laki', 'lakilaki', 'm', 'male', 'pria']);
const JK_P = new Set(['p', 'pr', 'perempuan', 'f', 'female', 'wanita']);
const normJk = v => { const t = String(v || '').trim().toLowerCase(); return JK_L.has(t) ? 'L' : JK_P.has(t) ? 'P' : ''; };
const jkDari = row => { const v = row.jk !== undefined ? row.jk : (row.jenis_kelamin !== undefined ? row.jenis_kelamin : row.kelamin); return v === undefined ? undefined : normJk(v); };

app.post('/api/admin/add-user', ADMIN, wrap(async (req, res) => {
    const u = { name: String(req.body.name || '').trim(), username: String(req.body.username || '').trim(), password: String(req.body.password || '').trim(), role: String(req.body.role || 'siswa').toLowerCase(), kelas: String(req.body.kelas || '').trim(), mapel: String(req.body.mapel || '').trim(), ruang: String(req.body.ruang || '').trim(), jk: normJk(req.body.jk), hp: hpDari(req.body) || '' };
    if (!u.name || !u.username || !u.password) return res.json({ status: 'error', message: 'Nama, username, dan password wajib diisi.' });
    const { data: ex } = await supabase.from('users').select('id').eq('username', u.username).maybeSingle();
    if (ex) return res.json({ status: 'error', message: `Username "${u.username}" sudah dipakai.` });
    const { error, ruangHilang } = await tulisUser(p => supabase.from('users').insert([p]), u);
    if (error) return res.json({ status: 'error', message: error.message });
    res.json({ status: 'success', warning: ruangHilang ? PESAN_RUANG : null });
}));
app.put('/api/admin/update-user', ADMIN, wrap(async (req, res) => {
    const upd = { name: req.body.name, username: req.body.username, password: req.body.password, role: String(req.body.role || 'siswa').toLowerCase(), kelas: req.body.kelas || '', mapel: req.body.mapel || '', ruang: String(req.body.ruang || '').trim(), jk: normJk(req.body.jk), hp: hpDari(req.body) || '' };
    const { error, ruangHilang } = await tulisUser(p => supabase.from('users').update(p).eq('username', req.body.old_username), upd);
    if (error) return res.json({ status: 'error', message: error.message });
    res.json({ status: 'success', warning: ruangHilang ? PESAN_RUANG : null });
}));
// Simpan hasil pembagian ruang otomatis: groups = [{ ruang: 'R1', usernames: [...] }, ...]
app.post('/api/admin/set-ruang', ADMIN, wrap(async (req, res) => {
    const groups = Array.isArray(req.body.groups) ? req.body.groups : [];
    if (!groups.length) return res.json({ status: 'error', message: 'Data pembagian ruang kosong.' });
    let total = 0;
    for (const g of groups) {
        const ruang = String(g.ruang || '').trim().slice(0, 40);
        const names = (g.usernames || []).map(String).filter(Boolean);
        if (!ruang || !names.length) continue;
        for (let i = 0; i < names.length; i += 150) {
            const part = names.slice(i, i + 150);
            const r = await tulisUser(p => supabase.from('users').update(p).in('username', part).eq('role', 'siswa'), { ruang });
            if (r.ruangHilang) return res.json({ status: 'error', message: PESAN_RUANG });
            if (r.error) return res.json({ status: 'error', message: r.error.message });
            total += part.length;
        }
    }
    res.json({ status: 'success', total });
}));
app.delete('/api/admin/delete-user/:username', ADMIN, wrap(async (req, res) => {
    if (req.params.username === req.user.username) return res.json({ status: 'error', message: 'Tidak bisa menghapus akun yang sedang dipakai.' });
    await supabase.from('users').delete().eq('username', req.params.username);
    res.json({ status: 'success' });
}));
app.delete('/api/admin/clear-users', ADMIN, wrap(async (req, res) => {
    await supabase.from('users').delete().neq('role', 'admin');
    res.json({ status: 'success' });
}));

app.post('/api/admin/import-users', ADMIN, wrap(async (req, res) => {
    const { data } = req.body;
    if (!data || !data.length) return res.json({ status: 'error', message: 'Data kosong' });
    const toProcess = data.map(row => ({
        username: String(row.username || '').trim(), name: String(row.nama || row.name || '').trim(),
        password: String(row.password || row.pass || '').trim(), role: String(row.role || 'siswa').toLowerCase().trim(),
        kelas: String(row.kelas || '').trim(), mapel: String(row.mapel || '').trim(),
        ruang: row.ruang === undefined ? undefined : String(row.ruang || '').trim(), // undefined = file tidak punya kolom ruang → data ruang lama tidak ditimpa
        jk: jkDari(row), hp: hpDari(row), sandiBawaan: row.sandiBawaan === true,
    })).filter(r => r.username && r.password);
    if (!toProcess.length) return res.json({ status: 'error', message: 'Data tidak valid.' });
    const existing = await ambilSemua(() => supabase.from('users').select('username').order('id', { ascending: true }));
    const existingSet = new Set((existing || []).map(u => u.username));
    const toInsert = toProcess.filter(u => !existingSet.has(u.username)).map(({ sandiBawaan, ...u }) => u);
    const toUpdate = toProcess.filter(u => existingSet.has(u.username));
    let ruangHilang = false;
    if (toInsert.length) { const r = await tulisUser(p => supabase.from('users').insert(p), toInsert); if (r.error) return res.json({ status: 'error', message: r.error.message }); ruangHilang = ruangHilang || r.ruangHilang; }
    for (const u of toUpdate) { const r = await tulisUser(p => supabase.from('users').update(p).eq('username', u.username), { name: u.name, ...(u.sandiBawaan ? {} : { password: u.password }), role: u.role, kelas: u.kelas, mapel: u.mapel, ruang: u.ruang, jk: u.jk, hp: u.hp }); ruangHilang = ruangHilang || r.ruangHilang; }
    res.json({ status: 'success', imported: toProcess.length, inserted: toInsert.length, updated: toUpdate.length, warning: ruangHilang ? PESAN_RUANG : null });
}));

// Ganti password akun sendiri (admin & guru)
app.post('/api/account/password', auth(), wrap(async (req, res) => {
    const { old_password, new_password } = req.body;
    if (!new_password || String(new_password).length < 4) return res.json({ status: 'error', message: 'Password baru minimal 4 karakter.' });
    const { data } = await supabase.from('users').select('id').eq('username', req.user.username).eq('password', old_password).maybeSingle();
    if (!data) return res.json({ status: 'error', message: 'Password lama salah.' });
    await supabase.from('users').update({ password: new_password }).eq('username', req.user.username);
    res.json({ status: 'success' });
}));

// ============================================================
// JADWAL UJIAN & PENGAWAS RUANG (disimpan di tabel config, kunci 'jadwal_pengawas')
// Aturan yang dijaga server:
//  1. Maksimal 2 jadwal mapel per hari
//  2. Guru yang mapelnya diujikan pada hari itu tidak boleh mengawas (seluruh sesi hari itu)
//  3. Satu guru tidak boleh mengawas dua ruang pada jadwal yang sama
//  4. Tiap ruang memiliki N pengawas yang berbeda (N = pengaturan 'perRuang', 1–4, bawaan 2)
// ============================================================
const JP_KEY = 'jadwal_pengawas';
const JP_ALIAS = [['mtk','matematika','mat','math'],['ipa','ilmupengetahuanalam','sains'],['ips','ilmupengetahuansosial'],['bin','bind','bindo','bahasaindonesia','indo'],['bing','big','ing','bahasainggris','inggris'],['pkn','ppkn','pancasila','pendidikankewarganegaraan'],['pai','pabp','agamaislam','pendidikanagamaislam'],['pak','agamakristen','pendidikanagamakristen','pakris'],['inf','tik','informatika'],['sbk','sbdp','senibudaya','seni','senbud'],['pjok','pjkr','penjas','penjaskes','olahraga'],['prk','prakarya'],['mulok','muatanlokal']];
const subjekKode = c => { const m = alnumLow(c).match(/^[a-z]+/); if (!m) return ''; const g = JP_ALIAS.find(x => x.includes(m[0])); return g ? g[0] : m[0]; };
const subjekGuru = mapelStr => {
    const t = String(mapelStr || '').trim();
    if (!t || /^semua/i.test(t)) return [];
    return [...new Set(t.split(/[,;\n]/).map(subjekKode).filter(Boolean))];
};
async function getJP() {
    try {
        const { data: row } = await supabase.from('config').select('*').eq('key', JP_KEY).maybeSingle();
        const v = row && row.value ? JSON.parse(row.value) : null;
        if (v && Array.isArray(v.jadwal)) return { jadwal: v.jadwal, tugas: v.tugas && typeof v.tugas === 'object' ? v.tugas : {}, perRuang: jpPerRuang(v.perRuang) };
    } catch (e) { /* belum ada */ }
    return { jadwal: [], tugas: {}, perRuang: 2 };
}
const jpPerRuang = v => Math.min(4, Math.max(1, parseInt(v) || 2));
function bersihJP(b) {
    const perRuang = jpPerRuang(b.perRuang);
    const mentah = Array.isArray(b.jadwal) ? b.jadwal : [];
    const jam = v => /^\d{1,2}:\d{2}$/.test(String(v || '')) ? String(v).padStart(5, '0') : '';
    const jadwal = mentah.map(j => ({
        id: String(j.id || '').slice(0, 40), tanggal: String(j.tanggal || '').slice(0, 10), sesi: parseInt(j.sesi) || 0,
        mulai: jam(j.mulai), selesai: jam(j.selesai),
        paket: (Array.isArray(j.paket) ? j.paket : []).map(p => String(p).trim().slice(0, 80)).filter(Boolean).slice(0, 40),
    }));
    const ids = new Set();
    for (const j of jadwal) {
        if (!j.id || ids.has(j.id)) return { error: 'Data jadwal tidak valid (ID kosong/ganda).' };
        ids.add(j.id);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(j.tanggal)) return { error: 'Tanggal jadwal tidak valid.' };
        if (j.sesi !== 1 && j.sesi !== 2) return { error: 'Sesi harus 1 atau 2.' };
        if (!j.paket.length) return { error: `Jadwal ${j.tanggal} sesi ${j.sesi} belum memiliki mata pelajaran.` };
    }
    const tugas = {};
    jadwal.forEach(j => {
        const src = (b.tugas && typeof b.tugas === 'object') ? b.tugas[j.id] : null;
        if (!src || typeof src !== 'object') return;
        const out = {};
        Object.keys(src).slice(0, 300).forEach(r => {
            const ruang = String(r).trim().slice(0, 40);
            if (ruang) out[ruang] = (Array.isArray(src[r]) ? src[r] : []).map(x => String(x || '').trim()).filter(Boolean).slice(0, perRuang);
        });
        tugas[j.id] = out;
    });
    return { jadwal, tugas, perRuang };
}
function validasiJP(jp, gurus) {
    const err = [], warn = [];
    const guruMap = new Map(gurus.map(g => [g.username, g]));
    const perHari = {};
    jp.jadwal.forEach(j => { (perHari[j.tanggal] = perHari[j.tanggal] || []).push(j); });
    Object.entries(perHari).forEach(([tgl, arr]) => {
        if (arr.length > 2) err.push(`Tanggal ${tgl}: maksimal 2 jadwal mapel per hari (saat ini ${arr.length}).`);
        const sesi = arr.map(a => a.sesi);
        if (new Set(sesi).size !== sesi.length) err.push(`Tanggal ${tgl}: nomor sesi ganda.`);
    });
    jp.jadwal.forEach(j => {
        const label = `${j.tanggal} sesi ${j.sesi}`;
        const subjekHari = new Set((perHari[j.tanggal] || []).flatMap(x => x.paket.map(subjekKode)));
        const dipakai = new Map();
        let kurang = 0;
        Object.entries(jp.tugas[j.id] || {}).forEach(([ruang, list]) => {
            if (list.length > jp.perRuang) err.push(`${label} · ${ruang}: maksimal ${jp.perRuang} pengawas per ruang.`);
            if (new Set(list).size !== list.length) err.push(`${label} · ${ruang}: pengawas yang sama dipilih dua kali.`);
            list.forEach(u => {
                const g = guruMap.get(u);
                if (!g) { err.push(`${label} · ${ruang}: "${u}" bukan akun guru.`); return; }
                if (subjekGuru(g.mapel).some(s => subjekHari.has(s))) err.push(`${label} · ${ruang}: ${g.name} tidak boleh mengawas karena mapelnya diujikan pada hari itu.`);
                if (dipakai.has(u) && dipakai.get(u) !== ruang) err.push(`${label}: ${g.name} mengawas dua ruang (${dipakai.get(u)} dan ${ruang}).`);
                dipakai.set(u, ruang);
            });
            if (list.length < jp.perRuang) kurang++;
        });
        if (kurang) warn.push(`${label}: ${kurang} ruang belum memiliki ${jp.perRuang} pengawas.`);
    });
    return { err: [...new Set(err)], warn };
}
app.get('/api/admin/jadwal-pengawas', ADMIN, wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await getJP());
}));
app.put('/api/admin/jadwal-pengawas', ADMIN, wrap(async (req, res) => {
    const jp = bersihJP(req.body || {});
    if (jp.error) return res.json({ status: 'error', message: jp.error, errors: [jp.error] });
    const { data: gurus } = await supabase.from('users').select('username, name, mapel').eq('role', 'guru');
    const { err, warn } = validasiJP(jp, gurus || []);
    if (err.length) return res.json({ status: 'error', message: err[0], errors: err });
    const { error } = await supabase.from('config').upsert({ key: JP_KEY, value: JSON.stringify(jp) }, { onConflict: 'key' });
    if (error) return res.json({ status: 'error', message: error.message, errors: [error.message] });
    res.json({ status: 'success', warnings: warn });
}));

// ============================================================
// KIRIM HASIL UJIAN KE WA ORANG TUA (Fonnte). Tanpa migrasi SQL: data disimpan di tabel config.
//  wa_ortu = { username: "628..." }   wa_kkm = { def: 75, mapel: { mtk: 80 } }   wa_log = { "paket|username": {t, ok} }
// Token Fonnte dibaca dari environment variable FONNTE_TOKEN (tidak disimpan di kode/database).
// ============================================================
const FONNTE_TOKEN = process.env.FONNTE_TOKEN || '';
const NAMA_MAPEL = { mtk: 'Matematika', bin: 'Bahasa Indonesia', bing: 'Bahasa Inggris', ipa: 'IPA', ips: 'IPS', pkn: 'PPKn', pai: 'Pendidikan Agama Islam', pak: 'Pendidikan Agama Kristen', inf: 'Informatika', sbk: 'Seni Budaya', pjok: 'PJOK', prk: 'Prakarya', mulok: 'Muatan Lokal' };
async function getCfg(key, def) {
    try { const { data: row } = await supabase.from('config').select('*').eq('key', key).maybeSingle(); if (row && row.value) return { ...def, ...JSON.parse(row.value) }; } catch (e) { /* belum ada */ }
    return def;
}
const setCfg = (key, val) => { if (key === 'periode' && typeof periodeCache !== 'undefined') periodeCache.delete(curSk()); return setCfgRaw(key, val); };
const setCfgRaw = (key, val) => supabase.from('config').upsert({ key, value: JSON.stringify(val) }, { onConflict: 'key' });
function normWa(v) {
    let d = String(v || '').replace(/\D/g, '');
    if (!d) return '';
    if (d.startsWith('0')) d = '62' + d.slice(1); else if (d.startsWith('8')) d = '62' + d;
    return /^62\d{8,13}$/.test(d) ? d : null; // null = tidak valid
}
const kkmUntuk = (kkm, paket) => { const k = subjekKode(paket); const v = kkm.mapel && kkm.mapel[k] !== undefined ? kkm.mapel[k] : kkm.def; return Number.isFinite(+v) ? +v : 75; };
// Pesan dibuat bervariasi (sapaan, susunan, penutup) agar tidak identik untuk semua penerima. Variasi dipilih
// dari "seed" (username + paket) sehingga pratinjau sama persis dengan yang terkirim dan kirim ulang tidak berubah.
const hashSeed = str => { let h = 2166136261; for (const c of String(str)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
const waktuSalam = () => { const j = parseInt(new Date().toLocaleString('en-GB', { hour: '2-digit', hour12: false, timeZone: process.env.TZ_DISPLAY || 'Asia/Makassar' })); return j < 11 ? 'pagi' : j < 15 ? 'siang' : j < 18 ? 'sore' : 'malam'; };
function susunPesanWa({ nama, kelas, paket, tanggal, nilai, kkm, sekolah, seed }) {
    const mp = NAMA_MAPEL[subjekKode(paket)] || paket;
    const n = parseFloat(String(nilai).replace(',', '.'));
    const tuntas = Number.isFinite(n) && n >= kkm;
    const angka = Number.isFinite(n) ? (Number.isInteger(n) ? String(n) : n.toFixed(1)) : String(nilai);
    const h = hashSeed(seed || (nama + '|' + paket));
    const pick = (arr, k) => arr[(h >>> (k * 3)) % arr.length]; // tiap bagian memakai bit berbeda dari hash
    const kls = kelas && kelas !== '-' ? ` (Kelas ${kelas})` : '';
    const tgl = tanggal ? `, ${tanggal}` : '';
    const sapa = pick([
        `Yth. Orang tua/wali dari *${nama}*${kls}.`,
        `Assalamu'alaikum Bapak/Ibu, orang tua/wali dari *${nama}*${kls}.`,
        `Selamat ${waktuSalam()}, Bapak/Ibu orang tua/wali dari *${nama}*${kls}.`,
        `Kepada Yth. Bapak/Ibu orang tua/wali *${nama}*${kls}.`,
        `Bapak/Ibu orang tua/wali dari *${nama}*${kls}, salam sejahtera.`,
    ], 0);
    const pembuka = pick([
        `Berikut hasil ujian *${mp}*${tgl}:`,
        `Kami sampaikan hasil ujian *${mp}*${tgl} sebagai berikut:`,
        `Informasi hasil ujian *${mp}*${tgl}:`,
        `Hasil ujian *${mp}* untuk putra/putri Bapak/Ibu${tanggal ? ` (${tanggal})` : ''}:`,
    ], 1);
    const labelNilai = pick(['Nilai', 'Perolehan nilai', 'Nilai akhir'], 2);
    const labelStatus = pick(['Status', 'Keterangan', 'Ketuntasan'], 3);
    const status = tuntas ? 'TUNTAS' : 'BELUM TUNTAS (REMEDIAL)';
    const baris = `${labelNilai}: *${angka}*\n${labelStatus}: *${status}* (KKM ${kkm})`;
    const catatan = tuntas
        ? pick(['Catatan: nilai ini bukan nilai rapor.', 'Mohon diperhatikan, nilai ini bukan nilai rapor.', 'Perlu diketahui, nilai ini bukan merupakan nilai rapor.'], 4)
        : pick([
            'Catatan: nilai ini bukan nilai rapor. Namun, siswa tetap wajib mengikuti remedial/perbaikan sampai tuntas. Informasi jadwal remedial akan disampaikan oleh sekolah.',
            'Mohon diperhatikan, nilai ini bukan nilai rapor. Siswa tetap perlu mengikuti remedial/perbaikan sampai tuntas, dan jadwalnya akan diinformasikan oleh sekolah.',
            'Perlu diketahui, nilai ini bukan merupakan nilai rapor. Siswa diwajibkan mengikuti remedial/perbaikan hingga tuntas; jadwal remedial akan disampaikan pihak sekolah.',
        ], 4);
    const penutup = pick([`— ${sekolah}`, `Terima kasih.\n— ${sekolah}`, `Hormat kami,\n${sekolah}`, `Salam,\n${sekolah}`], 5);
    return `${sapa}\n\n${pembuka}\n${baris}\n\n${catatan}\n\n${penutup}`;
}
// Pesan satu hari ujian: semua mata pelajaran yang dikerjakan siswa pada tanggal itu digabung dalam satu pesan.
// daftar = [{ paket, nilai, kkm }]. Satu mapel saja memakai susunPesanWa (format lama).
function susunPesanWaHari({ nama, kelas, tanggal, daftar, sekolah, seed }) {
    if (daftar.length === 1) return susunPesanWa({ nama, kelas, paket: daftar[0].paket, tanggal, nilai: daftar[0].nilai, kkm: daftar[0].kkm, sekolah, seed });
    const h = hashSeed(seed || (nama + '|' + tanggal));
    const pick = (arr, k) => arr[(h >>> (k * 3)) % arr.length];
    const kls = kelas && kelas !== '-' ? ` (Kelas ${kelas})` : '';
    const fmt = v => { const n = parseFloat(String(v).replace(',', '.')); return Number.isFinite(n) ? (Number.isInteger(n) ? String(n) : n.toFixed(1)) : String(v); };
    const baris = daftar.map(d => { const n = parseFloat(String(d.nilai).replace(',', '.')); const t = Number.isFinite(n) && n >= d.kkm; return `• ${NAMA_MAPEL[subjekKode(d.paket)] || d.paket}: *${fmt(d.nilai)}* — ${t ? 'TUNTAS' : 'BELUM TUNTAS'} (KKM ${d.kkm})`; });
    const remedial = daftar.filter(d => { const n = parseFloat(String(d.nilai).replace(',', '.')); return !(Number.isFinite(n) && n >= d.kkm); }).map(d => NAMA_MAPEL[subjekKode(d.paket)] || d.paket);
    const sapa = pick([
        `Yth. Orang tua/wali dari *${nama}*${kls}.`,
        `Assalamu'alaikum Bapak/Ibu, orang tua/wali dari *${nama}*${kls}.`,
        `Selamat ${waktuSalam()}, Bapak/Ibu orang tua/wali dari *${nama}*${kls}.`,
        `Kepada Yth. Bapak/Ibu orang tua/wali *${nama}*${kls}.`,
        `Bapak/Ibu orang tua/wali dari *${nama}*${kls}, salam sejahtera.`,
    ], 0);
    const pembuka = pick([
        `Berikut hasil ujian tanggal ${tanggal}:`,
        `Kami sampaikan hasil ujian pada tanggal ${tanggal} sebagai berikut:`,
        `Informasi hasil ujian tanggal ${tanggal}:`,
        `Hasil ujian putra/putri Bapak/Ibu pada tanggal ${tanggal}:`,
    ], 1);
    const catatan = !remedial.length
        ? pick(['Catatan: nilai ini bukan nilai rapor.', 'Mohon diperhatikan, nilai ini bukan nilai rapor.', 'Perlu diketahui, nilai ini bukan merupakan nilai rapor.'], 4)
        : pick([
            `Catatan: nilai ini bukan nilai rapor. Untuk ${remedial.join(', ')}, siswa tetap wajib mengikuti remedial/perbaikan sampai tuntas. Informasi jadwal remedial akan disampaikan oleh sekolah.`,
            `Mohon diperhatikan, nilai ini bukan nilai rapor. Siswa perlu mengikuti remedial/perbaikan sampai tuntas untuk ${remedial.join(', ')}, dan jadwalnya akan diinformasikan oleh sekolah.`,
            `Perlu diketahui, nilai ini bukan merupakan nilai rapor. Siswa diwajibkan mengikuti remedial/perbaikan hingga tuntas pada ${remedial.join(', ')}; jadwal remedial akan disampaikan pihak sekolah.`,
        ], 4);
    const penutup = pick([`— ${sekolah}`, `Terima kasih.\n— ${sekolah}`, `Hormat kami,\n${sekolah}`, `Salam,\n${sekolah}`], 5);
    return `${sapa}\n\n${pembuka}\n${baris.join('\n')}\n\n${catatan}\n\n${penutup}`;
}
async function kirimFonnte(target, message) {
    const ac = new AbortController(), to = setTimeout(() => ac.abort(), 8000);
    try {
        const r = await fetch('https://api.fonnte.com/send', { method: 'POST', headers: { Authorization: FONNTE_TOKEN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ target, message, countryCode: '62' }).toString(), signal: ac.signal });
        const j = await r.json().catch(() => ({}));
        return j && j.status === true ? { ok: true } : { ok: false, reason: (j && (j.reason || j.message)) || 'Ditolak Fonnte' };
    } catch (e) { return { ok: false, reason: e.name === 'AbortError' ? 'Waktu habis' : e.message }; }
    finally { clearTimeout(to); }
}
app.get('/api/admin/wa-data', ADMIN, wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const [nomor, kkm, log] = await Promise.all([getCfg('wa_ortu', {}), getCfg('wa_kkm', { def: 75, mapel: {} }), getCfg('wa_log', {})]);
    res.json({ nomor, kkm, log, fonnte: !!FONNTE_TOKEN });
}));
app.put('/api/admin/wa-nomor', ADMIN, wrap(async (req, res) => {
    const ubah = (req.body && typeof req.body.nomor === 'object' && req.body.nomor) || {};
    const nomor = await getCfg('wa_ortu', {}), salah = [];
    Object.keys(ubah).slice(0, 2000).forEach(u => {
        const v = String(ubah[u] || '').trim();
        if (!v) { delete nomor[u]; return; }
        const n = normWa(v);
        if (n === null) salah.push(u); else nomor[u] = n;
    });
    const { error } = await setCfg('wa_ortu', nomor);
    if (error) return res.json({ status: 'error', message: error.message });
    res.json({ status: 'success', nomor, salah });
}));
app.put('/api/admin/wa-kkm', ADMIN, wrap(async (req, res) => {
    const b = req.body || {}, def = Math.min(100, Math.max(0, parseFloat(b.def)));
    if (!Number.isFinite(def)) return res.json({ status: 'error', message: 'KKM tidak valid' });
    const mapel = {};
    Object.entries(b.mapel || {}).forEach(([k, v]) => { const n = parseFloat(v); if (/^[a-z]+$/.test(k) && Number.isFinite(n)) mapel[k] = Math.min(100, Math.max(0, n)); });
    const { error } = await setCfg('wa_kkm', { def, mapel });
    if (error) return res.json({ status: 'error', message: error.message });
    res.json({ status: 'success' });
}));
// body: { tanggal: "1/12/2026", items: [username...], dryRun?, tes?: "08..." }  (satu pesan per siswa untuk semua mapel pada tanggal itu)
app.post('/api/admin/wa-kirim', ADMIN, wrap(async (req, res) => {
    const b = req.body || {}, dari = String(b.tanggal || '').trim();
    if (!dari) return res.json({ status: 'error', message: 'Tanggal ujian belum dipilih' });
    // rentang tanggal (opsional): hasil semua mapel dari tanggal "tanggal" sampai "sampai" digabung dalam satu pesan
    const urutTgl = t => { const m = String(t).split('/'); return (+m[2] || 0) * 10000 + (+m[1] || 0) * 100 + (+m[0] || 0); };
    const sampai = String(b.sampai || '').trim(), rentang = !!sampai && sampai !== dari && urutTgl(sampai) > urutTgl(dari);
    const tanggal = rentang ? `${dari} s.d. ${sampai}` : dari; // label pesan dan kunci log
    const usernames = (Array.isArray(b.items) ? b.items : []).map(String).slice(0, 10);
    if (!usernames.length) return res.json({ status: 'error', message: 'Tidak ada siswa dipilih' });
    if (!b.dryRun && !FONNTE_TOKEN) return res.json({ status: 'error', message: 'FONNTE_TOKEN belum dipasang di Vercel (Settings → Environment Variables).' });
    const [nomor, kkm, log, sek, { data: users }] = await Promise.all([
        getCfg('wa_ortu', {}), getCfg('wa_kkm', { def: 75, mapel: {} }), getCfg('wa_log', {}), getSekolah(),
        ambilSemua(() => supabase.from('users').select('*').in('username', usernames).order('id', { ascending: true })).then(data => ({ data })),
    ]);
    const pr = (await getPeriode()).aktif || '';
    const results = await ambilSemua(() => { let rq = supabase.from('results').select('student_name, mapel, nilai, kelas, tanggal').in('student_name', (users || []).map(u => u.name)).order('id', { ascending: true }); if (pr) rq = rq.eq('periode', pr); return rq; });
    const hari = (results || []).filter(r => { const t = String(r.tanggal || '').split('|')[0].trim(); return rentang ? (urutTgl(t) >= urutTgl(dari) && urutTgl(t) <= urutTgl(sampai)) : t === dari; });
    const hasil = [];
    for (const un of usernames) {
        const u = (users || []).find(x => x.username === un);
        if (!u) { hasil.push({ username: un, ok: false, reason: 'Siswa tidak ditemukan' }); continue; }
        let milik = hari.filter(r => r.student_name === u.name);
        if (rentang) { const u2 = new Map(); milik.forEach(r => { const o = u2.get(r.mapel); if (!o || urutTgl(String(r.tanggal || '').split('|')[0].trim()) >= urutTgl(String(o.tanggal || '').split('|')[0].trim())) u2.set(r.mapel, r); }); milik = [...u2.values()]; } // mapel yang sama lebih dari sekali: ambil yang terbaru
        milik.sort((a, c) => String(a.mapel).localeCompare(String(c.mapel), 'id', { numeric: true }));
        if (!milik.length) { hasil.push({ username: un, ok: false, reason: 'Belum ada nilai pada tanggal ini' }); continue; }
        const target = b.tes ? normWa(b.tes) : (nomor[un] || normWa(u.hp)); // nomor manual (menu WA) menimpa nomor dari data siswa
        if (!target) { hasil.push({ username: un, ok: false, reason: 'Nomor WA kosong/tidak valid' }); continue; }
        const r0 = milik[0];
        const pesan = susunPesanWaHari({ nama: u.name, kelas: (r0.kelas && r0.kelas !== '-') ? r0.kelas : u.kelas, tanggal, daftar: milik.map(r => ({ paket: r.mapel, nilai: r.nilai, kkm: kkmUntuk(kkm, r.mapel) })), sekolah: sek.nama_sekolah || 'Sekolah', seed: un + '|' + tanggal });
        if (b.dryRun) { hasil.push({ username: un, ok: true, pesan, target }); continue; }
        const k = await kirimFonnte(target, pesan);
        if (!b.tes) log[`${tanggal}|${un}`] = { t: new Date().toISOString(), ok: k.ok, reason: k.ok ? '' : k.reason };
        hasil.push({ username: un, ok: k.ok, reason: k.reason || '' });
        if (usernames.length > 1) await new Promise(r2 => setTimeout(r2, 1000 + Math.floor(Math.random() * 1000)));
    }
    if (!b.dryRun && !b.tes) await setCfg('wa_log', log);
    res.json({ status: 'success', hasil });
}));


// =============================================================
// NILAI IJAZAH (kelas 9) — data disimpan di tabel config: ij_set, ij_pd, ij_raport, ij_us
// =============================================================
const IJ_KUNCI = ['set', 'pd', 'raport', 'us'];
app.get('/api/admin/ijazah-data', ADMIN, wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const [set, pd, raport, us, users] = await Promise.all([
        getCfg('ij_set', null), getCfg('ij_pd', {}), getCfg('ij_raport', {}), getCfg('ij_us', {}),
        ambilSemua(() => supabase.from('users').select('username, name, kelas, role').eq('role', 'siswa').order('id', { ascending: true })),
    ]);
    res.json({ set, pd, raport, us, siswa: (users || []).map(u => ({ username: u.username, name: u.name, kelas: u.kelas || '' })) });
}));
app.put('/api/admin/ijazah-simpan', ADMIN, wrap(async (req, res) => {
    const b = req.body || {}, k = String(b.kunci || '');
    if (!IJ_KUNCI.includes(k)) return res.json({ status: 'error', message: 'Kunci tidak dikenal' });
    if (!b.data || typeof b.data !== 'object') return res.json({ status: 'error', message: 'Data kosong' });
    const teks = JSON.stringify(b.data);
    if (teks.length > 3 * 1024 * 1024) return res.json({ status: 'error', message: 'Data terlalu besar' });
    const { error } = await setCfg('ij_' + k, b.data);
    if (error) return res.json({ status: 'error', message: error.message });
    res.json({ status: 'success' });
}));
// Tarik nilai tulis dari hasil CBT: body { mapel: [{kode, awalan:[..]}], kelas9: ["9A",..] opsional }
app.post('/api/admin/ijazah-us-cbt', ADMIN, wrap(async (req, res) => {
    const b = req.body || {}, daftar = Array.isArray(b.mapel) ? b.mapel.slice(0, 30) : [];
    const byName = new Map();
    (Array.isArray(b.siswa) ? b.siswa : []).forEach(s => byName.set(String(s.name || '').trim().toLowerCase(), s.username));
    const pr = (await getPeriode()).aktif || '';
    const results = await ambilSemua(() => { let rq = supabase.from('results').select('id, student_name, mapel, nilai').order('id', { ascending: true }); if (pr) rq = rq.eq('periode', pr); return rq; });
    const rx = daftar.map(m => {
        const aw = (Array.isArray(m.awalan) ? m.awalan : []).map(a => String(a).trim().replace(/[^A-Za-z0-9]/g, '')).filter(Boolean);
        return { kode: String(m.kode), re: aw.length ? new RegExp('^(' + aw.join('|') + ')[-_ ]?(9|IX)', 'i') : null };
    });
    const out = {}, paket = {}; // out[username][kode] = nilai terbaru; paket[kode] = daftar nama paket yang cocok
    for (const r of results || []) {
        const un = byName.get(String(r.student_name || '').trim().toLowerCase());
        if (!un) continue;
        const nama = String(r.mapel || '');
        for (const m of rx) {
            if (!m.re || !m.re.test(nama)) continue;
            const v = parseFloat(r.nilai);
            if (!Number.isFinite(v)) continue;
            (out[un] = out[un] || {})[m.kode] = v; // urut id naik → yang terakhir menang
            (paket[m.kode] = paket[m.kode] || new Set()).add(nama);
        }
    }
    const pk = {}; Object.keys(paket).forEach(k => { pk[k] = [...paket[k]].sort(); });
    res.json({ status: 'success', nilai: out, paket: pk, jumlahHasil: (results || []).length });
}));

app.get('/api/admin/soal-khusus', ADMIN, wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    khususMap.delete(curSk()); res.json(await getKhusus());
}));
app.put('/api/admin/soal-khusus', ADMIN, wrap(async (req, res) => {
    const b = req.body || {};
    const siswa = [...new Set((Array.isArray(b.siswa) ? b.siswa : []).map(x => String(x).trim()).filter(Boolean))].slice(0, 2000);
    const map = {};
    Object.entries(b.map && typeof b.map === 'object' ? b.map : {}).forEach(([k, v]) => { const a = String(k).trim().slice(0, 80), z = String(v || '').trim().slice(0, 80); if (a && z && a !== z) map[a] = z; });
    const { error } = await supabase.from('config').upsert({ key: 'soal_khusus', value: JSON.stringify({ siswa, map }) }, { onConflict: 'key' });
    if (error) return res.json({ status: 'error', message: error.message });
    khususMap.delete(curSk()); clearQCache();
    res.json({ status: 'success' });
}));

module.exports = app;
