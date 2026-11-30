-- ============================================================
-- MULTI-SEKOLAH (SaaS) — jalankan SEKALI di Supabase → SQL Editor, LALU pasang env MULTI_SEKOLAH=1 di Vercel.
-- Data yang sudah ada otomatis menjadi sekolah "utama". Aman dijalankan ulang.
-- ============================================================

-- Daftar sekolah pelanggan (dikelola dari Panel Pusat)
create table if not exists sekolah (
    kode           text primary key,
    nama           text not null,
    status         text default 'aktif',      -- aktif | nonaktif
    berlaku_sampai date,                      -- kosong = tanpa batas
    catatan        text,
    dibuat         timestamptz default now()
);
alter table sekolah enable row level security;
insert into sekolah (kode, nama) values ('utama', 'SMP Negeri 2 Soyo Jaya') on conflict (kode) do nothing;

-- Kolom penanda sekolah pada semua tabel data (data lama = 'utama')
alter table users         add column if not exists sekolah text not null default 'utama';
alter table schedules     add column if not exists sekolah text not null default 'utama';
alter table questions     add column if not exists sekolah text not null default 'utama';
alter table results       add column if not exists sekolah text not null default 'utama';
alter table activity      add column if not exists sekolah text not null default 'utama';
alter table exam_sessions add column if not exists sekolah text not null default 'utama';
alter table media         add column if not exists sekolah text not null default 'utama';
alter table config        add column if not exists sekolah text not null default 'utama';

-- Hapus keunikan lama yang berlaku untuk seluruh database (username, siswa+ujian, kunci config), apa pun namanya
do $$
declare r record;
begin
    for r in
        select c.conrelid::regclass as tbl, c.conname
        from pg_constraint c
        where (c.conrelid = 'users'::regclass         and c.contype = 'u' and pg_get_constraintdef(c.oid) = 'UNIQUE (username)')
           or (c.conrelid = 'exam_sessions'::regclass and c.contype = 'u' and pg_get_constraintdef(c.oid) = 'UNIQUE (student_name, mapel)')
           or (c.conrelid = 'activity'::regclass      and c.contype = 'u' and pg_get_constraintdef(c.oid) = 'UNIQUE (student_name, exam_name)')
           or (c.conrelid = 'config'::regclass        and c.contype = 'p')
    loop
        execute format('alter table %s drop constraint %I', r.tbl, r.conname);
    end loop;
    for r in
        select i.indexname from pg_indexes i
        where i.schemaname = 'public' and (
              (i.tablename = 'users'         and i.indexdef ilike 'create unique index%(username)')
           or (i.tablename = 'activity'      and i.indexdef ilike 'create unique index%(student_name, exam_name)')
           or (i.tablename = 'exam_sessions' and i.indexdef ilike 'create unique index%(student_name, mapel)'))
    loop
        execute format('drop index if exists %I', r.indexname);
    end loop;
end $$;

-- Keunikan baru: per sekolah
create unique index if not exists users_sekolah_username_uniq      on users (sekolah, username);
create unique index if not exists activity_sekolah_student_uniq    on activity (sekolah, student_name, exam_name);
create unique index if not exists exam_sessions_sekolah_uniq       on exam_sessions (sekolah, student_name, mapel);
create unique index if not exists config_sekolah_key_uniq          on config (sekolah, key);

-- Percepat pencarian per sekolah
create index if not exists schedules_sekolah_idx on schedules (sekolah);
create index if not exists questions_sekolah_idx on questions (sekolah, exam_id);
create index if not exists results_sekolah_idx   on results (sekolah, mapel);
