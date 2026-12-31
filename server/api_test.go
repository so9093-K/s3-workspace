package main

import (
	"context"
	"crypto/rand"
	"encoding/json/v2"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type stubStore struct {
	calls               int
	prefix, token, next string
	failure             problem
}

func (s *stubStore) list(ctx context.Context, prefix string, limit int, token string) ([]entry, string, problem) {
	s.calls++
	s.prefix, s.token = prefix, token
	return nil, s.next, s.failure
}
func (s *stubStore) stat(ctx context.Context, key, version string) (metadata, problem) {
	s.calls++
	return metadata{Key: key}, s.failure
}

func fixture() (*api, *stubStore, string) {
	token := rand.Text()
	store := &stubStore{}
	info := workspace{"data", "Data", "bucket", "files/"}
	a := &api{bindings: map[string]binding{"data": {info, false, store}}, workspaces: []workspace{info},
		users: map[string]account{token: {ID: "first", Grants: map[string][]string{"data": {"list", "stat"}}}}, cursors: newCursors()}
	return a, store, token
}

func request(t *testing.T, a *api, token, route, body string, want int) string {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/workspaces/data/"+route, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	a.ServeHTTP(rec, req)
	if rec.Code != want || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("%s: got %d, want %d", route, rec.Code, want)
	}
	if want >= 400 {
		var msg struct {
			Code string `json:"code"`
			ID   string `json:"requestId"`
		}
		if json.Unmarshal(rec.Body.Bytes(), &msg, json.RejectUnknownMembers(true)) != nil || msg.ID == "" || msg.ID != rec.Header().Get("X-Request-Id") || status[problem(msg.Code)] != want {
			t.Fatal("오류 응답 불일치")
		}
	}
	return rec.Body.String()
}

const listPath = "entries/list"
const statPath = "objects/stat"

func TestRejectBeforeStorage(t *testing.T) {
	a, s, token := fixture()
	request(t, a, "", listPath, "{}", 401)
	for _, body := range []string{`null`, `{}` + `{}`, `{"prefix":null}`, `{"limit":1,"limit":2}`, `{"limit":1001}`,
		`{"Prefix":"files/"}`, `{"cursor":""}`, `{"prefix":"files"}`, `{"prefix":"\ud800/"}`,
		`{"endpoint":"ignored"}`, strings.Repeat(" ", 16385) + "{}"} {
		request(t, a, token, listPath, body, 400)
	}
	request(t, a, token, listPath, `{"prefix":""}`, 403)
	request(t, a, token, statPath, `{"key":"files-old/a"}`, 403)
	request(t, a, token, statPath, `{"key":"files/a","versionId":"null"}`, 400)
	request(t, a, token, statPath, `{"key":"files/a","versionId":"old"}`, 403)
	if s.calls != 0 {
		t.Fatal("권한 또는 형식 오류에서 저장소 호출")
	}
}

func TestPagination(t *testing.T) {
	a, s, token := fixture()
	s.next = "storage-only"
	first := request(t, a, token, listPath, "{}", 200)
	var result page
	if json.Unmarshal([]byte(first), &result) != nil || result.Next == "" || strings.Contains(first, s.next) || s.prefix != "files/" || !strings.Contains(first, `"entries":[]`) {
		t.Fatal("초기 목록 불일치")
	}
	body := `{"cursor":"` + result.Next + `"}`
	request(t, a, token, listPath, `{"prefix":"files/a/","cursor":"`+result.Next+`"}`, 409)
	request(t, a, token, listPath, body, 502)
	if s.token != "storage-only" {
		t.Fatal("연속 토큰 불일치")
	}
	s.next = ""
	request(t, a, token, listPath, body, 200)
	delete(a.users[token].Grants, "data")
	request(t, a, token, listPath, body, 404)
	if s.calls != 3 {
		t.Fatal("거부된 요청이 저장소에 전달됨")
	}
}

func TestStorageUnavailable(t *testing.T) {
	a, s, token := fixture()
	s.failure = unavailable
	request(t, a, token, listPath, "{}", 503)
	s.failure = ""
	request(t, a, token, listPath, "{}", 200)
}

func TestCursorBounds(t *testing.T) {
	c := newCursors()
	now := time.Now()
	c.now = func() time.Time { return now }
	s := scope{"alice", "data", "files/", 1}
	first := c.put(s, "first", "")
	now = now.Add(time.Second)
	second := c.put(s, "second", first)
	if c.put(s, "first", second) != "" {
		t.Fatal("연속 토큰 순환 감지 실패")
	}
	other := s
	other.workspace = "another"
	if _, ok := c.get(first, other); ok {
		t.Fatal("워크스페이스 간 커서 사용")
	}
	var id string
	for range perUser {
		now = now.Add(time.Second)
		id = c.put(s, "next", "")
	}
	if _, ok := c.get(first, s); ok || len(c.items) != perUser {
		t.Fatal("사용자 한도 초과")
	}
	now = now.Add(cursorTTL)
	if _, ok := c.get(id, s); ok {
		t.Fatal("만료된 커서 사용")
	}
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			for range 50 {
				c.get(c.put(s, "t", ""), s)
			}
		})
	}
	wg.Wait()
}

func TestSettings(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "config.json")
	profile := "[reader]\naws_access_key_id = " + rand.Text() + "\naws_secret_access_key = " + rand.Text() + "\n"
	if err := os.WriteFile(filepath.Join(dir, "credentials"), []byte(profile), 0600); err != nil {
		t.Fatal(err)
	}
	config := `{"workspaces":[{"id":"data","name":"test","bucket":"test-bucket","rootPrefix":"files/","endpoint":"http://127.0.0.1:9000","profile":"reader","credentialsFile":"credentials","region":"us-east-1"}],"users":[{"id":"first","tokenEnv":"TEST_TOKEN","grants":{"data":["list"]}}]}`
	load := func(data string, ok bool) {
		t.Helper()
		if err := os.WriteFile(file, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := loadAPI(file); (err == nil) != ok {
			t.Fatalf("설정 검증 오류 %v", err)
		}
	}
	t.Setenv("TEST_TOKEN", "")
	load(config, false)
	t.Setenv("TEST_TOKEN", rand.Text()+rand.Text())
	load(config, true)
	for _, pair := range [][2]string{{"files/", "files"}, {"reader", "missing"}, {"list", "write"}, {"127.0.0.1", "example.com"}, {`"rootPrefix":"files/",`, ""}} {
		load(strings.Replace(config, pair[0], pair[1], 1), false)
	}
}
