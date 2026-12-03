# Todo List API

REST API viết bằng Express 5 và TypeScript strict. Zod kiểm tra body, tham số đường dẫn và query. Người dùng và todo được lưu chung trong `data/todos.json` và được nạp lại khi khởi động. Mỗi thao tác ghi hoàn tất bằng cách thay thế file trong cùng thư mục. Chạy một tiến trình server cho mỗi file dữ liệu.

## Khởi động

Yêu cầu Node.js 22.16 trở lên. Chạy các lệnh sau khi thiết lập dự án lần đầu để tạo `.env` với khóa ký ngẫu nhiên.

```bash
npm ci
(umask 077; set -C; node -e 'const { randomBytes } = require("node:crypto"); process.stdout.write("JWT_SECRET=" + randomBytes(32).toString("hex") + "\n")' > .env)
npm run dev
```

API mặc định chạy tại `http://127.0.0.1:3000`. `JWT_SECRET` bắt buộc và cần ít nhất 32 ký tự. Xem các biến `JWT_SECRET`, `HOST`, `PORT` và `DATA_FILE` trong [.env.example](.env.example). Để chạy bản đã biên dịch, dùng `npm run build` rồi `npm start`.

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

## Bằng chứng tự đánh giá

Các lệnh dưới đây dùng `curl` và `jq`. Dùng file dữ liệu mới để ID và số lượng khớp với ví dụ. Khởi động server, đợi dòng `Todo API listening` rồi tiếp tục trong cùng terminal.

```bash
npm run build
DEMO_DIR=$(mktemp -d)
DEMO_DB="$DEMO_DIR/todos.json"
BASE=http://127.0.0.1:3100
HOST=127.0.0.1 PORT=3100 DATA_FILE="$DEMO_DB" node --env-file=.env dist/server.js &
DEMO_PID=$!
```

```bash
ALICE='{"name":"Alice","email":"alice@example.test","password":"demo-pass-123"}'
BOB='{"name":"Bob","email":"bob@example.test","password":"demo-pass-123"}'
curl -fsS "$BASE/register" -H 'Content-Type: application/json' -d "$ALICE" >/dev/null
TOKEN_A=$(curl -fsS "$BASE/login" -H 'Content-Type: application/json' \
  -d '{"email":"alice@example.test","password":"demo-pass-123"}' | jq -er '.token')
TOKEN_B=$(curl -fsS "$BASE/register" -H 'Content-Type: application/json' -d "$BOB" | jq -er '.token')

create_task() {
  printf '{"title":"Task %02d","description":"Demo todo"}' "$1" |
    curl -sS "$BASE/todos" -H "Authorization: Bearer $TOKEN_A" \
      -H 'Content-Type: application/json' --data-binary @- "${@:2}"
}

ID=$(create_task 1 | jq -er '.id')
for n in $(seq 2 12); do create_task "$n" --fail >/dev/null; done
```

### Validation và mã trạng thái

```bash
curl -sS -w '\nHTTP %{http_code}\n' "$BASE/todos" \
  -H "Authorization: Bearer $TOKEN_A" -H 'Content-Type: application/json' \
  -d '{"description":"No title"}'
```

```text
{"message":"Validation failed","errors":[{"field":"title","message":"Invalid input: expected string, received undefined"}]}
HTTP 400
```

| Lệnh curl | Mã trả về | Body |
| --- | --- | --- |
| `curl -sS -w '\n%{http_code}\n' "$BASE/todos"` | `401` | `{"message":"Unauthorized"}` |
| `curl -sS -w '\n%{http_code}\n' "$BASE/todos/$ID" -H "Authorization: Bearer $TOKEN_B"` | `403` | `{"message":"Forbidden"}` |
| `curl -sS -w '\n%{http_code}\n' "$BASE/todos/999999" -H "Authorization: Bearer $TOKEN_A"` | `404` | `{"message":"Not Found"}` |
| `curl -sS -w '\n%{http_code}\n' "$BASE/register" -H 'Content-Type: application/json' -d "$ALICE"` | `409` | `{"message":"Email already registered"}` |

`403` ở hàng thứ hai cho thấy token hợp lệ của Bob không có quyền đọc todo của Alice. Bộ kiểm thử cũng gửi `PUT` và `DELETE` bằng token của Bob và xác nhận cả hai trả `403`.

### Mật khẩu trong file JSON

```bash
jq -c '.users[0]' "$DEMO_DB"
```

Bản ghi thu được từ dữ liệu demo. `passwordHash` gồm thuật toán, salt ngẫu nhiên và giá trị băm. [Hướng dẫn lưu mật khẩu của OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt)

```json
{"id":1,"name":"Alice","email":"alice@example.test","passwordHash":"scrypt$7263f3e7c20b4d538845a53ab01450a7$023357856fa5050ba0c65153664e55002c1044ad020245e662cc8e0dbad8f5cc"}
```

### Phân trang và lọc

```bash
curl -fsS "$BASE/todos?page=2&limit=10" -H "Authorization: Bearer $TOKEN_A"
curl -fsS "$BASE/todos?search=task%201&sortBy=title&order=desc" \
  -H "Authorization: Bearer $TOKEN_A"
```

Lệnh đầu trả `200` với hai todo cuối của 12 todo đã tạo. Lệnh thứ hai trả ba todo có ID `12`, `11`, `10` theo thứ tự đó.

```json
{"data":[{"id":11,"title":"Task 11","description":"Demo todo"},{"id":12,"title":"Task 12","description":"Demo todo"}],"page":2,"limit":10,"total":12}
```

### Phục hồi sau lỗi async

Thực hiện trên file demo đang chạy. Tạm thay file bằng một thư mục để buộc thao tác `rename` trong handler tạo todo thất bại. Khôi phục file và gửi lại yêu cầu trên cùng tiến trình. [Xử lý lỗi async trong Express 5](https://expressjs.com/en/5x/guide/error-handling/)

```bash
mv "$DEMO_DB" "$DEMO_DB.backup"
mkdir "$DEMO_DB"
create_task 13 -w '\nHTTP %{http_code}\n'
rmdir "$DEMO_DB"
mv "$DEMO_DB.backup" "$DEMO_DB"
create_task 13 -w '\nHTTP %{http_code}\n'
```

```text
{"message":"Internal server error"}
HTTP 500
{"id":13,"title":"Task 13","description":"Demo todo"}
HTTP 201
```

Khi kết thúc phiên demo, chạy `kill "$DEMO_PID"`.

### Khóa ký và Git

`.env.example` để `JWT_SECRET` trống. `.gitignore` bỏ qua `.env`, các biến thể `.env.*` và thư mục `data/`, đồng thời cho phép theo dõi `.env.example`. Quy tắc ignore đã được kiểm tra trong một Git repo tạm. Thư mục bàn giao hiện chưa có lịch sử Git và môi trường chưa có Gitleaks, nên mục quét lịch sử chưa được xác nhận. Sau khi có commit và Gitleaks, chạy lệnh sau. [Tài liệu lệnh `git` của Gitleaks](https://github.com/gitleaks/gitleaks#git)

```bash
gitleaks git --redact --log-opts='--all' .
```

## Kiểm thử tự động

```bash
npm run typecheck
npm run build
npm test
```

Bộ kiểm thử dùng file JSON tạm và gửi yêu cầu HTTP qua middleware Express. Khi môi trường cho phép, bộ kiểm thử chạy bằng TCP loopback. Sandbox bàn giao chặn TCP loopback, nên kết quả HTTP ở trên được ghi nhận bằng các luồng HTTP nội tiến trình của Node. Các lệnh curl là cách tái hiện trên máy có thể chạy server localhost.
