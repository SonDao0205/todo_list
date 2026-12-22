-- Measures the owner-scoped todo queries with and without todos_user_id_id_idx.
-- Run against an empty, migrated database: psql -d <db> -f scripts/explain.sql
\set ON_ERROR_STOP on
insert into users (name, email, password_hash)
select 'User ' || n, 'user' || n || '@example.test', 'seed' from generate_series(1, 1000) n;
insert into todos (user_id, title, description)
select 1 + n % 1000, 'Todo ' || md5(n::text), 'Seed' from generate_series(1, 300000) n;
vacuum analyze;

\echo '=== BEFORE: without todos_user_id_id_idx ==='
begin;
drop index todos_user_id_id_idx;
explain analyze select count(*) from todos where user_id = 42;
explain analyze select * from todos where user_id = 42 order by title, id limit 10;
explain analyze select * from todos where user_id = 42 order by id limit 10;
rollback;

\echo '=== AFTER: with todos_user_id_id_idx ==='
explain analyze select count(*) from todos where user_id = 42;
explain analyze select * from todos where user_id = 42 order by title, id limit 10;
explain analyze select * from todos where user_id = 42 order by id limit 10;
