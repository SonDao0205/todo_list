# Tự đánh giá

Môi trường: PostgreSQL 17, Redis (instance riêng cổng 6380), drizzle-orm 0.45.4, drizzle-kit 0.31.11.

| Phạm vi | Bằng chứng |
| --- | --- |
| Todo API: schema, migration | [PR #1](https://github.com/SonDao0205/todo_list/pull/1) (đã merge), [drizzle/](https://github.com/SonDao0205/todo_list/tree/main/drizzle) |
| Todo API: Redis không làm treo request, script EXPLAIN | [PR #2](https://github.com/SonDao0205/todo_list/pull/2) |
| Weather API: cache Redis có TTL | [weather_web_app PR #1](https://github.com/SonDao0205/weather_web_app/pull/1) |

## 1. Schema có quan hệ một–nhiều và ràng buộc unique

- [x] PR: https://github.com/SonDao0205/todo_list/pull/1
- File schema: https://github.com/SonDao0205/todo_list/blob/main/src/db/schema.ts
- Lưu ý: diff của PR #1 chỉ thêm một dòng chú thích vào file schema, vì nội dung schema đã được push thẳng lên `main` trước đó (commit `53a1e15`, `dd06c35`, `adde833`). Xem nội dung đầy đủ qua link file.
- Một–nhiều: `todos.user_id` tham chiếu `users.id` (`ON DELETE CASCADE`), kèm `relations` của Drizzle.
- Unique: `users.email` (`users_email_unique`).

## 2. Mọi thay đổi schema đi qua migration

- [x] Ba migration do `drizzle-kit generate` sinh ra, mỗi file chỉ có commit tạo ra nó.

```
$ git log --oneline -- drizzle/0000_create_users_and_todos.sql
53a1e15 Add Drizzle schema and initial migration for users and todos
$ git log --oneline -- drizzle/0001_create_todo_events.sql
dd06c35 Add todo_events table migration
$ git log --oneline -- drizzle/0002_add_todos_user_id_index.sql
adde833 Add composite index on todos(user_id, id)
```

## 3. Dựng lại database từ đầu chỉ bằng migration

- [x] Database mới tạo bằng `createdb`. Trước khi migrate, `\dt` trả về `Did not find any relations.`

```
> todo-list-api@1.0.0 db:migrate
> node --env-file-if-exists=.env node_modules/drizzle-kit/bin.cjs migrate

No config path provided, using default 'drizzle.config.ts'
Reading config file '/Users/mac/Documents/Work/training/todo_list_api/drizzle.config.ts'
Using 'pg' driver for database querying
[⣷] applying migrations...[2K[1G[✓] migrations applied successfully!
```

Schema sau khi migrate.

```
Table "public.users"
    Column     |           Type           | Collation | Nullable |              Default
---------------+--------------------------+-----------+----------+-----------------------------------
 id            | integer                  |           | not null | nextval('users_id_seq'::regclass)
 name          | text                     |           | not null |
 email         | text                     |           | not null |
 password_hash | text                     |           | not null |
 created_at    | timestamp with time zone |           | not null | now()
Indexes:
    "users_pkey" PRIMARY KEY, btree (id)
    "users_email_unique" UNIQUE CONSTRAINT, btree (email)
Referenced by:
    TABLE "todo_events" CONSTRAINT "todo_events_user_id_users_id_fk" FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    TABLE "todos" CONSTRAINT "todos_user_id_users_id_fk" FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE

                                       Table "public.todos"
   Column    |           Type           | Collation | Nullable |              Default
-------------+--------------------------+-----------+----------+-----------------------------------
 id          | integer                  |           | not null | nextval('todos_id_seq'::regclass)
 user_id     | integer                  |           | not null |
 title       | text                     |           | not null |
 description | text                     |           | not null |
 created_at  | timestamp with time zone |           | not null | now()
Indexes:
    "todos_pkey" PRIMARY KEY, btree (id)
    "todos_user_id_id_idx" btree (user_id, id)
Foreign-key constraints:
    "todos_user_id_users_id_fk" FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE

                                       Table "public.todo_events"
   Column   |           Type           | Collation | Nullable |                 Default
------------+--------------------------+-----------+----------+-----------------------------------------
 id         | integer                  |           | not null | nextval('todo_events_id_seq'::regclass)
 user_id    | integer                  |           | not null |
 todo_id    | integer                  |           | not null |
 action     | text                     |           | not null |
 created_at | timestamp with time zone |           | not null | now()
Indexes:
    "todo_events_pkey" PRIMARY KEY, btree (id)
Foreign-key constraints:
    "todo_events_user_id_users_id_fk" FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
```

## 4. Ghi hai bảng trong transaction

- [x] `createTodo`, `updateTodo`, `deleteTodo` ghi `todos` rồi `todo_events` trong `db.transaction`.
- Test `rolls back the todo when the second write of the transaction fails` ([test/api.test.ts](test/api.test.ts)) dùng trigger làm bước ghi thứ hai thất bại. Test xác nhận response `500`, `todos` và `todo_events` đều có 0 bản ghi.

Output `npm test`.

```
✔ validates request bodies, URL parameters, and pagination before modifying data
✔ registers and logs in with normalized email, and persists only a salted password hash
✔ protects every todo operation and lets the owner create, read, update, and delete
✔ rejects an expired token even when its signature and owner are valid
✔ shares the authentication rate limit across registration and login for one client
✔ filters the owner’s list before paginating and accepts an explicit sort order
✔ serializes simultaneous writes and enforces email uniqueness under concurrency
✔ rolls back the todo when the second write of the transaction fails
✔ serves todos from PostgreSQL without stalling when Redis is unreachable
✔ caches a todo in Redis with a TTL and evicts it on update and delete
ℹ tests 10
ℹ suites 0
ℹ pass 10
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

## 5. Index, đo trước và sau

- [x] Index `todos_user_id_id_idx` trên `(user_id, id)` (migration 0002). Dữ liệu mẫu 1.000 user, 300.000 todo, đo cho user 42. Lần đo "trước" drop index trong một transaction rồi rollback.

Chạy lại bằng `psql -d <database trống đã migrate> -f scripts/explain.sql` ([scripts/explain.sql](scripts/explain.sql)).

| Truy vấn (`where user_id = 42`) | Trước (ms) | Sau (ms) |
| --- | --- | --- |
| `count(*)` | 7,715 | 0,051 |
| `order by title, id limit 10` | 6,687 | 0,481 |
| `order by id limit 10` (mặc định của `GET /todos`) | 0,563 | 0,009 |

Trước khi có index.

```
QUERY PLAN
---------------------------------------------------------------------------------------------------------------------------------
 Finalize Aggregate  (cost=5973.03..5973.04 rows=1 width=8) (actual time=6.802..7.702 rows=1 loops=1)
   ->  Gather  (cost=5972.81..5973.02 rows=2 width=8) (actual time=6.726..7.699 rows=3 loops=1)
         Workers Planned: 2
         Workers Launched: 2
         ->  Partial Aggregate  (cost=4972.81..4972.82 rows=1 width=8) (actual time=4.149..4.149 rows=1 loops=3)
               ->  Parallel Seq Scan on todos  (cost=0.00..4972.50 rows=125 width=0) (actual time=0.039..4.138 rows=100 loops=3)
                     Filter: (user_id = 42)
                     Rows Removed by Filter: 99900
 Planning Time: 0.087 ms
 Execution Time: 7.715 ms
(10 rows)

                                                            QUERY PLAN
----------------------------------------------------------------------------------------------------------------------------------
 Limit  (cost=5975.22..5976.39 rows=10 width=59) (actual time=5.684..6.678 rows=10 loops=1)
   ->  Gather Merge  (cost=5975.22..6004.39 rows=250 width=59) (actual time=5.683..6.676 rows=10 loops=1)
         Workers Planned: 2
         Workers Launched: 2
         ->  Sort  (cost=4975.20..4975.51 rows=125 width=59) (actual time=4.414..4.414 rows=9 loops=3)
               Sort Key: title, id
               Sort Method: top-N heapsort  Memory: 26kB
               Worker 0:  Sort Method: top-N heapsort  Memory: 27kB
               Worker 1:  Sort Method: top-N heapsort  Memory: 26kB
               ->  Parallel Seq Scan on todos  (cost=0.00..4972.50 rows=125 width=59) (actual time=0.015..4.244 rows=100 loops=3)
                     Filter: (user_id = 42)
                     Rows Removed by Filter: 99900
 Planning Time: 0.075 ms
 Execution Time: 6.687 ms
(14 rows)

                                                           QUERY PLAN
--------------------------------------------------------------------------------------------------------------------------------
 Limit  (cost=0.42..400.52 rows=10 width=59) (actual time=0.010..0.559 rows=10 loops=1)
   ->  Index Scan using todos_pkey on todos  (cost=0.42..11963.42 rows=299 width=59) (actual time=0.010..0.559 rows=10 loops=1)
         Filter: (user_id = 42)
         Rows Removed by Filter: 9031
 Planning Time: 0.035 ms
 Execution Time: 0.563 ms
(6 rows)
```

Sau khi có index.

```
QUERY PLAN
--------------------------------------------------------------------------------------------------------------------------------------------
 Aggregate  (cost=14.40..14.41 rows=1 width=8) (actual time=0.046..0.046 rows=1 loops=1)
   ->  Index Only Scan using todos_user_id_id_idx on todos  (cost=0.42..13.65 rows=299 width=0) (actual time=0.030..0.038 rows=300 loops=1)
         Index Cond: (user_id = 42)
         Heap Fetches: 0
 Planning Time: 0.089 ms
 Execution Time: 0.051 ms
(6 rows)

                                                                  QUERY PLAN
----------------------------------------------------------------------------------------------------------------------------------------------
 Limit  (cost=919.15..919.18 rows=10 width=59) (actual time=0.476..0.477 rows=10 loops=1)
   ->  Sort  (cost=919.15..919.90 rows=299 width=59) (actual time=0.476..0.476 rows=10 loops=1)
         Sort Key: title, id
         Sort Method: top-N heapsort  Memory: 26kB
         ->  Bitmap Heap Scan on todos  (cost=10.74..912.69 rows=299 width=59) (actual time=0.037..0.215 rows=300 loops=1)
               Recheck Cond: (user_id = 42)
               Heap Blocks: exact=300
               ->  Bitmap Index Scan on todos_user_id_id_idx  (cost=0.00..10.66 rows=299 width=0) (actual time=0.017..0.017 rows=300 loops=1)
                     Index Cond: (user_id = 42)
 Planning Time: 0.015 ms
 Execution Time: 0.481 ms
(11 rows)

                                                               QUERY PLAN
-----------------------------------------------------------------------------------------------------------------------------------------
 Limit  (cost=0.42..39.26 rows=10 width=59) (actual time=0.005..0.007 rows=10 loops=1)
   ->  Index Scan using todos_user_id_id_idx on todos  (cost=0.42..1161.65 rows=299 width=59) (actual time=0.005..0.006 rows=10 loops=1)
         Index Cond: (user_id = 42)
 Planning Time: 0.012 ms
 Execution Time: 0.009 ms
(5 rows)
```

## 6. Cache Redis có TTL

- [x] Todo API: cache `GET /todos/:id`, TTL 60 giây. Lý do và độ cũ tối đa ở [README.md](README.md#cache-redis). Đo trên server đã build.

```
$ redis-cli -p 6380 TTL todo:1
60
$ sleep 3; redis-cli -p 6380 TTL todo:1
57
```

- [x] Weather API: cache `GET /api/weather`, TTL 12 giờ theo gợi ý của đề. Lý do và độ cũ tối đa ở [README của weather_web_app](https://github.com/SonDao0205/weather_web_app/blob/feat/redis-cache/README.md#cache-redis). Đo với Visual Crossing thật.

```
request 1: 200 1.118283s
request 2: 200 0.006263s
$ redis-cli -p 6380 TTL weather:location:london
43200
$ sleep 5; redis-cli -p 6380 TTL weather:location:london
43195
```

## Điểm cần lưu ý

- Redis mặc định cổng 6379 trên máy đòi mật khẩu, nên khi kiểm tra dùng instance riêng `redis-server --port 6380 --save '' --appendonly no`. `npm test` cần instance này đang chạy.
- Ảnh chụp trình duyệt và DevTools Network của Weather API (checklist chặng trước, trong `docs/pull-request.md` của weather_web_app) chưa được bổ sung.
