# FileHub · 单文件自托管文件服务

一个**单个可执行文件**的文件服务：**目录设置 / 上传 / 删除 / 带 token 的限时限次分享链接**。
Go 实现（零第三方库），前端经 `//go:embed` 编译进二进制，拷贝到服务器即可运行，**无任何运行时依赖**。

[项目介绍](https://storage.zlion.top/) · [下载最新版](https://github.com/Zlion-Y/FileHub/releases/latest)

## 功能

| 功能 | 说明 |
| --- | --- |
| 首次设置目录 | 打开页面后选择本地磁盘目录（带服务端目录树选择器）；也可用 `ROOT_DIR` 环境变量预设，跳过设置 |
| 修改目录 | 右上角「修改目录」随时切换根目录 |
| 上传 | 点击按钮或拖拽到页面，支持多文件、大文件（multipart 流式直写目标目录，不落系统临时盘）、进度条；**≥8MB 自动分片断点续传**，失败只补缺失分片，拖入整个文件夹同样整体上传 |
| 删除 | 文件 / 文件夹（含内部文件）均可删除 |
| 大小显示 | 文件名后方直接显示体积（B/KB/MB/GB） |
| 分享链接 | 每个文件一个「分享链接」按钮，一键复制带 token 的直链 |
| 链接控制 | 有效期（1 小时 ~ 30 天 / 永久 / 自定义时刻）、下载次数（1/5/20/不限/自定义） |
| 协议切换 | 自动识别当前域名与协议 / 强制 HTTP（路由器、局域网无 HTTPS）/ 强制 HTTPS，可手动覆盖域名端口 |
| 续传 | 下载支持 HTTP Range，可断点续传 |
| 登录页 + Session | 浏览器访问走登录页签发 Cookie 会话（HttpOnly，默认 7 天，`SESSION_DAYS` 可调）；Basic 认证仍兼容 curl / 脚本 |
| 磁盘空间 | 页脚实时显示根目录所在磁盘的已用 / 剩余空间 |
| 重命名 / 移动 | 每个条目可重命名，输入含子目录的完整相对路径即等于移动 |
| 搜索 / 排序 / 筛选 | 全盘递归文件名搜索（防卡死限量）；按名称 / 大小 / 时间排序；按文件 / 文件夹筛选 |
| 分享密码 | 分享链接可设访问密码（PBKDF2 哈希校验），密码以 AES-GCM 加密存储，管理端可查看/复制 |
| 自定义别名 | 分享链接可设自定义尾段（如 `/s/发布会-materials`，中英文/数字/-/_），对外发布更好看，原 token 链接同样有效 |
| 防盗链 | 分享可开启 Referer 校验，拒绝其他网站的页面引用（直访与下载工具不受影响），按分享开关 |
| 分享文件夹 | 文件夹分享打开是**目录列表页**（名称/体积/修改时间），点单个文件只下它一个、点文件夹名继续往下钻，也可以随时「打包下载此目录」；可在线预览的类型（图片/音视频/PDF/纯文本）另给一个**预览**入口，浏览器里直接看且**不计下载次数**；回收站内容与未完成的上传半成品不出现在列表里 |
| 静态网页托管 | 文件夹分享勾选「作为静态网页发布」后，链接就是一个小网站：目录里放 `index.html`，复制链接直接在浏览器里打开，页面里相对引用的 css/js/图片/子目录都从同一条链接取（借鉴 dufs 把目录当站点服务）。浏览与资源加载**不消耗下载次数** |
| 二维码 | 生成分享链接后同屏展示二维码（纯前端生成，零依赖），手机扫码即下 |
| 回收站 | 删除先进回收站（同盘原子 rename），可逐条或勾选批量恢复/彻底删除；超过 `TRASH_DAYS`（默认 7 天，0 = 永久保留）自动清理 |
| 媒体预览 | 图片/视频/音频在浏览器内直接预览与播放（客户端渲染，服务端只透传文件流，视频音频支持拖动） |
| 相册视图 | 图片文件夹一键切换缩略图网格（`loading=lazy` 浏览器端懒加载，服务端零加工） |
| 文本预览 | txt/md/源码/配置等文本文件在浏览器内直接查看（服务端零加工，超过 2MB 仅显示开头并提示） |
| 文件夹上传 | 「上传文件夹」递归上传整个目录结构（含子目录，自动创建）；把目录拖进页面同样整体上传 |
| 大目录优化 | 列表分页拉取 + 前端虚拟滚动：万级文件目录也只渲染可见行；排序/筛选服务端化 |
| 深色模式 | 跟随系统或手动切换，选择持久化 |
| PWA | 支持「添加到主屏幕」独立窗口运行（manifest + SVG 图标） |
| 偏好记忆 | 排序 / 类型 / 大小筛选与当前目录、视图在刷新后自动恢复；「/」快捷键聚焦搜索框 |
| WebDAV | `/dav/` 挂载文件根目录（Class 1：PROPFIND/GET/PUT/MKCOL/DELETE/MOVE），Salt Player 等播放器可直接连；Basic 认证同管理端 |
| 直链 / 确认页 | 直链模式打开即下载；确认页模式先展示文件信息，点下载才计数 |
| 分享访问日志 | 每条分享记录最近 50 次访问（IP / 归属地 / UA / 成败 / 失败原因），管理端可查；归属地精确到区县级 + 运营商（数据源 [UAPIs](https://uapis.cn)，配置 `UAPI_KEY` 走计费额度，未配置走访客积分；进程内缓存一周） |
| 下载统计图 | 分享管理页顶部展示最近 30 天下载/失败趋势（canvas 客户端绘制，零服务端加工） |
| 定时清理 | 后台每小时清理过期分享记录；保留时长与开关可在「定时清理」页直接配置并持久化（初始值取 `TIDY_HOURS`，默认 72） |
| 访问控制 | 管理端需登录（或 Basic 认证）；未登录访问任何管理页/静态资源一律 302 跳转登录页（后台界面不可见）；分享链接 `/s/token` 免密 |
| 防爆破 | 同一 IP 5 分钟内认证失败满 10 次自动封禁 15 分钟 |
| 检查更新 | 服务端代理查询 GitHub 最新 Release，提示新版本，并同时展示**当前版本**与**新版本**的更新内容 |
| 一键自更新 | 发现新版本后点「一键更新」：服务器自动下载对应架构二进制 → 校验 → 原子替换 → 自动重启，全程无需登录服务器，并展示版本更新日志
| 更新内容 | Release 说明若只有 GitHub 自动生成的 Full Changelog 链接，会自动用两版本之间的提交记录补全成可读清单 |
| 分享管理 | 紧凑两行条目（图标操作列），筛选（全部/有效/已过期/带密码/直链）、勾选批量撤销、条目内快速编辑（有效期/密码/访问方式），无需删除重建 |
| 安全与会话 | 查看活跃登录会话（IP / 登录时间）、踢出其他会话、网页修改管理员密码（新密码哈希持久化，立即生效） |

## 快速开始

```bash
./filehub --host 127.0.0.1         # 本机试跑，访问 http://127.0.0.1:8080
./filehub --version               # 版本号、提交和构建时间
```

参数：`--port --host --dir --data-dir --user --pass --trust-proxy --max-upload-mb --log`
（同名环境变量 `PORT / ROOT_DIR / DATA_DIR / AUTH_USER / AUTH_PASS / TRUST_PROXY / MAX_UPLOAD_MB / LOG` 同样生效，命令行优先）

## 获取二进制

### 方式一：GitHub Release（推荐）

仓库内置 workflow：每次 push 跑 `go vet` + 编译 + 冒烟测试；打 tag 自动交叉编译 9 个平台并发布 Release。

```bash
git tag 1.10.1 && git push origin 1.10.1
```

9 个平台的下载文件以 `filehub_` 开头，例如 `filehub_linux_arm64` 和 `filehub_windows_amd64.exe`，另附 `SHA256SUMS`。

> 9 个平台缺任何一个都不会发布半成品 Release（workflow 里有产物齐全性门禁）。

### 方式二：本机编译

```bash
bash build.sh                              # 编译全部平台 -> dist-go/（含 SHA256SUMS）
bash build.sh linux/amd64 linux/arm/5      # 只编译指定平台
VERSION=1.10.1 bash build.sh               # 不写则自动取最近的 git tag
```

## 部署到 Linux 服务器（一键脚本，推荐）

脚本自动识别 CPU 架构（amd64 / arm64 / armv7 / armv5 / mipsle / 386）、从 Release 下载二进制并校验 SHA256、放行防火墙、创建专用非 root 服务账号、注册 systemd 开机自启。

```bash
curl -fsSL https://raw.githubusercontent.com/Zlion-Y/FileHub/main/install-remote.sh -o install-remote.sh
sudo bash install-remote.sh --dry-run      # 先看会做什么，不改系统
sudo FS_USER=admin bash install-remote.sh  # 正式安装：口令会交互询问（不回显）
```

> **口令别放命令行**：`sudo FS_PASS=xxx bash install-remote.sh` 里的 `FS_PASS=xxx` 是
> `sudo` 的 argv，任何本地用户 `ps` 一下就能看到。要非交互就指一个 0600 的文件：
> `sudo FS_USER=admin FS_PASS_FILE=/run/secrets/fs_pass bash install-remote.sh`，
> 或先 `export FS_PASS=...` 再用 `sudo -E` 继承环境。

| 需求 | 命令 |
| --- | --- |
| 换文件目录 / 端口 | `sudo DIR=/mnt/disk/share PORT=9000 bash install-remote.sh` |
| Nginx/Caddy 与服务同机 | `sudo FS_PROXY=1 bash install-remote.sh`（反代不在本机时还要给 `FS_TRUSTED_CIDRS`） |
| 指定版本 | `sudo VERSION=1.10.1 bash install-remote.sh` |
| 升级到最新版 | 重跑安装即可（自动继承已有配置与口令；旧二进制会留 `.bak` 备份，起不来自动回滚） |
| 卸载 | `sudo bash install-remote.sh --uninstall`（保留文件与分享记录，但会删掉写着口令的 `/etc/filehub.env`） |

装好后：配置在 `/etc/filehub.env`（改完 `systemctl restart filehub`），日志 `journalctl -u filehub -f`。

### 手动部署

```bash
sudo curl -fsSL -o /usr/local/bin/filehub \
  https://github.com/Zlion-Y/FileHub/releases/latest/download/filehub_linux_amd64
sudo chmod +x /usr/local/bin/filehub
sudo AUTH_USER=admin AUTH_PASS=你的密码 /usr/local/bin/filehub \
     --port 16666 --dir /data/files --data-dir /var/lib/filehub
```

`--data-dir` 必须落在持久目录，分享记录存在里面的 `shares.json`。
口令走 `AUTH_PASS` 环境变量而不是 `--pass`，理由同上面那条警告。

已有旧版 systemd 安装时，重跑脚本会沿用原服务、配置和数据路径。新安装使用 `filehub.service`、`/etc/filehub.env` 和 `/var/lib/filehub`。

## Docker

```bash
cp .env.example .env      # 必须填 AUTH_USER / AUTH_PASS，没有默认口令
docker compose up -d      # 多阶段构建，数据落在 ./files 与 ./data
```

`docker-compose.yml` 默认只监听 `127.0.0.1:16666`，由 Nginx/Caddy 反代后对外。
`AUTH_PASS` 未设置时 compose 会直接报错退出 —— 仓库里写过的示例口令等于给别人
留了一把开管理端的钥匙（1.6.0 起这一个口令就是整个后台与「一键更新」的凭据）。
容器内以 uid 1000 运行；若宿主机上的 `./files`、`./data` 不属这个 uid 导致写不进去，
在 compose 里加一行 `user: "1000:1000"`（或你自己的 uid）覆盖。
本仓库不发布容器镜像，可用 `docker build -t filehub:local .` 构建。
从旧版 Compose 升级时，先停止原容器（`docker stop fileserver`），再在原目录启动新版，继续使用同一份 `./files` 和 `./data`。

## 手动 systemd + Nginx

```bash
sudo cp filehub_linux_amd64 /usr/local/bin/filehub && sudo chmod +x /usr/local/bin/filehub
sudo cp deploy/filehub.service /etc/systemd/system/        # 记得改 Environment 里的路径与密码
sudo cp deploy/nginx.conf /etc/nginx/conf.d/filehub.conf   # 记得改域名与证书路径
sudo systemctl daemon-reload && sudo systemctl enable --now filehub
sudo nginx -t && sudo systemctl reload nginx
```

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8080`（部署脚本默认 `16666`） | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `ROOT_DIR` | 无 | 预设文件根目录，设置后无需网页首次配置 |
| `DATA_DIR` | `./data` | 存放 `config.json` / `shares.json` / `sessions.json`，**必须持久化** |
| `TRUST_PROXY` | `0` | 置 `1` 后按 `X-Forwarded-Proto/Host` 生成分享链接、按 `X-Real-IP`/`XFF` 末段记来源 IP |
| `TRUSTED_PROXIES` | 空 | 配合上一项：除**环回**外，还有哪些网段算自己的代理（CIDR 逗号分隔，如 `172.17.0.1/32`）。内网地址段本身不代表可信 —— 端口直接被发布时，来源 IP 常常就是 docker 网桥，此时采信转发头等于让客户端自己声明 IP，可按 IP 绕过登录封禁 |
| `COOKIE_SECURE` | `0` | TLS 在反代终结、又没开 `TRUST_PROXY` 时置 `1`，强制会话 Cookie 带 `Secure` 并下发 HSTS |
| `AUTH_USER` / `AUTH_PASS` | 无 | 管理端认证；设置后浏览器走登录页 + Cookie 会话，Basic 认证供 curl / 脚本兼容。两者必须成对，用户名而没口令（或 `config.json` 里存过哈希却丢了用户名）时服务**拒绝启动** |
| `FS_MASTER_KEY` | 无 | 分享密码的 AES-GCM 主密钥；不设置则在 `DATA_DIR/.masterkey` 生成并保留（换密钥会让已存的分享密码解不开） |
| `SESSION_DAYS` | `7` | 登录会话有效期（天），限 `1~365`；越界值会被钳制并告警（`0` 会让会话刚签发就过期） |
| `TIDY_HOURS` | `72` | 分享记录过期后保留时长（小时），仅在 config.json 尚未保存过清理配置时作为初始值 |
| `TRASH_DAYS` | `7` | 回收站保留天数，超过自动彻底删除；`0` = 永久保留 |
| `SEARCH_LIMIT` | `200` | 全盘搜索最多返回条数（上限 1000） |
| `MAX_UPLOAD_MB` | `0` | 单个文件上限（MB），0 为不限制；chunked（无 Content-Length）上传同样受限 |
| `LOG` | `1` | 访问日志开关 |
| `UAPI_KEY` | 无 | UAPIs（[uapis.cn](https://uapis.cn)）的 API Key，供 IP 归属地查询走计费额度（QPS 7）。三种填写方式：**管理后台「安全与会话」直接填**（保存即生效，写入 `data/config.json`）、`data/config.json` 的 `uapiKey` 字段（改后重启）、`UAPI_KEY` 环境变量（优先级最高，后台会提示锁定）。**不填则走免注册访客积分**（QPS 4、1500 积分/月）。key 属敏感信息：`data/` 已被 .gitignore 排除，勿写入仓库其他文件 |

## HTTP 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/state` | 初始化状态、快捷目录 |
| GET | `/api/version` | 版本详情 + 检查更新（含服务器架构 goos/goarch/goarm、对应 Release 包名与直链） |
| POST | `/api/selfupdate` | 一键自更新（JSON body）：下载最新 Release 对应架构二进制并原子替换后自动重启 |
| POST | `/api/selfupdate` | 手动上传更新包（multipart `file` 字段）：服务器连不上 GitHub 时，本地下载好二进制从网页传上去，校验魔数后替换重启，上限 256MB |
| GET | `/api/selfupdate` | 查询自更新任务状态（idle/downloading/replacing/restarting/done/error） |
| POST | `/api/config` | 设置 / 修改根目录 |
| GET | `/api/browse?path=` | 服务端目录树（选目录用） |
| GET | `/api/list?path=` | 文件列表（含大小、修改时间） |
| POST | `/api/mkdir?path=` | 新建文件夹 |
| POST | `/api/upload?path=` | multipart 上传，字段名 `files` |
| DELETE | `/api/item?path=` | 删除文件或目录 |
| GET | `/api/download?path=` | 直接下载（管理端） |
| POST | `/api/share` | 创建分享：`path / expireSeconds / maxDownloads / scheme / host / password / mode / alias / hotlink / site`（`site=true` 仅文件夹，见下） |
| GET | `/api/shares` | 分享列表 |
| GET | `/api/sharelog?token=` | 分享访问日志（最近 50 条：IP / UA / 成败 / 失败原因） |
| GET | `/api/ipgeo?ips=a,b,c` | 批量查询 IP 归属地（单批 ≤30，并发 ≤4；数据源 UAPIs，区县级 + 运营商；配置 `UAPI_KEY` 或 `data/config.json` 的 `uapiKey` 走计费额度，默认访客积分） |
| DELETE | `/api/share?token=` | 撤销分享 |
| POST | `/api/zip` | 多选打包：`{"paths":["a.txt","dir"]}` → 流式 ZIP 下载 |
| POST | `/api/zip/prepare` | 同样的路径参数，返回一分钟内可使用一次的下载编号 `ticket` |
| GET | `/api/zip?ticket=...` | 使用下载编号取得 ZIP 流，仍需管理端认证 |
| GET | `/api/shares?summary=1` | 文件列表使用的分享状态摘要 |
| GET | `/api/trash` | 回收站列表 |
| POST | `/api/trash/restore` | 恢复：`{"name":"回收站内条目名"}` |
| POST | `/api/trash/purge` | 彻底删除单个条目 |
| POST | `/api/trash/clear` | 清空回收站 |
| GET | `/api/list` | 文件列表（可选 `offset/limit/sort/filter/size` 分页与服务端排序筛选；带 `limit` 时返回 `total/hasMore`） |
| GET | `/s/:token` | 分享下载（校验有效期与次数）。文件分享直接给文件；文件夹分享给目录列表，`/s/:token/<子路径>` 按需取单个文件，`?dl=1` 为整包 ZIP |
| GET | `/s/:alias/…` | 别名链接与 token 链接等价；勾选「静态网页发布」的文件夹，`/s/:alias/` 直接渲染目录内的 `index.html`，相对引用的资源从同一路径前缀取 |
| 任意 | `/dav/*` | WebDAV（OPTIONS/PROPFIND/GET/HEAD/PUT/MKCOL/DELETE/MOVE/PROPPATCH） |
| GET | `/healthz` | 健康检查 |

所有 POST 接口均为**严格 JSON 解码**：字段名拼错、未知字段一律 400 并回显原因（如把
`expireSeconds` 写成 `expireHours` 不会静默变成永久链接）。

## WebDAV（Salt Player / 播放器直连）

服务地址即 `http://<主机>:<端口>/dav/`，路径对应文件根目录，认证同管理端（用户名/密码）。
支持 Class 1 动词（PROPFIND / GET / HEAD / PUT / MKCOL / DELETE / MOVE / PROPPATCH），
文件以内联 Content-Type 返回并支持 Range，音乐播放器可直接流式播放与拖动。
未实现 LOCK/UNLOCK（Class 2），Windows 资源管理器「映射网络驱动器」不受支持；
Salt Player / foobar2000 / 常规移动端文件管理器均可正常使用。删除同样进回收站。

## 注意事项

- **分享记录存于 `DATA_DIR/shares.json`**，容器重建时若该目录未持久化，已有链接会全部失效。
- 反代场景务必设置 `TRUST_PROXY=1`，否则生成的链接会变成 `http://127.0.0.1:16666/...`。反代与服务在同一台机器时（环回来源）即可生效；不在同一台机器还要把代理网段写进 `TRUSTED_PROXIES`。
- Nginx 需放开 `client_max_body_size 0` 并关闭 `proxy_buffering`（`deploy/nginx.conf` 已配置）。
- 公网部署请务必设置 `AUTH_USER` / `AUTH_PASS`，否则任何人都能管理文件。设置后未登录只能看到登录页（管理界面、静态资源全部需要会话或 Basic 认证）。
- 上传采用 multipart 流式写盘：逐 part 直接写入目标目录，不经系统临时盘中转，不受内存/32MB 阈值限制；同名文件自动追加 `(1)`、`(2)` 后缀（排他创建，并发上传不会互相覆盖）；上传目标子目录不存在时自动创建。
- 删除进入回收站（`<根目录>/.trash/`），保留期内可在「回收站」页恢复；彻底删除后不可恢复。
- 大目录：列表按页拉取（每页 500 项）+ 前端虚拟滚动，仅渲染可见行；排序/类型/大小筛选由服务端在分页前完成。
- 超过 `MAX_UPLOAD_MB` 的文件会立即中断并删除半成品，返回 413。
- Docker 构建可传 `--build-arg VERSION=1.10.1` 注入版本号；未注入时版本为 `dev`（非发布版本），网页会禁用一键更新（容器内应重新构建镜像，而非替换二进制）。
- 反向代理：开启 `TRUST_PROXY=1` 后，**只有直连来源是环回（同机反代）或 `TRUSTED_PROXIES` 里显式列出的网段**才采信 `X-Real-IP` / `X-Forwarded-For`。内网地址段本身不代表可信 —— 端口被直接发布时来源 IP 常常就是 docker 网桥，旧判据会让客户端自己声明 IP，从而绕过按 IP 记账的登录封禁。
- **1.8.0 起 `TRUST_PROXY` 默认关闭**，且不再默认信任内网来源；反代不在同一台机器时，升级后必须补 `TRUSTED_PROXIES=<代理网段 CIDR>`，否则登录封禁会记在代理 IP 上、访问日志与 IP 归属地也全是代理地址。
- **文件夹分享的行为变更（1.9.0）**：打开目录链接不再是「立即下整个 zip」，而是目录列表 + 按需取单个文件。计次语义：默认每取用一个文件计一次（`maxDownloads` 依然有效），列表浏览本身不计；勾选「作为静态网页发布」后浏览与子资源一律不计次，只有显式 `?dl=1` 计次。整包 zip 仍在，地址是 `<目录链接>?dl=1`。
- 目录分享的**预览**（`?inline=1`）不计下载次数，但按「一个文件长度 + 8MB 余量」给每个文件单独记额度：反复用它回捞整份文件会被 429，限次链接不能靠预览白嫖。可预览的类型只有图片/音视频/PDF/纯文本；**HTML 与 SVG 在非站点目录里一律拒绝内联渲染**（那会在本站源上执行脚本、带着访问者的管理会话去调 `/api`），确实要当网页发就勾选「作为静态网页发布」。
- 静态网页发布是**把该目录当作与本站同源的页面渲染**：页面里的脚本在同一 origin 下运行、可以访问 `/api`。因此只放自己写的 HTML，不要用它托管不可信来源的网页。（发布的页面仍受链接的有效期/密码/次数与防盗链约束。）
- 路径参数均做了根目录越权校验，无法通过 `../` 访问目录以外的文件。
