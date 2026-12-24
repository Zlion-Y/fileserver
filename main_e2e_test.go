package main

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"encoding/xml"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// 端到端用例：起真实 handler（httptest），走真实的登录/分享/目录/子路径解析路径。
// 上一版把登录页脚本外置后忘了把 /login.js 放进免密白名单，任何人打开登录页
// 都拿不到脚本、无法提交 —— 单元测试查不出这种「页面之间的依赖」，只能端到端测。

const (
	testUser = "tester"
	testPass = "pw12345"
)

// resetGlobals 复位包级全局：这些 map/flag 在一个进程里跨用例共享，
// 上一个用例留下的封禁记录、会话、分享会让下一个用例莫名失败
func resetGlobals(t *testing.T) (root, data string) {
	t.Helper()
	root, data = t.TempDir(), t.TempDir()
	abs, err := filepath.Abs(root)
	if err != nil {
		t.Fatal(err)
	}
	cfgMu.Lock()
	cfg = config{RootDir: abs}
	cfgMu.Unlock()
	flagDataDir = data
	flagUser, flagPass = testUser, testPass
	flagProxy, flagMaxMB, flagLog = false, 0, false
	trustedProxyNets = nil
	for _, k := range []string{"SESSION_DAYS", "TIDY_HOURS", "TRUSTED_PROXIES", "COOKIE_SECURE", "LOG", "TRUST_PROXY"} {
		os.Unsetenv(k)
	}
	shareMu.Lock()
	shares = map[string]*Share{}
	shareMu.Unlock()
	sessMu.Lock()
	sessions = map[string]*sessInfo{}
	sessMu.Unlock()
	authFailMu.Lock()
	authFails = map[string]*authAttempt{}
	authFailMu.Unlock()
	sharePwMu.Lock()
	sharePwFails = map[string]*sharePwFail{}
	sharePwMu.Unlock()
	dlTicketMu.Lock()
	dlTickets = map[string]dlTicketRec{}
	dlTicketMu.Unlock()
	previewMu.Lock()
	previewBytes = map[string]int64{}
	previewMu.Unlock()
	dlInFlightMu.Lock()
	dlInFlight = map[string]int{}
	dlInFlightMu.Unlock()
	return abs, data
}

func newServer(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	root, _ := resetGlobals(t)
	srv := httptest.NewServer(http.HandlerFunc(handler))
	t.Cleanup(srv.Close)
	return srv, root
}

// call 用 srv.Client() 真发一次请求（带 Basic 认证），返回状态码与响应体
func call(t *testing.T, srv *httptest.Server, method, path, body string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(method, srv.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	if body != "" {
		req.Body = io.NopCloser(strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(testUser+":"+testPass)))
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

// callRaw 不跟随重定向，用于断言 302 的目标
func callRaw(t *testing.T, srv *httptest.Server, method, path string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(method, srv.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	c := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

type shareResp struct {
	Share struct {
		Token     string `json:"token"`
		Alias     string `json:"alias"`
		Site      bool   `json:"site"`
		IsDir     bool   `json:"isDir"`
		Downloads int    `json:"downloads"`
	} `json:"share"`
	URL string `json:"url"`
}

// createShare 通过管理端 API 建分享（顺便验证接口契约本身）
func createShare(t *testing.T, srv *httptest.Server, body string) shareResp {
	t.Helper()
	code, txt := call(t, srv, "POST", "/api/share", body)
	if code != 200 {
		t.Fatalf("建分享应 200，实际 %d：%s", code, txt)
	}
	var r shareResp
	if err := json.Unmarshal([]byte(txt), &r); err != nil {
		t.Fatalf("分享响应不是 JSON：%v / %s", err, txt)
	}
	if r.Share.Token == "" {
		t.Fatalf("响应里没有 token：%s", txt)
	}
	return r
}

func downloadsOf(t *testing.T, srv *httptest.Server, token string) int {
	t.Helper()
	code, txt := call(t, srv, "GET", "/api/shares", "")
	if code != 200 {
		t.Fatalf("列分享应 200，实际 %d", code)
	}
	var v struct {
		Shares []struct {
			Token     string `json:"token"`
			Downloads int    `json:"downloads"`
		} `json:"shares"`
	}
	if err := json.Unmarshal([]byte(txt), &v); err != nil {
		t.Fatal(err)
	}
	for _, s := range v.Shares {
		if s.Token == token {
			return s.Downloads
		}
	}
	t.Fatalf("分享列表里没有 %s", token)
	return -1
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// ---------------- 1. 登录可用性（v1.8.0 的自锁回归） ----------------

func TestLoginPageUsableWithoutAuth(t *testing.T) {
	srv, _ := newServer(t)

	// 登录页本身免密
	res, err := srv.Client().Get(srv.URL + "/login")
	if err != nil {
		t.Fatal(err)
	}
	page, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("/login 免密应 200，实际 %d", res.StatusCode)
	}
	// 登录页引用的每个本地资源都必须同样免密可取，否则页面装不上脚本 / 主题。
	// v1.8.0 把内联脚本外置成 /login.js 时忘了放白名单，全站自锁 —— 这里按
	// 「登录页实际引用了什么」逐个请求，而不是写死文件名：以后再往登录页加资源
	// 而忘了放白名单，这条测试会先红
	if !strings.Contains(string(page), `src="login.js"`) {
		t.Fatal("登录页没有引用 login.js，前端与鉴权白名单可能已脱节")
	}
	assets := localAssets(string(page))
	if len(assets) < 2 { // login.js + theme.js（登录页跟随管理界面的深浅主题）
		t.Fatalf("登录页应至少引用 login.js 与 theme.js，实际解析到 %v", assets)
	}
	for _, a := range assets {
		res, err := srv.Client().Get(srv.URL + "/" + a)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		ct := res.Header.Get("Content-Type")
		res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("未登录取登录页资源 /%s 必须 200（否则登录页缺件），实际 %d", a, res.StatusCode)
		}
		if strings.HasSuffix(a, ".js") && (!strings.Contains(ct, "javascript") || strings.HasPrefix(strings.TrimSpace(string(body)), "<!DOCTYPE")) {
			// 被 302 到 /login 时客户端会跟过去拿到 200 的 HTML：状态码看不出问题，
			// 浏览器却会按 MIME 拒绝执行，脚本形同缺失
			t.Fatalf("/%s 没有取到脚本本体（Content-Type %q），多半是被 302 到了登录页", a, ct)
		}
	}
	// 管理端资源仍然要登录：不能为了修登录页把整站放开。
	// 用不跟随重定向的客户端 —— 默认的 srv.Client() 会把 302 跟到 /login 再报 200
	r3 := callRaw(t, srv, "GET", "/app.js")
	io.Copy(io.Discard, r3.Body)
	r3.Body.Close()
	if r3.StatusCode != http.StatusFound {
		t.Fatalf("未登录取 /app.js 应 302 到登录页，实际 %d", r3.StatusCode)
	}
}

func TestLoginFlowWithCookie(t *testing.T) {
	srv, _ := newServer(t)
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	c := srv.Client()
	c.Jar = jar

	// 错口令
	_, body := callNoAuth(t, srv, `/api/login`, `{"user":"tester","pass":"wrong"}`)
	if !strings.Contains(body, "用户名或密码错误") {
		t.Fatalf("错口令应给出统一错误文案，实际：%s", body)
	}
	// 对口令
	code, body := callNoAuth(t, srv, `/api/login`, `{"user":"tester","pass":"`+testPass+`"}`)
	if code != 200 {
		t.Fatalf("正确口令登录应 200，实际 %d / %s", code, body)
	}
	// 带着会话 Cookie 访问管理接口与首页
	req, _ := http.NewRequest("GET", srv.URL+"/api/state", nil)
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("登录后 /api/state 应 200，实际 %d", res.StatusCode)
	}
	req2, _ := http.NewRequest("GET", srv.URL+"/", nil)
	res2, err := c.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	b2, _ := io.ReadAll(res2.Body)
	res2.Body.Close()
	if res2.StatusCode != 200 {
		t.Fatalf("登录后首页应 200，实际 %d", res2.StatusCode)
	}
	// 管理端页面必须能拿到它的脚本与样式（否则页面是空壳）
	for _, a := range []string{"/app.js", "/theme.js", "/style.css", "/qr.js"} {
		rq, _ := http.NewRequest("GET", srv.URL+a, nil)
		rs, err := c.Do(rq)
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, rs.Body)
		rs.Body.Close()
		if rs.StatusCode != 200 {
			t.Fatalf("登录后 %s 应 200，实际 %d（管理页会缺资源）", a, rs.StatusCode)
		}
	}
	_ = b2
}

func TestStaticPageBruteForceIsCounted(t *testing.T) {
	srv, _ := newServer(t)
	// 静态页分支此前不记失败次数，是对 / 的无限口令预言机
	var last string
	for i := 0; i < 12; i++ {
		req, _ := http.NewRequest("GET", srv.URL+"/", nil)
		req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(testUser+":guess"+string(rune('a'+i%26)))))
		res, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		last = res.Status
	}
	// 计数生效后，同一 IP 在 /api 上应已被封（429）
	code, body := callNoAuth(t, srv, "/api/login", `{"user":"tester","pass":"`+testPass+`"}`)
	if code != http.StatusTooManyRequests {
		t.Fatalf("静态页爆破应触发按 IP 的封禁（登录返回 429），实际 %d / %s / 最后静态响应 %s", code, body, last)
	}
}

// ---------------- 2. 文件分享 ----------------

func TestFileShareDirectCounts(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "a.txt"), "hello-a")
	sh := createShare(t, srv, `{"path":"a.txt","expireSeconds":0,"maxDownloads":1,"scheme":"auto","host":"","mode":"direct","alias":"","hotlink":false,"password":""}`)
	tok := sh.Share.Token

	code, body := callRawGet(t, srv, "/s/"+tok)
	if code != 200 || body != "hello-a" {
		t.Fatalf("直链下载应拿到内容，实际 %d / %q", code, body)
	}
	if n := downloadsOf(t, srv, tok); n != 1 {
		t.Fatalf("应计 1 次，实际 %d", n)
	}
	// 配额用尽后再取应被拒
	code2, _ := callRawGet(t, srv, "/s/"+tok)
	if code2 != http.StatusForbidden {
		t.Fatalf("限 1 次的链接第二次应 403，实际 %d", code2)
	}
}

// callNoAuth 不带任何凭据发 POST（登录接口本身就是免密的）
func callNoAuth(t *testing.T, srv *httptest.Server, path, body string) (int, string) {
	t.Helper()
	req, err := http.NewRequest("POST", srv.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

func callRawGet(t *testing.T, srv *httptest.Server, path string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest("GET", srv.URL+path, nil)
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

func TestPasswordShareLeaksNoStateBeforeAuth(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "p.txt"), "secret-content")
	sh := createShare(t, srv, `{"path":"p.txt","expireSeconds":0,"maxDownloads":1,"scheme":"auto","host":"","mode":"page","alias":"","hotlink":false,"password":"pw123456"}`)
	tok := sh.Share.Token
	// 先用正确口令下一次，把配额打光
	if code, _ := callRawGet(t, srv, "/s/"+tok+"?pw=pw123456&dl=1"); code != 200 {
		t.Fatalf("带口令下载应 200，实际 %d", code)
	}
	// 不知道口令的人再来：只能看到密码页，不得泄露配额/文件状态
	code, body := callRawGet(t, srv, "/s/"+tok)
	if code != 200 {
		t.Fatalf("受保护链接在口令未知时应回密码页(200)，实际 %d", code)
	}
	if strings.Contains(body, "下载次数已用完") {
		t.Fatal("泄露了配额状态：不知道口令也能看到「下载次数已用完」")
	}
	if !strings.Contains(body, `name="pw"`) {
		t.Fatal("没有渲染密码输入框")
	}
	// 文件被删除时同理：必须先过口令才说「不存在」
	if err := os.Remove(filepath.Join(root, "p.txt")); err != nil {
		t.Fatal(err)
	}
	code2, body2 := callRawGet(t, srv, "/s/"+tok)
	if code2 != 200 || strings.Contains(body2, "文件已被删除") {
		t.Fatalf("未认证时不得泄露文件存在性，实际 %d / %q", code2, body2)
	}
}

func TestPreviewRangeBudgetBlocksFullRefetch(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "m.mp4"), strings.Repeat("x", 4096))
	sh := createShare(t, srv, `{"path":"m.mp4","expireSeconds":0,"maxDownloads":1,"scheme":"auto","host":"","mode":"page","alias":"","hotlink":false,"password":""}`)
	tok := sh.Share.Token
	// 预览不烧配额
	if code, _ := callRawGet(t, srv, "/s/"+tok+"?inline=1"); code != 200 {
		t.Fatalf("首次预览应 200，实际 %d", code)
	}
	// 带 Range 也不能绕过这道闸（v1.8.0 之前加个 Range: bytes=1- 就无限回捞）
	previewMu.Lock()
	previewBytes[tok+"|127.0.0.1"] = 4096 + previewSlack + 1 // 把额度打到用尽
	previewMu.Unlock()
	code, _ := callRawGet(t, srv, "/s/"+tok+"?inline=1")
	if code != http.StatusTooManyRequests {
		t.Fatalf("预览额度用尽后应 429，实际 %d", code)
	}
	if n := downloadsOf(t, srv, tok); n != 0 {
		t.Fatalf("预览不该计次，实际 %d", n)
	}
}

// ---------------- 3. 文件夹分享：列表 / 单文件 / 静态站点 ----------------

func TestDirShareListingAndSingleFile(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "share", "a.txt"), "AAA")
	writeFile(t, filepath.Join(root, "share", "sub", "b.txt"), "BBBBB")
	writeFile(t, filepath.Join(root, "share", ".trash", "gone.txt"), "GONE") // 回收站内容不外泄
	writeFile(t, filepath.Join(root, "share", ".fup-deadbeef.part"), "PART") // 半成品不外泄

	sh := createShare(t, srv, `{"path":"share","expireSeconds":0,"maxDownloads":3,"scheme":"auto","host":"","mode":"direct","alias":"","hotlink":false,"password":""}`)
	tok := sh.Share.Token
	if !sh.Share.IsDir {
		t.Fatal("分享响应里 isDir 应为 true，前端靠它决定是否显示「静态网页发布」")
	}

	// 目录链接缺尾斜杠 → 302 补上（页面里的相对路径才能解析）
	res := callRaw(t, srv, "GET", "/s/"+tok)
	defer res.Body.Close()
	if res.StatusCode != http.StatusFound || !strings.HasSuffix(res.Header.Get("Location"), tok+"/") {
		t.Fatalf("目录分享应 302 到带尾斜杠的地址，实际 %d -> %q", res.StatusCode, res.Header.Get("Location"))
	}

	// 列表页
	code, body := callRawGet(t, srv, "/s/"+tok+"/")
	if code != 200 || !strings.Contains(body, "text/html") && !strings.Contains(body, "<table") {
		t.Fatalf("目录列表页应 200 且含表格，实际 %d", code)
	}
	for _, want := range []string{"a.txt", "sub/", "打包下载"} {
		if !strings.Contains(body, want) {
			t.Fatalf("列表页缺少 %q", want)
		}
	}
	for _, forbidden := range []string{".trash", "gone.txt", ".fup-deadbeef", "PART"} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("列表页不应出现 %q", forbidden)
		}
	}
	if n := downloadsOf(t, srv, tok); n != 0 {
		t.Fatalf("只看列表不该计次，实际 %d", n)
	}

	// 单个文件按需下载：计一次。
	// 用不跟随重定向的客户端断言它必须是 200 而不是「补尾斜杠的 302」——
	// 文件子路径一旦被补上 /，Linux 的 stat("…/a.txt/") 会 ENOTDIR 直接 404，
	// 而 Windows 侥幸能用，这种平台差异只能靠这条断言钉住
	res2 := callRaw(t, srv, "GET", "/s/"+tok+"/a.txt")
	body2, _ := io.ReadAll(res2.Body)
	res2.Body.Close()
	if res2.StatusCode != 200 || string(body2) != "AAA" {
		t.Fatalf("单文件下载应直接 200（不得被补尾斜杠跳转），实际 %d / %q", res2.StatusCode, body2)
	}
	// 子目录可继续浏览
	code3, body3 := callRawGet(t, srv, "/s/"+tok+"/sub/")
	if code3 != 200 || !strings.Contains(body3, "b.txt") {
		t.Fatalf("子目录列表应可浏览，实际 %d / %q", code3, body3)
	}
	// 子目录里的文件
	if code4, b4 := callRawGet(t, srv, "/s/"+tok+"/sub/b.txt"); code4 != 200 || b4 != "BBBBB" {
		t.Fatalf("子目录文件下载失败：%d / %q", code4, b4)
	}
	if n := downloadsOf(t, srv, tok); n != 2 {
		t.Fatalf("取了两个文件应计 2 次，实际 %d", n)
	}
	// 整包 zip 仍可用（再计一次），且超限后目录依然可浏览
	if code5, _ := callRawGet(t, srv, "/s/"+tok+"/?dl=1"); code5 != 200 {
		t.Fatalf("打包下载应 200，实际 %d", code5)
	}
	if n := downloadsOf(t, srv, tok); n != 3 {
		t.Fatalf("打包后再计一次应为 3，实际 %d", n)
	}
	// 配额耗尽：列表仍可看，文件取用被拒
	if code6, _ := callRawGet(t, srv, "/s/"+tok+"/"); code6 != 200 {
		t.Fatalf("配额用尽后目录列表仍应可浏览，实际 %d", code6)
	}
	if code7, _ := callRawGet(t, srv, "/s/"+tok+"/a.txt"); code7 != http.StatusForbidden {
		t.Fatalf("配额用尽后取文件应 403，实际 %d", code7)
	}
}

func TestDirShareSiteMode(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "site", "index.html"),
		`<!DOCTYPE html><html><head><link rel="stylesheet" href="style.css"></head><body><h1 id="t">静态站</h1><script>document.getElementById("t").textContent="ok";</script></body></html>`)
	writeFile(t, filepath.Join(root, "site", "style.css"), "h1{color:red}")
	writeFile(t, filepath.Join(root, "site", "img", "logo.svg"), "<svg/>")

	sh := createShare(t, srv, `{"path":"site","expireSeconds":0,"maxDownloads":1,"scheme":"auto","host":"","mode":"direct","alias":"","hotlink":false,"password":"","site":true}`)
	tok := sh.Share.Token
	if !sh.Share.Site {
		t.Fatal("site 字段没有回显，创建接口或响应结构脱节")
	}
	code, body := callRawGet(t, srv, "/s/"+tok+"/")
	if code != 200 || !strings.Contains(body, "静态站") {
		t.Fatalf("站点模式应直接渲染 index.html，实际 %d / %q", code, body)
	}
	// 子资源按相对路径可取（页面里 href="style.css" → /s/<tok>/style.css）
	if c2, b2 := callRawGet(t, srv, "/s/"+tok+"/style.css"); c2 != 200 || b2 != "h1{color:red}" {
		t.Fatalf("站点子资源取不到：%d / %q", c2, b2)
	}
	if c3, _ := callRawGet(t, srv, "/s/"+tok+"/img/logo.svg"); c3 != 200 {
		t.Fatalf("站点深层子资源取不到：%d", c3)
	}
	// 浏览与资源加载一律不计次：maxDownloads=1 也还能继续看
	if n := downloadsOf(t, srv, tok); n != 0 {
		t.Fatalf("站点浏览不该计次，实际 %d", n)
	}
	// 页面响应里 CSP 放开了内联脚本（否则「丢个页面」直接白屏），但仍禁止被嵌套。
	// 要看响应头，body 里查不出来
	cspReq, _ := http.NewRequest("GET", srv.URL+"/s/"+tok+"/", nil)
	cspRes, err := srv.Client().Do(cspReq)
	if err != nil {
		t.Fatal(err)
	}
	io.Copy(io.Discard, cspRes.Body)
	pageCSP := cspRes.Header.Get("Content-Security-Policy")
	cspRes.Body.Close()
	if !strings.Contains(pageCSP, "script-src 'self' 'unsafe-inline'") {
		t.Fatalf("站点页面的 CSP 没有放开内联脚本，页内 <script> 会被拦：%q", pageCSP)
	}
	if !strings.Contains(pageCSP, "frame-ancestors 'none'") {
		t.Fatalf("站点页面仍应禁止被嵌套：%q", pageCSP)
	}
	// 显式下载仍然计次并受 maxDownloads 约束
	if c4, _ := callRawGet(t, srv, "/s/"+tok+"/style.css?dl=1"); c4 != 200 {
		t.Fatalf("站点内显式下载应 200，实际 %d", c4)
	}
	if c5, _ := callRawGet(t, srv, "/s/"+tok+"/style.css?dl=1"); c5 != http.StatusForbidden {
		t.Fatalf("限 1 次用完后显式下载应 403，实际 %d", c5)
	}
}

func TestDirSharePreview(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "media", "photo.png"), strings.Repeat("p", 2048))
	writeFile(t, filepath.Join(root, "media", "note.txt"), "hello-text")
	writeFile(t, filepath.Join(root, "media", "blob.bin"), "binary-ish")
	writeFile(t, filepath.Join(root, "media", "page.html"), "<script>alert(1)</script>")
	sh := createShare(t, srv, `{"path":"media","expireSeconds":0,"maxDownloads":1,"scheme":"auto","host":"","mode":"direct","alias":"","hotlink":false,"password":""}`)
	tok := sh.Share.Token

	// 列表里可预览的项要给出「预览」入口
	_, listing := callRawGet(t, srv, "/s/"+tok+"/")
	if !strings.Contains(listing, "inline=1") || !strings.Contains(listing, "预览") {
		t.Fatal("目录列表没有预览入口")
	}
	// 预览不计次
	if c, _ := callRawGet(t, srv, "/s/"+tok+"/photo.png?inline=1"); c != 200 {
		t.Fatalf("图片预览应 200，实际 %d", c)
	}
	if n := downloadsOf(t, srv, tok); n != 0 {
		t.Fatalf("预览不该计次，实际 %d", n)
	}
	// 每个文件各自有额度：看完一张图不该把同目录的文本也锁掉
	if c, _ := callRawGet(t, srv, "/s/"+tok+"/note.txt?inline=1"); c != 200 {
		t.Fatalf("另一个文件的预览应独立放行，实际 %d", c)
	}
	// 浏览器渲染不了的类型直接拒，别把二进制内联进页面
	if c, _ := callRawGet(t, srv, "/s/"+tok+"/blob.bin?inline=1"); c != http.StatusUnsupportedMediaType {
		t.Fatalf("不可预览类型应回 415，实际 %d", c)
	}
	// HTML 在非站点目录里不得内联渲染：那会在本站源上执行脚本，
	// 带着访问者的管理会话去调 /api
	if c, _ := callRawGet(t, srv, "/s/"+tok+"/page.html?inline=1"); c != http.StatusUnsupportedMediaType {
		t.Fatalf("非站点目录里的 HTML 不该被内联预览，实际 %d", c)
	}
	// 预览额度有限：把某个文件的额度打满后，反复取回整份内容要被封
	previewMu.Lock()
	previewBytes[previewKey(tok, "127.0.0.1", "photo.png")] = 2048 + previewSlack + 1
	previewMu.Unlock()
	if c, _ := callRawGet(t, srv, "/s/"+tok+"/photo.png?inline=1"); c != http.StatusTooManyRequests {
		t.Fatalf("预览额度用尽后应 429，实际 %d", c)
	}
	// 下载仍然计次并受 maxDownloads 约束
	if c, _ := callRawGet(t, srv, "/s/"+tok+"/photo.png"); c != 200 {
		t.Fatalf("首次下载应 200，实际 %d", c)
	}
	if c, _ := callRawGet(t, srv, "/s/"+tok+"/photo.png"); c != http.StatusForbidden {
		t.Fatalf("限 1 次用完后下载应 403，实际 %d", c)
	}
	// 配额耗尽后目录依然可浏览（浏览不计次是设计）
	if c, _ := callRawGet(t, srv, "/s/"+tok+"/"); c != 200 {
		t.Fatalf("配额耗尽后列表仍应可看，实际 %d", c)
	}
}

func TestSiteFlagRejectedForFile(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "f.txt"), "x")
	code, body := call(t, srv, "POST", "/api/share", `{"path":"f.txt","expireSeconds":0,"maxDownloads":0,"scheme":"auto","host":"","mode":"direct","alias":"","hotlink":false,"password":"","site":true}`)
	if code != 400 || !strings.Contains(body, "文件夹") {
		t.Fatalf("文件分享开站点应被拒绝并说明原因，实际 %d / %s", code, body)
	}
}

func TestShareSubpathEscapeBlocked(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "pub", "ok.txt"), "OK")
	writeFile(t, filepath.Join(root, "private.txt"), "PRIV")
	sh := createShare(t, srv, `{"path":"pub","expireSeconds":0,"maxDownloads":0,"scheme":"auto","host":"","mode":"direct","alias":"","hotlink":false,"password":""}`)
	tok := sh.Share.Token

	for _, bad := range []string{
		"/s/" + tok + "/../private.txt",
		"/s/" + tok + "/%2e%2e/private.txt",
		"/s/" + tok + "/..%2fprivate.txt",
		"/s/" + tok + "/a/../../private.txt",
	} {
		code, body := callRawGet(t, srv, bad)
		if strings.Contains(body, "PRIV") {
			t.Fatalf("子路径越界拿到了分享外的内容：%s -> %q", bad, body)
		}
		if code == 200 {
			t.Fatalf("越界路径应被拒绝，却返回 200：%s", bad)
		}
	}
	if code, body := callRawGet(t, srv, "/s/"+tok+"/ok.txt"); code != 200 || body != "OK" {
		t.Fatalf("正常子路径应可下载：%d / %q", code, body)
	}
}

func TestShareSubpathSymlinkEscapeBlocked(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows 上创建符号链接需要特权")
	}
	srv, root := newServer(t)
	shared := filepath.Join(root, "pub")
	outside := filepath.Join(t.TempDir(), "secret")
	writeFile(t, filepath.Join(shared, "keep.txt"), "KEEP")
	writeFile(t, outside, "OUTSIDE")
	if err := os.MkdirAll(filepath.Join(shared), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(shared, "link")); err != nil {
		t.Skipf("无法创建符号链接：%v", err)
	}
	sh := createShare(t, srv, `{"path":"pub","expireSeconds":0,"maxDownloads":0,"scheme":"auto","host":"","mode":"direct","alias":"","hotlink":false,"password":"","site":true}`)
	tok := sh.Share.Token
	code, body := callRawGet(t, srv, "/s/"+tok+"/link")
	if strings.Contains(body, "OUTSIDE") {
		t.Fatal("借分享目录内的符号链接读到了分享外的文件")
	}
	if code == 200 {
		t.Fatalf("符号链接越界应被拒绝，实际 200 / %q", body)
	}
	// 正常文件不受影响
	if c2, b2 := callRawGet(t, srv, "/s/"+tok+"/keep.txt"); c2 != 200 || b2 != "KEEP" {
		t.Fatalf("正常子路径受影响：%d / %q", c2, b2)
	}
}

// ---------------- 4. 上一轮安全修复的回归护栏 ----------------

func TestTrustedProxyPeerOnlyLoopbackByDefault(t *testing.T) {
	if !isTrustedProxyPeer("127.0.0.1") {
		t.Fatal("环回应可信（同机反代）")
	}
	// 曾经的判据是「内网地址就算可信代理」，配上出厂 TRUST_PROXY=1，
	// docker 网桥来源能让客户端自己声明 X-Real-IP
	for _, ip := range []string{"172.17.0.1", "192.168.1.10", "10.0.0.5"} {
		if isTrustedProxyPeer(ip) {
			t.Fatalf("未显式配置的 %s 不应被当成可信代理", ip)
		}
	}
	trustedProxyNets = parseTrustedProxies("172.17.0.1/32, 10.0.0.0/8")
	defer func() { trustedProxyNets = nil }()
	if !isTrustedProxyPeer("172.17.0.1") || !isTrustedProxyPeer("10.1.2.3") {
		t.Fatal("TRUSTED_PROXIES 列出的网段应可信")
	}
	if isTrustedProxyPeer("8.8.8.8") {
		t.Fatal("公网地址不应被放行")
	}
}

func TestSessionTTLClamped(t *testing.T) {
	// 越界值回落默认（7 天）并告警：0 会让会话「刚签发即过期」，
	// 极大值会让 Duration 溢出回绕成不可预测值
	os.Setenv("SESSION_DAYS", "0")
	defer os.Unsetenv("SESSION_DAYS")
	if d := sessionTTL(); d != 7*24*time.Hour {
		t.Fatalf("SESSION_DAYS=0 应回落默认 7 天，实际 %v", d)
	}
	os.Setenv("SESSION_DAYS", "999999999999")
	if d := sessionTTL(); d != 7*24*time.Hour {
		t.Fatalf("SESSION_DAYS 极大值应回落默认 7 天，实际 %v", d)
	}
	os.Setenv("SESSION_DAYS", "30")
	if d := sessionTTL(); d != 30*24*time.Hour {
		t.Fatalf("区间内的值应原样生效，实际 %v", d)
	}
}

func TestEnvBoolAcceptsWords(t *testing.T) {
	os.Setenv("LOG", "on")
	defer os.Unsetenv("LOG")
	if !envBool("LOG", false) {
		t.Fatal("LOG=on 应识别为真（旧实现把不认识的写法一律当 false）")
	}
	os.Setenv("LOG", "banana")
	if !envBool("LOG", true) {
		t.Fatal("无法识别的值应回落默认值而不是静默关闭")
	}
}

func TestPwHashRejectsEmptySaltOrKey(t *testing.T) {
	// 解析器若不拒绝空段，ConstantTimeCompare 对两个空切片返回「相等」= 任意口令通过
	for _, rec := range []string{"pbkdf2$1000$$", "pbkdf2$1000$00$", "pbkdf2$0$00$00", "pbkdf2$x$00$00"} {
		if ok, _ := verifyPwHash(nsAuth, "anything", rec); ok {
			t.Fatalf("畸形哈希记录 %q 竟通过了校验", rec)
		}
	}
	if ok, _ := verifyPwHash(nsAuth, "anything", "pbkdf2$999999999$00$00"); ok {
		t.Fatal("超上限的迭代次数应拒绝校验（否则 CPU 消耗由写文件的人决定）")
	}
}

func TestPreviewByteBudget(t *testing.T) {
	keyTok, keyIP := "tk", "ip"
	if !previewAllow(keyTok, keyIP, 100) {
		t.Fatal("初始应有额度")
	}
	previewCharge(keyTok, keyIP, 100)
	if !previewAllow(keyTok, keyIP, 100) {
		t.Fatal("恰好等于文件大小后应拒绝")
	}
	previewCharge(keyTok, keyIP, previewSlack)
	if previewAllow(keyTok, keyIP, 100) {
		t.Fatal("超出文件长度 + slack 后应拒绝")
	}
}

func TestRenameExclusiveDoesNotOverwrite(t *testing.T) {
	dir := t.TempDir()
	src1 := filepath.Join(dir, "s1")
	src2 := filepath.Join(dir, "s2")
	writeFile(t, src1, "one")
	writeFile(t, src2, "two")
	// 先放一个同名真实文件：第二次改名绝不能把它顶掉（Linux 上 os.Rename 会静默覆盖）
	writeFile(t, filepath.Join(dir, "target"), "EXISTING")

	alt := func(i int) string {
		if i == 0 {
			return "target"
		}
		return "target(1)"
	}
	got1, err := renameExclusive(dir, alt, src1)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Base(got1) != "target(1)" {
		t.Fatalf("target 已被占用，应顺延到 target(1)，实际 %s", got1)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "target")); string(b) != "EXISTING" {
		t.Fatalf("原有文件被覆盖了：%q", b)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "target(1)")); string(b) != "one" {
		t.Fatalf("新文件内容不对：%q", b)
	}
	// 目录占用同名时同样顺延（Windows 上给出的是 ACCESS_DENIED 而非 EEXIST）
	writeFile(t, src2, "two")
	if err := os.Mkdir(filepath.Join(dir, "d"), 0o755); err != nil {
		t.Fatal(err)
	}
	got2, err := renameExclusive(dir, func(i int) string {
		if i == 0 {
			return "d"
		}
		return "d(1)"
	}, src2)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Base(got2) != "d(1)" {
		t.Fatalf("同名目录应顺延，实际 %s", got2)
	}
	// 名字空出来时就用原名
	got3, err := renameExclusive(dir, func(i int) string { return "free" }, src1+".none")
	if err == nil {
		t.Fatalf("源不存在时应报错，不该改名成功：%s", got3)
	}
}

func TestTidyGraceClamped(t *testing.T) {
	os.Setenv("TIDY_HOURS", "99999999999999")
	defer os.Unsetenv("TIDY_HOURS")
	cfgMu.Lock()
	cfg.TidyHours = 0
	cfgMu.Unlock()
	if g := tidyGrace(); g <= 0 || g > 8760 {
		// 溢出成负数会让 cutoff 落到未来，一次清理就删光所有带到期时间的分享
		t.Fatalf("TIDY_HOURS 极大值应被钳制，实际 %d", g)
	}
}

// ---------------- 5. WebDAV 语义 ----------------

func TestDavPropfindDepth(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "d1", "a.txt"), "A")
	writeFile(t, filepath.Join(root, "d1", "d2", "b.txt"), "B")

	count := func(depth string) int {
		req, _ := http.NewRequest("PROPFIND", srv.URL+"/dav/d1/", nil)
		req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(testUser+":"+testPass)))
		if depth != "" {
			req.Header.Set("Depth", depth)
		}
		res, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		if depth == "2" {
			return res.StatusCode
		}
		return strings.Count(string(b), "<D:response>")
	}
	if n := count("0"); n != 1 {
		t.Fatalf("Depth:0 应只有 1 条，实际 %d", n)
	}
	if n := count("1"); n != 3 {
		t.Fatalf("Depth:1 应为 目录+a.txt+d2 = 3 条，实际 %d", n)
	}
	// 缺省按 RFC 视为 infinity；旧实现把 infinity 静默当 1 层，
	// 同步类客户端会把没列出来的当成服务端没有的
	if n := count(""); n != 4 {
		t.Fatalf("缺省 Depth 应递归到 4 条，实际 %d", n)
	}
	if n := count("infinity"); n != 4 {
		t.Fatalf("Depth:infinity 应递归到 4 条，实际 %d", n)
	}
	if c := count("2"); c != http.StatusBadRequest {
		t.Fatalf("非法 Depth 应 400，实际 %d", c)
	}
}

func TestDavDestinationValidation(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "mv.txt"), "M")
	// /davx.txt 越过命名空间边界：不能被当成 /dav/x.txt
	req, _ := http.NewRequest("MOVE", srv.URL+"/dav/mv.txt", nil)
	req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(testUser+":"+testPass)))
	req.Header.Set("Destination", srv.URL+"/davx.txt")
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode == http.StatusCreated || res.StatusCode == http.StatusNoContent {
		t.Fatal("Destination 越出 /dav 命名空间却被接受了")
	}
	if _, err := os.Stat(filepath.Join(root, "mv.txt")); err != nil {
		t.Fatal("被拒绝的移动不该已经把源文件挪走")
	}
	// 外部主机
	req2, _ := http.NewRequest("MOVE", srv.URL+"/dav/mv.txt", nil)
	req2.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(testUser+":"+testPass)))
	req2.Header.Set("Destination", "http://evil.example/dav/x.txt")
	res2, err := srv.Client().Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	res2.Body.Close()
	if res2.StatusCode == http.StatusCreated || res2.StatusCode == http.StatusNoContent {
		t.Fatal("Destination 指向外部主机却被当成局部路径")
	}
}

// ---------------- 6. 回归护栏：目录分享 / WebDAV / 打包 / 分片上传 ----------------

// davReq 发一个带 Basic 认证的 WebDAV 请求，返回状态码与响应体
func davReq(t *testing.T, srv *httptest.Server, method, path, depth string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest(method, srv.URL+path, nil)
	req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(testUser+":"+testPass)))
	if depth != "" {
		req.Header.Set("Depth", depth)
	}
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

// listNames 解析 /api/list 响应里的条目名
func listNames(t *testing.T, body string) []string {
	t.Helper()
	var v struct {
		Entries []struct {
			Name string `json:"name"`
		} `json:"entries"`
	}
	if err := json.Unmarshal([]byte(body), &v); err != nil {
		t.Fatalf("列表响应不是 JSON：%v / %s", err, body)
	}
	out := []string{}
	for _, e := range v.Entries {
		out = append(out, e.Name)
	}
	return out
}

// listNamesOf 取 /api/list 在 path 下的条目名
func listNamesOf(t *testing.T, srv *httptest.Server, path string) []string {
	t.Helper()
	_, body := call(t, srv, "GET", "/api/list?path="+path, "")
	return listNames(t, body)
}

func TestListPaginationOrderingAndFilters(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "Archive", "inside.txt"), "data")
	writeFile(t, filepath.Join(root, trashDirName, "old.txt"), "data")
	writeFile(t, filepath.Join(root, uploadTempPrefix+"pending"+uploadTempSuffix), "data")
	writeFile(t, filepath.Join(root, "B.txt"), "one")
	writeFile(t, filepath.Join(root, "a.txt"), "two")
	writeFile(t, filepath.Join(root, "z.txt"), strings.Repeat("z", 1024*1024))
	stamp := time.Unix(1700000000, 0)
	for _, name := range []string{"B.txt", "a.txt", "z.txt"} {
		if err := os.Chtimes(filepath.Join(root, name), stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chtimes(filepath.Join(root, "z.txt"), stamp.Add(time.Hour), stamp.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name, query string
		names       []string
		total       int
		hasMore     bool
	}{
		{"legacy", "path=/&filter=file&sort=name-desc", []string{"Archive", "a.txt", "B.txt", "z.txt"}, 4, false},
		{"firstPage", "limit=3", []string{"Archive", "z.txt", "a.txt"}, 4, true},
		{"lastPage", "limit=3&offset=3", []string{"B.txt"}, 4, false},
		{"pastEnd", "limit=3&offset=20", []string{}, 4, false},
		{"smallFiles", "limit=2&filter=file&size=lt-1mb&sort=size-desc", []string{"a.txt", "B.txt"}, 2, false},
		{"directories", "limit=2&filter=dir&size=gt-1gb", []string{"Archive"}, 1, false},
		{"descendingNames", "limit=5&sort=name-desc", []string{"Archive", "z.txt", "B.txt", "a.txt"}, 4, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, body := call(t, srv, http.MethodGet, "/api/list?"+tc.query, "")
			if code != http.StatusOK {
				t.Fatalf("列表请求返回 %d: %s", code, body)
			}
			var page struct {
				Entries []struct{ Name string }
				Total   int
				HasMore bool
			}
			if err := json.Unmarshal([]byte(body), &page); err != nil {
				t.Fatal(err)
			}
			names := make([]string, 0, len(page.Entries))
			for _, entry := range page.Entries {
				names = append(names, entry.Name)
			}
			if page.Entries == nil || !slices.Equal(names, tc.names) || page.Total != tc.total || page.HasMore != tc.hasMore {
				t.Fatalf("列表应为 %v（total=%d, hasMore=%v），实际 %s", tc.names, tc.total, tc.hasMore, body)
			}
		})
	}
}

func TestPreparedZipDownload(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "one", "video.MP4"), "video one")
	writeFile(t, filepath.Join(root, "two", "video.MP4"), "video two")
	writeFile(t, filepath.Join(root, "notes.txt"), strings.Repeat("notes\n", 100))

	code, body := call(t, srv, http.MethodPost, "/api/zip/prepare",
		`{"paths":["one/video.MP4","two/video.MP4","notes.txt"]}`)
	var prepared struct{ Ticket string }
	if err := json.Unmarshal([]byte(body), &prepared); err != nil || code != 200 || prepared.Ticket == "" {
		t.Fatalf("准备下载失败: %d %s (%v)", code, body, err)
	}
	endpoint := "/api/zip?ticket=" + prepared.Ticket
	res := callRaw(t, srv, http.MethodGet, endpoint)
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("下载仍需要登录: %d", res.StatusCode)
	}
	code, body = call(t, srv, http.MethodGet, endpoint, "")
	if code != 200 {
		t.Fatalf("下载失败: %d %s", code, body)
	}
	entries := zipEntries(t, []byte(body))
	if entries["video.MP4"] != "video one" || entries["video(1).MP4"] != "video two" ||
		entries["notes.txt"] != strings.Repeat("notes\n", 100) {
		t.Fatalf("归档内容有误: %v", entries)
	}
	archive, err := zip.NewReader(strings.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range archive.File {
		method := uint16(zip.Store)
		if entry.Name == "notes.txt" {
			method = zip.Deflate
		}
		if entry.Method != method {
			t.Errorf("%s 的压缩方式为 %d，期望 %d", entry.Name, entry.Method, method)
		}
	}
	if code, _ := call(t, srv, http.MethodGet, endpoint, ""); code != http.StatusNotFound {
		t.Fatalf("下载编号应只能使用一次，收到 %d", code)
	}
}

func TestDavPropfindValidXMLForAmpersand(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "目录 & notes", "a&b.txt"), "text")
	code, body := davReq(t, srv, "PROPFIND", "/dav/", "infinity")
	var result struct {
		Responses []struct {
			Href string `xml:"href"`
			Name string `xml:"propstat>prop>displayname"`
		} `xml:"response"`
	}
	if err := xml.Unmarshal([]byte(body), &result); err != nil || code != 207 {
		t.Fatalf("PROPFIND 响应无效: %d %v %s", code, err, body)
	}
	if len(result.Responses) != 3 || result.Responses[2].Name != "a&b.txt" ||
		result.Responses[2].Href != davHref("目录 & notes/a&b.txt", false) {
		t.Fatalf("WebDAV 文件名或路径错误: %+v", result.Responses)
	}
}

func TestDavPropfindUnreadableDirectory(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("需要执行 Unix 读取权限限制的用户")
	}
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "unreadable", "file.txt"), "content")
	dir := filepath.Join(root, "unreadable")
	if err := os.Chmod(dir, 0); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(dir, 0o755)
	for _, tc := range []struct{ path, depth string }{{"/dav/unreadable/", "1"}, {"/dav/", "infinity"}} {
		if status, body := davReq(t, srv, "PROPFIND", tc.path, tc.depth); status != http.StatusForbidden {
			t.Fatalf("读取失败应返回 403，实际 %d %s", status, body)
		}
	}
}

func TestShareStatusSummary(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "demo.txt"), "content")
	created := createShare(t, srv, `{"path":"demo.txt","password":"summary test password"}`)
	code, body := call(t, srv, http.MethodGet, "/api/shares?summary=1", "")
	var result struct{ Shares []map[string]any }
	if err := json.Unmarshal([]byte(body), &result); err != nil || code != 200 || len(result.Shares) != 1 {
		t.Fatalf("分享状态接口响应有误: %d %s (%v)", code, body, err)
	}
	status := result.Shares[0]
	if len(status) != 5 || status["token"] != created.Share.Token || status["relPath"] != "demo.txt" || status["alive"] != true {
		t.Fatalf("分享状态字段有误: %v", status)
	}
}

// localAssets 取出一段 HTML 里引用的同站本地资源（去掉前导 /，不含 data: 与外链）
func localAssets(html string) []string {
	var out []string
	for _, m := range regexp.MustCompile(`(?:src|href)="([^"]+)"`).FindAllStringSubmatch(html, -1) {
		v := m[1]
		if strings.HasPrefix(v, "data:") || strings.Contains(v, "://") || strings.HasPrefix(v, "//") {
			continue
		}
		out = append(out, strings.TrimPrefix(v, "/"))
	}
	return out
}

// zipEntries 解析响应体里的 zip，返回 条目名 → 内容
func zipEntries(t *testing.T, body []byte) map[string]string {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatalf("响应不是合法 zip: %v", err)
	}
	out := map[string]string{}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("打开 zip 条目 %s 失败: %v", f.Name, err)
		}
		b, _ := io.ReadAll(rc)
		rc.Close()
		out[f.Name] = string(b)
	}
	return out
}

// TestDavPropfindInfinityKeepsDirPrefix 回归：Depth: infinity 递归出的子项 href 必须带着
// 「被请求目录」自己的路径前缀。旧实现把「相对该目录的路径」直接当成 /dav 下的路径输出，
// /dav/d1/ 的递归结果全被拍平到 /dav/ 根下，同步类客户端按 href 取文件只会 404 或取错文件
func TestDavPropfindInfinityKeepsDirPrefix(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "d1", "a.txt"), "A")
	writeFile(t, filepath.Join(root, "d1", "d2", "b.txt"), "B")
	writeFile(t, filepath.Join(root, "b.txt"), "ROOT-B") // 根下同名诱饵：href 被拍平后会指到它

	code, body := davReq(t, srv, "PROPFIND", "/dav/d1/", "infinity")
	if code != 207 {
		t.Fatalf("PROPFIND 应 207，实际 %d / %s", code, body)
	}
	for _, want := range []string{
		"<D:href>/dav/d1/</D:href>", "<D:href>/dav/d1/a.txt</D:href>",
		"<D:href>/dav/d1/d2/</D:href>", "<D:href>/dav/d1/d2/b.txt</D:href>",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("递归结果缺少 %s：%s", want, body)
		}
	}
	for _, flat := range []string{"<D:href>/dav/a.txt", "<D:href>/dav/d2/", "<D:href>/dav/b.txt", "<D:href>/dav/d1//", "<D:displayname>/</D:displayname>"} {
		if strings.Contains(body, flat) {
			t.Fatalf("递归结果被拍平到 /dav 根下或拼出了双斜杠（出现了 %s）：%s", flat, body)
		}
	}
	// 带尾斜杠的目录 URL 是客户端的标准写法：每一档 Depth 的 href 都不能带 //
	code, body = davReq(t, srv, "PROPFIND", "/dav/d1/", "0")
	if code != 207 || !strings.Contains(body, "<D:href>/dav/d1/</D:href>") || strings.Contains(body, "//") {
		t.Fatalf("Depth:0 的目录自身 href 应为 /dav/d1/，实际 %d / %s", code, body)
	}
	code, body = davReq(t, srv, "PROPFIND", "/dav/d1/", "1")
	if code != 207 || strings.Contains(body, "<D:href>/dav/d1//") {
		t.Fatalf("Depth:1 的 href 不应带双斜杠，实际 %d / %s", code, body)
	}

	// 回收站只隐藏「根目录那一层」的：递归遍历根时用户在子目录里自建的 .trash 要照常列出，
	// 与 handleList / zipAdd 同一口径
	writeFile(t, filepath.Join(root, trashDirName, "old.txt"), "OLD")
	writeFile(t, filepath.Join(root, "d1", trashDirName, "nested.txt"), "NESTED")
	_, body = davReq(t, srv, "PROPFIND", "/dav/", "infinity")
	if strings.Contains(body, "<D:href>/dav/.trash/") {
		t.Fatalf("根级回收站不应出现在 WebDAV 里：%s", body)
	}
	if !strings.Contains(body, "<D:href>/dav/d1/.trash/") {
		t.Fatalf("子目录内用户自建的 .trash 被一并藏掉了：%s", body)
	}
}

// TestDavPutTempFileInvisibleWhileUploading 回归：DAV PUT 先写临时文件再原子改名，
// 临时文件此前叫 .davput-*，没有任何一处把它当半成品——大文件上传期间它会出现在管理
// 列表里，匿名访客也能从文件夹分享里看到并下载到它
func TestDavPutTempFileInvisibleWhileUploading(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "pub", "keep.txt"), "KEEP")
	sh := createShare(t, srv, `{"path":"pub","expireSeconds":0,"maxDownloads":0,"scheme":"auto","host":"","mode":"direct","alias":"","hotlink":false,"password":""}`)
	tok := sh.Share.Token

	// 请求体用管道喂：写入一段后不关闭，服务器就会停在 io.Copy 上，临时文件留在磁盘上
	pr, pw := io.Pipe()
	defer pw.Close()
	req, _ := http.NewRequest("PUT", srv.URL+"/dav/pub/big.bin", io.NopCloser(pr))
	req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(testUser+":"+testPass)))
	status := make(chan int, 1)
	go func() {
		res, err := srv.Client().Do(req)
		if err != nil {
			status <- -1
			return
		}
		io.Copy(io.Discard, res.Body)
		res.Body.Close()
		status <- res.StatusCode
	}()
	if _, err := pw.Write([]byte("chunk-1")); err != nil {
		t.Fatal(err)
	}
	// 写入返回即表示服务器已读走这一段（临时文件已建好）；轮询只是兜底
	deadline := time.Now().Add(3 * time.Second)
	for {
		if items, _ := os.ReadDir(filepath.Join(root, "pub")); len(items) > 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("PUT 进行期间服务器没有创建临时文件")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// 管理端列表只应看到原有文件
	if got := strings.Join(listNamesOf(t, srv, "pub"), ","); got != "keep.txt" {
		t.Fatalf("上传期间的列表出现了临时文件：%s", got)
	}
	// 匿名访客的分享目录页同样不得出现半成品
	_, page := callRawGet(t, srv, "/s/"+tok+"/")
	for _, leak := range []string{"big.bin", ".part", "davput"} {
		if strings.Contains(page, leak) {
			t.Fatalf("上传期间的分享目录页出现了半成品（含 %q）：%s", leak, page)
		}
	}
	if !strings.Contains(page, "keep.txt") {
		t.Fatal("原有文件在分享目录页里消失了")
	}

	// 关闭请求体 → 服务器原子落盘
	_ = pw.Close()
	if code := <-status; code != http.StatusCreated {
		t.Fatalf("PUT 结束后应 201，实际 %d", code)
	}
	if got := strings.Join(listNamesOf(t, srv, "pub"), ","); got != "big.bin,keep.txt" {
		t.Fatalf("落盘后列表应为 big.bin + keep.txt，实际 %s", got)
	}
	if items, _ := os.ReadDir(filepath.Join(root, "pub")); len(items) != 2 {
		names := []string{}
		for _, it := range items {
			names = append(names, it.Name())
		}
		t.Fatalf("临时文件残留：%v", names)
	}
}

// TestDirSharePasswordCarriedThroughListingLinks 回归：带口令的文件夹分享，列表页里的
// 文件 / 子目录 / 上一级 / 预览链接都要带上 ?pw=。此前只有「打包下载」透传了查询串，
// 结果点任何一项都被弹回密码页，每取一个文件都要重输一次密码
func TestDirSharePasswordCarriedThroughListingLinks(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "pub", "a.txt"), "AAA")
	writeFile(t, filepath.Join(root, "pub", "sub", "b.png"), "PNG!")
	sh := createShare(t, srv, `{"path":"pub","expireSeconds":0,"maxDownloads":0,"scheme":"auto","host":"","mode":"direct","alias":"","hotlink":false,"password":"s3cret"}`)
	tok := sh.Share.Token

	// 不知道口令：只有密码页，不得出现任何文件链接
	code, page := callRawGet(t, srv, "/s/"+tok+"/")
	if code != 200 || !strings.Contains(page, `name="pw"`) || strings.Contains(page, "a.txt") {
		t.Fatalf("未带口令时应只给密码页，实际 %d / %q", code, page)
	}

	// 带口令：每个站内链接都带着口令
	_, page = callRawGet(t, srv, "/s/"+tok+"/?pw=s3cret")
	for _, want := range []string{
		`href="/s/` + tok + `/a.txt?pw=s3cret"`,
		`href="/s/` + tok + `/a.txt?inline=1&amp;pw=s3cret"`,
		`href="/s/` + tok + `/sub/?pw=s3cret"`,
	} {
		if !strings.Contains(page, want) {
			t.Fatalf("列表页链接没有带上口令，缺少 %s：%s", want, page)
		}
	}
	// 子目录页：「上一级」与里面的文件 / 预览链接也要带，否则回退一级又要重输密码
	_, sub := callRawGet(t, srv, "/s/"+tok+"/sub/?pw=s3cret")
	for _, want := range []string{
		`href="/s/` + tok + `/?pw=s3cret"`,
		`href="/s/` + tok + `/sub/b.png?inline=1&amp;pw=s3cret"`,
	} {
		if !strings.Contains(sub, want) {
			t.Fatalf("子目录页链接没有带上口令，缺少 %s：%s", want, sub)
		}
	}

	// 沿着页面上的链接走到底：不再重输密码就能取到内容
	if code, body := callRawGet(t, srv, "/s/"+tok+"/a.txt?pw=s3cret"); code != 200 || body != "AAA" {
		t.Fatalf("文件链接应直接取到内容，实际 %d / %q", code, body)
	}
	if code, body := callRawGet(t, srv, "/s/"+tok+"/sub/b.png?inline=1&pw=s3cret"); code != 200 || body != "PNG!" {
		t.Fatalf("预览链接应直接取到内容，实际 %d / %q", code, body)
	}
}

// TestChunkedUploadKeepsRegularFileMode 回归：分片文件创建时是 0600，complete 又是原样
// rename 成正式文件——同一份内容走分片路径传上来就成了 0600，同机其它账号/nginx/samba
// 都读不了，而走普通上传的却是 0644
func TestChunkedUploadKeepsRegularFileMode(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows 没有 Unix 权限位")
	}
	srv, root := newServer(t)
	code, body := call(t, srv, "POST", "/api/upload/init", `{"dir":"","name":"big.bin","size":11}`)
	if code != 200 {
		t.Fatalf("init 应 200，实际 %d / %s", code, body)
	}
	var init struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(body), &init); err != nil || init.ID == "" {
		t.Fatalf("init 响应里没有 id：%s", body)
	}
	if code, body := call(t, srv, "PUT", "/api/upload/chunk?id="+init.ID+"&offset=0", "hello-chunk"); code != 200 {
		t.Fatalf("分片追加应 200，实际 %d / %s", code, body)
	}
	if code, body := call(t, srv, "POST", "/api/upload/complete?id="+init.ID, "{}"); code != 200 {
		t.Fatalf("complete 应 200，实际 %d / %s", code, body)
	}
	// 参照物：同进程里按 0644 建的文件（同样受 umask 影响）。两者必须一致，
	// 而不是写死断言 0644——umask 严格的机器上普通上传同样会收窄
	ref := filepath.Join(root, "ref.bin")
	writeFile(t, ref, "x")
	got, err := os.Stat(filepath.Join(root, "big.bin"))
	refSt, err2 := os.Stat(ref)
	if err != nil || err2 != nil {
		t.Fatalf("取文件信息失败：%v / %v", err, err2)
	}
	if got.Mode().Perm() != refSt.Mode().Perm() {
		t.Fatalf("分片上传产物权限为 %v，按普通方式创建的文件为 %v，两条上传路径结果不一致", got.Mode().Perm(), refSt.Mode().Perm())
	}
}

// TestShareUpdateMaxDownloads 链接生成后可以改下载次数上限（此前快速编辑没有这个字段，
// 次数定错了只能撤销重建，分享出去的地址随之作废）
func TestShareUpdateMaxDownloads(t *testing.T) {
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "m.txt"), "MMM")
	sh := createShare(t, srv, `{"path":"m.txt","expireSeconds":0,"maxDownloads":5,"scheme":"auto","host":"","mode":"direct","alias":"","hotlink":false,"password":""}`)
	tok := sh.Share.Token
	maxOf := func() int {
		t.Helper()
		code, txt := call(t, srv, "GET", "/api/shares", "")
		if code != 200 {
			t.Fatalf("列分享应 200，实际 %d", code)
		}
		var v struct {
			Shares []struct {
				Token        string `json:"token"`
				MaxDownloads int    `json:"maxDownloads"`
			} `json:"shares"`
		}
		if err := json.Unmarshal([]byte(txt), &v); err != nil {
			t.Fatal(err)
		}
		for _, s := range v.Shares {
			if s.Token == tok {
				return s.MaxDownloads
			}
		}
		t.Fatalf("分享列表里没有 %s", tok)
		return -1
	}
	upd := func(body string) (int, string) { return call(t, srv, "POST", "/api/share/update", body) }

	// 收紧到 1 次：用掉一次后即被拒
	if code, body := upd(`{"token":"` + tok + `","maxDownloads":1}`); code != 200 {
		t.Fatalf("修改下载次数应 200，实际 %d / %s", code, body)
	}
	if maxOf() != 1 {
		t.Fatalf("上限应已改为 1，实际 %d", maxOf())
	}
	if code, _ := callRawGet(t, srv, "/s/"+tok); code != 200 {
		t.Fatalf("收紧后的第一次下载应 200，实际 %d", code)
	}
	if code, _ := callRawGet(t, srv, "/s/"+tok); code != http.StatusForbidden {
		t.Fatalf("用完 1 次后应 403，实际 %d", code)
	}
	// 重新放开（改回不限次）：已用完的链接恢复可用
	if code, body := upd(`{"token":"` + tok + `","maxDownloads":0}`); code != 200 {
		t.Fatalf("放开为不限次应 200，实际 %d / %s", code, body)
	}
	if code, _ := callRawGet(t, srv, "/s/"+tok); code != 200 {
		t.Fatalf("放开后应能继续下载，实际 %d", code)
	}
	// 不带这个字段 = 不修改（只改访问方式时不能把次数冲掉）
	if code, body := upd(`{"token":"` + tok + `","maxDownloads":3}`); code != 200 {
		t.Fatalf("设为 3 应 200，实际 %d / %s", code, body)
	}
	if code, body := upd(`{"token":"` + tok + `","mode":"page"}`); code != 200 {
		t.Fatalf("只改访问方式应 200，实际 %d / %s", code, body)
	}
	if maxOf() != 3 {
		t.Fatalf("未提交的下载次数不应被修改，期望 3，实际 %d", maxOf())
	}
	// 负数与创建接口同样拒绝（alive 判定用 >0，负数会被静默当成不限次）
	if code, body := upd(`{"token":"` + tok + `","maxDownloads":-1}`); code != 400 {
		t.Fatalf("负数应 400，实际 %d / %s", code, body)
	}
	// 同理：只改有效期时，已设置的密码不能被冲掉
	if code, body := upd(`{"token":"` + tok + `","password":"pw-for-edit"}`); code != 200 {
		t.Fatalf("设置密码应 200，实际 %d / %s", code, body)
	}
	if code, body := upd(`{"token":"` + tok + `","expiresAt":0}`); code != 200 {
		t.Fatalf("只改有效期应 200，实际 %d / %s", code, body)
	}
	if code, _ := callRawGet(t, srv, "/s/"+tok); code != 200 {
		t.Fatalf("已设置密码的链接，未带口令时应回密码页(200)，实际 %d", code)
	}
	// 上一步已把访问方式改成确认页，取内容要显式 ?dl=1
	if code, body := callRawGet(t, srv, "/s/"+tok+"?dl=1&pw=pw-for-edit"); code != 200 || body != "MMM" {
		t.Fatalf("密码应保持不变，带口令应取到内容，实际 %d / %q", code, body)
	}
}

// TestZipSkipsUnreadableChildKeepsSiblings 打包时单个子项读不了，不能连累同级其余条目。
// 旧实现遇到任何错误都直接 return：一个读不了的文件会让排在它后面的兄弟文件无声消失，
// 而说明里只写到顶层目录名。同时，匿名可达的分享打包不得把带服务器绝对路径的原始
// 错误串写进包里
func TestZipSkipsUnreadableChildKeepsSiblings(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows 上 chmod 000 不阻止读取")
	}
	if os.Geteuid() == 0 {
		t.Skip("root 不受权限位约束")
	}
	srv, root := newServer(t)
	writeFile(t, filepath.Join(root, "pub", "a_locked.txt"), "LOCKED") // 按名字排在最前，且读不了
	writeFile(t, filepath.Join(root, "pub", "z_ok.txt"), "OK")
	if err := os.Chmod(filepath.Join(root, "pub", "a_locked.txt"), 0); err != nil {
		t.Fatal(err)
	}
	sh := createShare(t, srv, `{"path":"pub","expireSeconds":0,"maxDownloads":0,"scheme":"auto","host":"","mode":"direct","alias":"","hotlink":false,"password":""}`)
	tok := sh.Share.Token

	// 匿名访客的整包下载
	code, body := callRawGet(t, srv, "/s/"+tok+"/?dl=1")
	if code != 200 {
		t.Fatalf("打包下载应 200，实际 %d", code)
	}
	ents := zipEntries(t, []byte(body))
	if ents["pub/z_ok.txt"] != "OK" {
		t.Fatalf("排在坏文件后面的兄弟条目丢了：%v", ents)
	}
	note, hasNote := ents["_打包失败.txt"]
	if !hasNote || !strings.Contains(note, "pub/a_locked.txt") {
		t.Fatalf("说明条目应点名被跳过的子项，实际：%q", note)
	}
	assertNoServerPath := func(ents map[string]string) {
		t.Helper()
		// 必须查解压后的内容：条目是 deflate 压缩的，在原始字节里搜不到不代表没泄露
		for name, content := range ents {
			for _, leak := range []string{root, "permission denied"} {
				if strings.Contains(content, leak) || strings.Contains(name, leak) {
					t.Fatalf("分享打包把服务器内部信息写进了包里（条目 %q 含 %q）", name, leak)
				}
			}
		}
	}
	assertNoServerPath(ents)
	// 管理端多选打包走同一段打包逻辑
	_, body = call(t, srv, "POST", "/api/zip", `{"paths":["pub"]}`)
	ents = zipEntries(t, []byte(body))
	if ents["pub/z_ok.txt"] != "OK" || !strings.Contains(ents["_打包失败.txt"], "pub/a_locked.txt") {
		t.Fatalf("管理端打包应跳过坏文件并保留兄弟条目：%v", ents)
	}

	// 顶层目录自己读不了：走的是「打包中断」分支，说明里只能有固定文案。
	// 旧实现把原始错误直接 Fprintf 进去（open /srv/xxx/pub: permission denied）
	pub := filepath.Join(root, "pub")
	if err := os.Chmod(pub, 0); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(pub, 0o755) // 恢复权限，否则 t.TempDir 的清理删不掉它
	code, body = callRawGet(t, srv, "/s/"+tok+"/?dl=1")
	if code != 200 {
		t.Fatalf("目录不可读时打包仍应 200（头已发出），实际 %d", code)
	}
	ents = zipEntries(t, []byte(body))
	if note = ents["_打包失败.txt"]; !strings.Contains(note, "打包在完成前中断") {
		t.Fatalf("顶层目录读不了时应写「中断」说明，实际：%q", note)
	}
	assertNoServerPath(ents)
}

// TestCheckLatestReleaseCachesFailure GitHub 不可达时，检查失败也要缓存一小段时间：
// 只缓存成功的话，每次 /api/version 都要重新空等一个 6s 超时
func TestCheckLatestReleaseCachesFailure(t *testing.T) {
	var hits int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 前两次失败，之后上游「恢复」
		if atomic.AddInt32(&hits, 1) <= 2 {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		_, _ = w.Write([]byte(`{"tag_name":"v9.9.9"}`))
	}))
	defer ts.Close()
	oldBase := githubAPIBase
	githubAPIBase = ts.URL
	defer func() { githubAPIBase = oldBase }()
	updMu.Lock()
	updCache, updErr, updCheckedAt = ghRelease{}, "", 0
	updMu.Unlock()

	_, err1 := checkLatestRelease(false)
	if err1 == nil {
		t.Fatal("上游返回 403 时应报错")
	}
	// TTL 内再问：直接复用失败结论，不打上游
	_, err2 := checkLatestRelease(false)
	if n := atomic.LoadInt32(&hits); n != 1 {
		t.Fatalf("失败应在 %v 内缓存，实际又打了一次上游（共 %d 次）", updateFailTTL, n)
	}
	if err2 == nil || err2.Error() != err1.Error() {
		t.Fatalf("缓存的失败结论应与首次一致：%v vs %v", err1, err2)
	}
	// 「检查更新」按钮走 force：绕过缓存
	_ = func() error { _, err := checkLatestRelease(true); return err }()
	if n := atomic.LoadInt32(&hits); n != 2 {
		t.Fatalf("force 应绕过失败缓存再打一次上游，实际共 %d 次", n)
	}
	// 失败缓存过期后重新询问，上游恢复则清掉失败记录
	updMu.Lock()
	updCheckedAt = time.Now().UnixMilli() - updateFailTTL - 1
	updMu.Unlock()
	rel, err := checkLatestRelease(false)
	if err != nil || rel.TagName != "v9.9.9" {
		t.Fatalf("上游恢复后应拿到版本号，实际 %v / %v", rel, err)
	}
	updMu.Lock()
	cachedErr := updErr
	updMu.Unlock()
	if cachedErr != "" {
		t.Fatalf("成功后应清掉失败记录，实际 %q", cachedErr)
	}
}

func TestVersionDisplayAndLegacyReleaseTags(t *testing.T) {
	const legacyNotes = "## v1.9.2\n查看 https://example.com/releases/tag/v1.9.2"
	legacyAsset := "fileserver_" + strings.TrimPrefix(assetName(), "filehub_")
	testRepo := "/repos/" + updateRepo
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case testRepo + "/releases/latest", testRepo + "/releases/tags/v1.9.2":
			_ = json.NewEncoder(w).Encode(map[string]any{"tag_name": "v1.9.2", "body": legacyNotes,
				"assets": []map[string]string{{"name": legacyAsset}}})
		case testRepo + "/releases/tags/1.10.0":
			_ = json.NewEncoder(w).Encode(ghRelease{TagName: "1.10.0", Body: "## 1.10.0"})
		case testRepo + "/releases/tags/8.8.8":
			_ = json.NewEncoder(w).Encode(ghRelease{TagName: "1.10.0"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	oldBase, oldVersion, oldBuiltNotes := githubAPIBase, version, changelogB64
	githubAPIBase, version, changelogB64 = server.URL, "V1.9.2", ""
	t.Cleanup(func() {
		githubAPIBase, version, changelogB64 = oldBase, oldVersion, oldBuiltNotes
		updMu.Lock()
		updCache, updErr, updCheckedAt = ghRelease{}, "", 0
		updMu.Unlock()
		notesMu.Lock()
		delete(notesCache, "V1.9.2")
		notesMu.Unlock()
	})
	info := versionJSON(true)
	if info["version"] != "1.9.2" || info["latest"] != "1.9.2" || info["hasUpdate"] != false {
		t.Fatalf("版本应以数字显示: %#v", info)
	}
	if info["notes"] != "## 1.9.2\n查看 https://example.com/releases/tag/v1.9.2" || info["currentNotes"] != info["notes"] {
		t.Fatalf("版本说明或历史链接有误: %#v", info)
	}
	if asset, _ := info["assetUrl"].(string); !strings.HasSuffix(asset, "/download/v1.9.2/"+legacyAsset) || info["asset"] != legacyAsset {
		t.Fatalf("历史下载应使用真实标签: %q", asset)
	}
	for input, want := range map[string]string{"1.9.2": "v1.9.2", "1.10.0": "1.10.0", "v1.10.0": "1.10.0"} {
		if rel, err := getReleaseByTag(input); err != nil || rel.TagName != want {
			t.Fatalf("解析标签 %s 失败: %v, %v", input, rel, err)
		}
	}
	if _, err := getReleaseByTag("8.8.8"); err == nil {
		t.Fatal("应拒绝上游返回其他版本")
	}
}
