# Tự đánh giá

Môi trường: PostgreSQL 17, Redis (instance riêng cổng 6380), drizzle-orm 0.45.4, drizzle-kit 0.31.11.

## 1. Schema có quan hệ một–nhiều và ràng buộc unique

- [ ] Link PR chứa file schema: **chưa có**. Repo chưa có remote nên mình chưa tạo PR. Các commit nằm trên nhánh hiện tại, file schema là [src/db/schema.ts](src/db/schema.ts). Điền link PR vào đây sau khi push.

Nội dung đáp ứng.

- Quan hệ một–nhiều: `todos.user_id` tham chiếu `users.id` (`ON DELETE CASCADE`), kèm `relations` của Drizzle (`users.todos` many, `todos.user` one).
- Unique: `users.email` (`users_email_unique`).

## 2. Mọi thay đổi schema đi qua migration, chạy một chiều, không sửa migration cũ

Có ba migration do `drizzle-kit generate` sinh ra, mỗi migration một commit riêng.

```
$ git log --oneline -- drizzle/0000_create_users_and_todos.sql
$(await run("git log --oneline -- drizzle/0000_create_users_and_todos.sql"))
$ git log --oneline -- drizzle/0001_create_todo_events.sql
$(await run("git log --oneline -- drizzle/0001_create_todo_events.sql"))
$ git log --oneline -- drizzle/0002_add_todos_user_id_index.sql
$(await run("git log --oneline -- drizzle/0002_add_todos_user_id_index.sql"))
```

Mỗi file SQL chỉ có đúng một commit tạo ra nó. Không có migration `down`. Việc đổi schema (thêm bảng `todo_events`, thêm index) đều là migration mới.

## 3. Dựng lại database từ đầu chỉ bằng migration

Database trống `todo_list_api_rebuild` (tạo bằng `createdb`), rồi chạy `npm run db:migrate`.

```
> todo-list-api@1.0.0 db:migrate
> node --env-file-if-exists=.env node_modules/drizzle-kit/bin.cjs migrate

No config path provided, using default 'drizzle.config.ts'
Reading config file '/Users/mac/Documents/Work/training/todo_list_api/drizzle.config.ts'
Using 'pg' driver for database querying
[⣷] applying migrations...[✓] migrations applied successfully!
```

Schema kết quả (`\d todos`, `\d users`, bảng theo dõi migration).

```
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

 id | has_hash |  created_at   
----+----------+---------------
  1 | t        | 1796637821520
  2 | t        | 1796637878687
  3 | t        | 1796637957883
(3 rows)
```

## 4. Ghi vào hai bảng trong transaction

`TodoStore.createTodo` (cũng như update, delete) ghi `todos` rồi `todo_events` trong `db.transaction`. Test `rolls back the todo when the second write of the transaction fails` trong [test/api.test.ts](test/api.test.ts) tạo trigger làm bước ghi `todo_events` thất bại, gọi `POST /todos` và kiểm tra.

- Response là `500`.
- `count(*)` của `todos` bằng 0 và của `todo_events` bằng 0 (không có bản ghi todo ghi dở).
- Sau khi gỡ trigger, ghi lại thành công và có đúng một sự kiện.

`npm test` cho 9/9 test đạt.

## 5. Index và đo trước, sau

Dữ liệu mẫu 1.000 user và 300.000 todo (`generate_series`), đo cho user 42 (300 todo). Index `todos_user_id_id_idx` trên `(user_id, id)` ở migration 0002.

| Truy vấn | Trước | Sau |
| --- | --- | --- |
| `count(*) where user_id = 42` | Parallel Seq Scan, 26,2 ms | Index Only Scan, 0,9 ms |
| `where user_id = 42 order by title, id limit 10` | Parallel Seq Scan, 17,4 ms | Bitmap Index Scan, 1,7 ms |

Truy vấn `order by id limit 10` đã nhanh từ trước (1,8 ms) vì planner đi theo khóa chính và lọc dần, nên mình đo hai truy vấn bên trên mà endpoint danh sách thực sự chạy.

Trước khi có index.

```
QUERY PLAN                                                           
--------------------------------------------------------------------------------------------------------------------------------
 Limit  (cost=0.42..242.86 rows=10 width=50) (actual time=0.029..1.743 rows=10 loops=1)
   Buffers: shared hit=112
   ->  Index Scan using todos_pkey on todos  (cost=0.42..11637.42 rows=480 width=50) (actual time=0.028..1.740 rows=10 loops=1)
         Filter: (user_id = 42)
         Rows Removed by Filter: 9031
         Buffers: shared hit=112
 Planning:
   Buffers: shared hit=73
 Planning Time: 0.378 ms
 Execution Time: 1.774 ms
(10 rows)

                                                            QUERY PLAN                                                            
----------------------------------------------------------------------------------------------------------------------------------
 Finalize Aggregate  (cost=5647.22..5647.23 rows=1 width=8) (actual time=24.186..26.098 rows=1 loops=1)
   Buffers: shared hit=3084
   ->  Gather  (cost=5647.00..5647.21 rows=2 width=8) (actual time=24.035..26.089 rows=3 loops=1)
         Workers Planned: 2
         Workers Launched: 2
         Buffers: shared hit=3084
         ->  Partial Aggregate  (cost=4647.00..4647.01 rows=1 width=8) (actual time=12.468..12.469 rows=1 loops=3)
               Buffers: shared hit=3084
               ->  Parallel Seq Scan on todos  (cost=0.00..4646.50 rows=200 width=0) (actual time=0.092..12.358 rows=100 loops=3)
                     Filter: (user_id = 42)
                     Rows Removed by Filter: 99900
                     Buffers: shared hit=3084
 Planning:
   Buffers: shared hit=66
 Planning Time: 0.435 ms
 Execution Time: 26.158 ms
(16 rows)

                                                            QUERY PLAN                                                             
-----------------------------------------------------------------------------------------------------------------------------------
 Limit  (cost=5650.85..5652.01 rows=10 width=50) (actual time=15.198..17.359 rows=10 loops=1)
   Buffers: shared hit=3172
   ->  Gather Merge  (cost=5650.85..5697.52 rows=400 width=50) (actual time=15.196..17.354 rows=10 loops=1)
         Workers Planned: 2
         Workers Launched: 2
         Buffers: shared hit=3172
         ->  Sort  (cost=4650.82..4651.32 rows=200 width=50) (actual time=11.909..11.910 rows=8 loops=3)
               Sort Key: title, id
               Sort Method: top-N heapsort  Memory: 26kB
               Buffers: shared hit=3172
               Worker 0:  Sort Method: top-N heapsort  Memory: 26kB
               Worker 1:  Sort Method: top-N heapsort  Memory: 27kB
               ->  Parallel Seq Scan on todos  (cost=0.00..4646.50 rows=200 width=50) (actual time=0.199..11.501 rows=100 loops=3)
                     Filter: (user_id = 42)
                     Rows Removed by Filter: 99900
                     Buffers: shared hit=3084
 Planning:
   Buffers: shared hit=86
 Planning Time: 0.479 ms
 Execution Time: 17.420 ms
(20 rows)
```

Sau khi có index.

```
QUERY PLAN                                                                 
-------------------------------------------------------------------------------------------------------------------------------------------
 Aggregate  (cost=10.40..10.41 rows=1 width=8) (actual time=0.878..0.879 rows=1 loops=1)
   Buffers: shared hit=1 read=4
   ->  Index Only Scan using todos_user_id_id_idx on todos  (cost=0.42..9.65 rows=299 width=0) (actual time=0.560..0.845 rows=300 loops=1)
         Index Cond: (user_id = 42)
         Heap Fetches: 0
         Buffers: shared hit=1 read=4
 Planning:
   Buffers: shared hit=82 read=1
 Planning Time: 0.666 ms
 Execution Time: 0.924 ms
(10 rows)

                                                                 QUERY PLAN                                                                  
---------------------------------------------------------------------------------------------------------------------------------------------
 Limit  (cost=899.65..899.68 rows=10 width=50) (actual time=1.613..1.615 rows=10 loops=1)
   Buffers: shared hit=310
   ->  Sort  (cost=899.65..900.40 rows=299 width=50) (actual time=1.612..1.613 rows=10 loops=1)
         Sort Key: title, id
         Sort Method: top-N heapsort  Memory: 26kB
         Buffers: shared hit=310
         ->  Bitmap Heap Scan on todos  (cost=6.74..893.19 rows=299 width=50) (actual time=0.093..1.005 rows=300 loops=1)
               Recheck Cond: (user_id = 42)
               Heap Blocks: exact=300
               Buffers: shared hit=304
               ->  Bitmap Index Scan on todos_user_id_id_idx  (cost=0.00..6.67 rows=299 width=0) (actual time=0.051..0.051 rows=300 loops=1)
                     Index Cond: (user_id = 42)
                     Buffers: shared hit=4
 Planning:
   Buffers: shared hit=106
 Planning Time: 0.487 ms
 Execution Time: 1.650 ms
(17 rows)
```

## 6. Cache Redis có TTL

Cache `GET /todos/:id` với key `todo:<id>`, TTL 60 giây. Đoạn lý do và độ cũ tối đa nằm ở mục "Cache Redis" trong [README.md](README.md). Test `caches a todo in Redis with a TTL and evicts it on update and delete` kiểm tra TTL và việc xóa key.

Server thật, sau khi đăng ký, tạo todo rồi `GET /todos/1`.

```
$ redis-cli -p 6380 TTL todo:1
60
```

## Điểm cần lưu ý

- Redis cục bộ mặc định (cổng 6379) yêu cầu mật khẩu mà mình không có, nên dự án dùng một `redis-server` riêng ở cổng 6380 (`--save '' --appendonly no`, log ở `/tmp`). Dữ liệu trong đó mất khi tắt.
- Database `todo_list_api` còn dữ liệu demo sau khi kiểm tra TTL. Dữ liệu mẫu 300.000 todo đã được xóa trước đó.

