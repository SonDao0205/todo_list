# Todo List API

REST API viết bằng Express 5 và TypeScript strict. Zod kiểm tra body, tham số đường dẫn và query. Người dùng và todo được lưu trong PostgreSQL qua Drizzle ORM, và `GET /todos/:id` được cache bằng Redis.

## Khởi động

Yêu cầu Node.js 22.16 trở lên, PostgreSQL và (tùy chọn) Redis. Chạy các lệnh sau khi thiết lập dự án lần đầu để tạo `.env` với khóa ký ngẫu nhiên, rồi thêm `DATABASE_URL` (và `REDIS_URL`) theo [.env.example](.env.example).

```bash
npm ci
(umask 077; set -C; node -e 'const { randomBytes } = require("node:crypto"); process.stdout.write("JWT_SECRET=" + randomBytes(32).toString("hex") + "\n")' > .env)
npm run dev
```

API mặc định chạy tại `http://127.0.0.1:3000`. `JWT_SECRET` bắt buộc và cần ít nhất 32 ký tự. `DATABASE_URL` bắt buộc. Xem các biến trong [.env.example](.env.example). Chạy `npm run db:migrate` trước lần khởi động đầu. Để chạy bản đã biên dịch, dùng `npm run build` rồi `npm start`.

## Endpoint

| Phương thức | Đường dẫn | Body JSON hoặc query | Thành công |
| --- | --- | --- | --- |
| `POST` | `/register` | `name`, `email`, `password` | `201` và `{ "token": "…" }` |
| `POST` | `/login` | `email`, `password` | `200` và `{ "token": "…" }` |
| `POST` | `/todos` | `title`, `description` | `201` và todo mới |
| `GET` | `/todos` | `page`, `limit`, `search`, `sortBy`, `order` | `200` và `{ "data": [...], "page": 1, "limit": 10, "total": 12 }` |
| `GET` | `/todos/:id` | | `200` và todo |
| `PUT` | `/todos/:id` | `title`, `description` | `200` và todo đã cập nhật |
| `DELETE` | `/todos/:id` | | `204` với body rỗng |

- Gửi `Content-Type: application/json` khi có body. `title` có từ 1 đến 200 ký tự sau khi bỏ khoảng trắng ở hai đầu. `description` là chuỗi bắt buộc, có thể rỗng và dài tối đa 2.000 ký tự. Mật khẩu khi đăng ký dài từ 8 đến 128 ký tự. Email được chuẩn hóa bằng cách bỏ khoảng trắng ở hai đầu và chuyển về chữ thường.
- Mọi endpoint `/todos` yêu cầu `Authorization: Bearer <token>` và chỉ trả dữ liệu của chủ sở hữu. Header cũng chấp nhận JWT trực tiếp. Token dùng HS256 và hết hạn sau một giờ. Đăng ký và đăng nhập dùng chung giới hạn 20 yêu cầu mỗi phút theo IP, sau đó trả `429` cùng `Retry-After`.
- `page` mặc định là `1`. `limit` mặc định là `10` và tối đa là `100`. `search` tìm chuỗi con trong tiêu đề hoặc mô tả, không phân biệt hoa thường. `sortBy` nhận `id` hoặc `title`, mặc định là `id`. `order` nhận `asc` hoặc `desc`, mặc định là `asc`. Lọc và sắp xếp diễn ra trước khi phân trang. `total` là số todo khớp bộ lọc của người dùng.
- Lỗi đầu vào trả `400` và mảng `errors` có `field` và `message`. Các lỗi khác trả `{ "message": "…" }`. Lỗi xử lý bất ngờ trả `500` với thông báo chung.

## Cơ sở dữ liệu và migration

Dữ liệu nằm trong PostgreSQL, truy cập qua Drizzle ORM. Schema ở [src/db/schema.ts](src/db/schema.ts) có ba bảng.

- `users` có ràng buộc unique trên `email`.
- `todos` thuộc về một user qua khóa ngoại `user_id` (quan hệ một–nhiều, xóa user thì xóa todo). Index `todos_user_id_id_idx` trên `(user_id, id)` phục vụ mọi truy vấn lọc theo chủ sở hữu.
- `todo_events` ghi lịch sử tạo, sửa, xóa todo. Mỗi thao tác ghi todo và ghi sự kiện chạy trong một transaction, nên lỗi ở bước hai không để lại todo ghi dở.

Mọi thay đổi schema đi qua migration trong thư mục [drizzle](drizzle). Sửa `schema.ts`, chạy `npm run db:generate -- --name=<mô_tả>` để sinh file mới, rồi `npm run db:migrate` để áp dụng. Không sửa migration đã chạy. Cần đổi thì sinh migration mới.

```bash
createdb todo_list_api
npm run db:migrate
```

## Cache Redis

`GET /todos/:id` đọc qua Redis với key `todo:<id>` và TTL mặc định 60 giây (`CACHE_TTL_SECONDS`). Cache chỗ này vì đây là truy vấn đọc theo khóa chính được gọi lặp lại nhiều nhất trên cùng một todo, trong khi todo hiếm khi đổi. Danh sách `GET /todos` không cache vì tổ hợp tham số lọc, sắp xếp, phân trang quá nhiều và đã có index.

Dữ liệu được phép cũ tối đa bằng TTL, tức 60 giây. Sửa hoặc xóa todo qua API sẽ xóa key ngay sau khi transaction commit, nên trường hợp thường gặp là không cũ. Dữ liệu chỉ cũ đến hết TTL khi lệnh xóa key lỗi, hoặc khi một lần đọc đang chạy song song với lần ghi nạp lại giá trị cũ ngay sau lệnh xóa. Redis lỗi hoặc không cấu hình (`REDIS_URL` trống) thì API đọc thẳng từ PostgreSQL. Mỗi lệnh Redis chỉ chờ tối đa 300 ms và không thử lại quá một lần ([src/redis.ts](src/redis.ts)), nên Redis chết không làm treo request. Ownership luôn được kiểm tra lại trên bản ghi lấy từ cache.

Kiểm tra TTL sau khi gọi `GET /todos/1`.

```bash
redis-cli -p 6380 TTL todo:1
```

## Kiểm thử tự động

```bash
npm run typecheck
npm run build
npm test
```

Bộ kiểm thử chạy trên PostgreSQL và Redis thật. `TEST_DATABASE_URL` (mặc định `postgres://mac@localhost:5432/todo_list_api_test`) được migrate khi bắt đầu và truncate trước mỗi test. `TEST_REDIS_URL` mặc định là `redis://127.0.0.1:6380`. Khi sandbox chặn TCP loopback, bộ kiểm thử gửi yêu cầu HTTP qua luồng nội tiến trình của Node.

## Khóa ký và Git

`.env.example` để `JWT_SECRET` trống. `.gitignore` bỏ qua `.env`, các biến thể `.env.*` và thư mục `data/`, đồng thời cho phép theo dõi `.env.example`.

