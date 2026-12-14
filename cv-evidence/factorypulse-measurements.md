# FactoryPulse — số liệu kiểm chứng cho CV

Đợt đo ngày 14/12/2026 theo giờ Việt Nam. Commit được kiểm tra `c7ee25a4027dbcbd8597adf11d35270f58138562` (`main`). FactoryPulse nhận dữ liệu thiết bị mô phỏng qua MQTT, lưu vào PostgreSQL/TimescaleDB và dùng dữ liệu đó để theo dõi thiết bị, cảnh báo và bảo trì.

README, `package.json`, `docker-compose.yml`, các Compose override, `.github/workflows/ci-cd.yml`, `scripts/verify.sh` và các suite hiện có xác định phạm vi tái lập. `docker compose ... config --services` liệt kê **12 service có cấu hình** khi bật profile `observability`, gồm một service `init` chạy một lần. Log khởi động của phép đo telemetry xác nhận **11 service đang chạy** và `init` đã hoàn tất theo điều kiện phụ thuộc của Compose. Các kết quả local dùng project Compose và volume riêng, thiết bị giả lập và cổng loopback. [Kiểm tra cấu hình](compose-config.log) · [Log khởi động](telemetry-stack.log).

## GitHub Actions và phát hành image

**Câu hỏi.** Một lần xác minh và phát hành trên `main` mất bao lâu, và log xác nhận công việc nào đã thực sự chạy?

**Kết quả.** GitHub trả về **1** lần chạy thành công cho workflow `ci-cd.yml` với sự kiện `push` vào `main`. Cả hai job dùng runner GitHub-hosted `ubuntu-24.04`. Thời lượng workflow được tính từ `run_started_at` đến `updated_at`. Thời điểm job cuối kết thúc cách lúc workflow bắt đầu **5 phút 22 giây**.

| Run, attempt | SHA | Workflow | Job `verify` | Job `publish` |
| --- | --- | ---: | ---: | ---: |
| [46270965746, attempt 1](https://github.com/PeterPhan2005/FactoryPulse/actions/runs/46270965746/attempts/1) | `c7ee25a4027d` | 5 phút 23 giây | 4 phút 38 giây | 39 giây |
| Trung vị, n = 1 | | **5 phút 23 giây** | **4 phút 38 giây** | **39 giây** |

Ngày chạy 29/11/2026, 21:06:12–21:11:35 (UTC+7). Log ghi nhận hai image được build, **14 unit + 14 prototype SQLite + 14 integration + 3 Playwright Chromium** đều đạt, cùng với kiểm tra Prometheus/Grafana. Job `publish` tải artifact, nạp lại hai candidate image, chạy kiểm tra image ID theo workflow và đẩy hai image gắn tag SHA lên GHCR. Số **2 image** được xác minh qua hai digest trong log. Phạm vi phát hành kết thúc tại container registry. Mẫu duy nhất chưa đủ để mô tả độ biến động thời gian giữa các lần chạy.

**Môi trường và đầu vào.** Node `22.22.2` theo bước `setup-node`; Chromium, hai Docker image candidate, dữ liệu fixture tổng hợp theo `compose.test.yml`. Dùng bộ lọc bên dưới để giữ cùng workflow, trigger và nhánh. Dùng timestamps của job để tính thời gian từng job.

```sh
gh api --method GET 'repos/{owner}/{repo}/actions/workflows/ci-cd.yml/runs' \
  -f branch=main -f event=push -f status=success -F per_page=5
gh api 'repos/{owner}/{repo}/actions/runs/46270965746/attempts/1/jobs'
gh run view 46270965746 --attempt 1 --log
```

**Bằng chứng.** Truy vấn GitHub API ẩn danh ban đầu trả HTTP 403 do giới hạn tần suất. Các kết quả lưu bên dưới lấy qua GitHub CLI đã xác thực. [Bộ lọc và kết quả](github-actions-sample.json) · [Metadata run](github-actions-run.json) · [Runner, thời gian và kết quả từng bước](github-actions-jobs.json) · [Trích log build, test và GHCR](github-actions-log-extract.log).

**Đóng góp.** GitHub liên kết commit `04aaf0c8f4f8561ad77778ff874ef0ffe8ec2e3a`, commit đưa workflow và cấu hình hạ tầng vào repo, với tài khoản CLI hiện tại. Run và thời lượng là kết quả cấp project. [Đối chiếu tác giả và đường dẫn thay đổi](contribution-scope.log).

**CV · DevOps**

- Built a GitHub Actions pipeline that verified and published two SHA-tagged container images to GHCR in 5m 23s on an observed run, using isolated Docker Compose tests and a verified image handoff.

## Xác minh local

**Câu hỏi.** Bộ `verify` tại commit hiện tại hoàn thành bao nhiêu test với hai image build local?

**Kết quả.** `npm run verify` thoát mã **0** sau **201,12 giây** thời gian thực, tính cả lint, typecheck, build, test, khởi động và dọn Compose. Máy đã có dependencies, Chromium và một phần Docker build cache. Thời gian này chỉ mô tả một lần chạy local.

| Phạm vi | Đạt | Thất bại | Bỏ qua |
| --- | ---: | ---: | ---: |
| Jest unit, quy tắc và wire schema | 14 | 0 | 0 |
| Node test, prototype SQLite | 14 | 0 | 0 |
| Jest integration, MQTT/TimescaleDB/Redis/Mailpit | 14 | 0 | 0 |
| Playwright, 1 browser Chromium | 3 | 0 | 0 |
| Tổng | **45** | **0** | **0** |

Kiểm tra lint, typecheck, hai image build và kiểm tra observability đều đạt. Các cảnh báo build Vite về kích thước bundle và cảnh báo dependency vẫn có trong log. Suite SQLite dùng prototype riêng. Các kết quả của prototype được báo cáo theo suite trong bảng.

**Môi trường và đầu vào.** Commit ở đầu báo cáo, macOS ARM64, Node `24.18.0`, npm `11.16.0`, Docker Engine `29.1.3`, Compose `v2.40.3-desktop.1`. Backend container dùng Node `22.22.2`. Project lần chạy `fpverify-42008`, profile test với fixture seed, MQTT và dữ liệu Playwright giả lập.

```sh
npm ci --ignore-scripts         # chuẩn bị môi trường nếu cần
npx playwright install chromium # chuẩn bị browser nếu cần
/usr/bin/time -p npm run verify
```

**Bằng chứng.** Lần kiểm tra Docker đầu tiên báo `permission denied while trying to connect to the docker API`. Lần chạy có quyền truy cập Docker Engine hoàn thành. Hai lệnh chuẩn bị không nằm trong khoảng đo. [Log local, từng suite và `real 201.12`](local-verify.log).

**Đóng góp.** GitHub liên kết cả hai commit với tài khoản đã đối chiếu. Commit `c7ee25a` bổ sung test integration và Playwright. Tổng số test đạt phản ánh kết quả của bộ xác minh cấp project. [Đường dẫn theo commit](contribution-scope.log).

**CV · DevOps**

- Automated local release verification for two Docker images, passing all 45 tests in 201 seconds across unit, SQLite prototype, service integration, and Chromium suites in Docker Compose.

## Toàn vẹn dữ liệu telemetry

**Câu hỏi.** Khi simulator gửi lại MQTT packet và phát lệch thứ tự, TimescaleDB lưu đủ từng khóa và giữ trạng thái live ở sequence mới nhất không?

**Kết quả.** Broker ACK **26** lượt publish MQTT QoS 1, gồm **22** message hợp lệ riêng biệt và **4** lượt gửi lại nguyên payload. Trong 22 message riêng biệt, **3** message đến trễ so với sequence đã nhận. Cả 3 được lưu với disposition `LATE`, tạo 12 reading `LATE`. Sequence live cuối cùng là **22**.

| Kiểm tra theo khóa | Khóa hợp lệ kỳ vọng | Bản ghi thực tế | Khóa thiếu | Dòng trùng còn lưu | Khóa ngoài tập kỳ vọng |
| --- | ---: | ---: | ---: | ---: | ---: |
| `telemetry_messages`, thiết bị + boot + sequence, đối chiếu cả `message_id` trên MQTT | 22 | 22 | 0 | 0 | 0 |
| `telemetry_readings`, `message_id` + metric | 88 | 88 | 0 | 0 | 0 |

**Môi trường và đầu vào.** Commit ở đầu báo cáo, cùng máy và phiên bản Docker với phép xác minh local. Stack `fpevidence-45742` dùng TimescaleDB `2.24.0-pg17` và Mosquitto `2.0.22`. Fixture chọn `south-l1-m01`, một thiết bị giả lập có 4 sensor, với **0 message và 0 reading** trước khi phát. Trình phát là simulator của app, nhận cấu hình kịch bản từ HTTP fixture local để chặn lô ở sequence 22. Seed `42`, chu kỳ cấu hình 1 giây. Plan gửi lại sequence `3, 6, 9, 12` và giữ `15, 18, 21` đến sau sequence kế tiếp. Subscriber độc lập ghi sequence và UUID theo thứ tự nhận. Sau khi hàng đợi xử lý xong, các truy vấn SQL trong script đối chiếu message, reading, quality và live sequence với bộ khóa kỳ vọng.

```sh
env -i PATH="$PATH" HOME="$HOME" /bin/sh cv-evidence/run-telemetry.sh \
  > cv-evidence/telemetry-stack.log 2>&1
```

**Bằng chứng.** [Dãy MQTT, khóa SQL và đối chiếu](telemetry.json) · [Script fixture và truy vấn](telemetry-fixture.mjs) · [Log Compose](telemetry-stack.log). Lần thử khởi động đầu gặp lỗi `image ... already exists` khi `up --build` build đồng thời nhiều service dùng chung backend tag. Lần chạy thành công build riêng `api` và `web`, sau đó `up --no-build`. [Log lỗi ban đầu](telemetry-stack-initial-failure.log).

**Đóng góp và giới hạn.** Commit `04aaf0c` chứa simulator và ingestion. Phép đo dùng một thiết bị, một boot và một lô kiểm soát qua HTTP fixture. Số liệu mô tả toàn vẹn dữ liệu trong lần chạy local này. [Đường dẫn theo commit](contribution-scope.log).

**CV · Backend**

- Implemented transactional MQTT ingestion that persisted all 88 expected sensor readings with zero missing or duplicate rows across 26 simulated publishes, using message deduplication and explicit handling for out-of-order packets.

## Prometheus và Grafana

**Câu hỏi.** Stack local thực sự scrape được bao nhiêu service, và có quan sát được số liệu ingestion từ app không?

**Kết quả.** Cả **4/4** target `api`, `ingestion`, `worker`, `simulator` có `up=1`. Grafana `/api/health` trả **HTTP 200**, `database=ok`. `npm run test:observability` kiểm tra datasource Prometheus báo `OK`, dashboard có thể truy cập và series ứng dụng không chứa nhãn ID người dùng, nhà máy hoặc thiết bị.

| PromQL tại 12:25:00, 14/12/2026 (UTC+7) | Giá trị quan sát |
| --- | --- |
| `up{job=~"api\|ingestion\|worker\|simulator"}` | 1 cho cả 4 target |
| `sum by (outcome) (factorypulse_mqtt_messages_total{job="ingestion"})` | `accepted=223`, `duplicate=4`, `late=3` |
| `sum(factorypulse_mqtt_readings_total{job="ingestion"})` | 904 reading đã commit |
| `sum by (outcome) (factorypulse_simulator_publish_total{job="simulator"})` | `acked=240` |

**Môi trường, đầu vào và tái lập.** Commit ở đầu báo cáo, project `fpevidence-45742`, Prometheus `v3.5.0` và Grafana `12.1.1` theo Compose. Lệnh `run-telemetry.sh` ở trên khởi động profile `observability`, gọi bộ kiểm tra hiện có rồi truy vấn `/api/v1/query` trên Prometheus với cùng timestamp cho cả bốn truy vấn. Các counter ingestion tích lũy từ lúc service khởi động, bao gồm lưu lượng mô phỏng nền và lô cố định. Counter simulator `acked` thuộc service simulator được scrape. Lượt publish của tiến trình fixture có bằng chứng riêng trong `telemetry.json`.

**Bằng chứng.** [Phản hồi Prometheus và Grafana](prometheus-snapshot.json) · [Kết quả bộ kiểm tra observability](telemetry-stack.log).

**Đóng góp và giới hạn.** Commit `04aaf0c` chứa các exporter và cấu hình Prometheus/Grafana. `up=1` phản ánh lần scrape quan sát được tại thời điểm truy vấn. Các counter là snapshot local, phụ thuộc thời gian stack đã chạy. [Đường dẫn theo commit](contribution-scope.log).

**CV · DevOps**

- Instrumented four FactoryPulse services and verified 4/4 healthy Prometheus scrape targets, plus a working Grafana dashboard and datasource, using Docker Compose provisioning and automated checks.
