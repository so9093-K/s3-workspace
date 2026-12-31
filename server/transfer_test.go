package main

import (
	"crypto/rand"
	"encoding/json/v2"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/google/uuid"
)

const emptySHA = "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU="
const emptyRequest = `{"requestId":"r1","key":"files/문서 + %2F","operation":"create","size":0,"sha256":"` + emptySHA + `"}`

func newJournal(t *testing.T, path string, init bool) *journal {
	t.Helper()
	j, err := openJournal(path, init)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { j.db.Close() })
	return j
}

func TestJournalInitializationAndRestore(t *testing.T) {
	path := filepath.Join(t.TempDir(), "전송 #1.sqlite")
	if _, err := openJournal(path, false); err == nil {
		t.Fatal("누락된 DB 자동 생성")
	}
	j := newJournal(t, path, true)
	if _, err := openJournal(path, true); err == nil {
		t.Fatal("기존 DB 덮어쓰기")
	}
	if duplicate, err := openJournal(path, false); err == nil {
		duplicate.db.Close()
		t.Fatal("두 번째 API 프로세스 허용")
	}
	ctx := t.Context()
	v := testJob("active")
	if ok, err := j.insert(ctx, v, "r", []byte("{}")); !ok || err != nil {
		t.Fatal(err)
	}
	if err := j.db.Close(); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	restore := path + ".restore"
	if err = os.WriteFile(restore, data, 0600); err != nil {
		t.Fatal(err)
	}
	restored := newJournal(t, restore, false)
	if got, err := restored.get(ctx, v.Info.ID); err != nil || got.Marker != v.Marker {
		t.Fatal("복구한 세션 불일치")
	}
	if _, err = restored.db.Exec("PRAGMA user_version=99"); err != nil {
		t.Fatal(err)
	}
	restored.db.Close()
	if _, err = openJournal(restore, false); err == nil {
		t.Fatal("미지원 버전 허용")
	}
	if err = os.WriteFile(restore, data[:16], 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = openJournal(restore, false); err == nil {
		t.Fatal("손상된 DB 허용")
	}
}

func testJob(state string) *job {
	return &job{Info: session{ID: uuid.NewString(), Key: "files/key", State: state, Operation: "create", Revision: 1, PartSize: partSize, Expires: time.Now().Add(time.Hour).UTC(), Fingerprint: emptySHA},
		Owner: "first", Space: "data", Target: "generation1", Marker: rand.Text()}
}

func TestTransferScopeAndReplay(t *testing.T) {
	a, _, token := fixture()
	b := a.bindings["data"]
	user := a.users[token]
	request(t, a, token, "transfers/create", emptyRequest, 403)
	if a.scope(user, b).caps.Create {
		t.Fatal("조회 계정에 생성 허용")
	}
	a.endpoints = map[string]*endpoint{"data": {target: "g1", rules: transferConfig{Create: true, Replace: true, Download: true}}}
	a.journal = newJournal(t, filepath.Join(t.TempDir(), "sessions.sqlite"), true)
	request(t, a, token, "transfers/create", emptyRequest, 403)
	user.Grants["data"] = []string{"create", "download"}
	request(t, a, token, "transfers/create", `{"operation":"download","versionId":"v","key":"files/k","requestId":"d"}`, 403)
	for _, body := range []string{
		strings.Replace(emptyRequest, "문서", "../a", 1),
		strings.Replace(emptyRequest, "문서", "./a", 1),
		strings.Replace(emptyRequest, "create", "replace", 1),
		strings.Replace(emptyRequest, "0,", "null,", 1),
		strings.Replace(emptyRequest, "0,", "-1,", 1),
		strings.Replace(emptyRequest, "0,", "167772160001,", 1),
		strings.Replace(emptyRequest, "0,", `0,"etag":"",`, 1),
		strings.Replace(emptyRequest, "0,", `0,"bucket":"other",`, 1),
		strings.Replace(emptyRequest, emptySHA, "abc", 1),
	} {
		request(t, a, token, "transfers/create", body, 400)
	}
	var result session
	first := request(t, a, token, "transfers/create", emptyRequest, 200)
	if err := json.Unmarshal([]byte(first), &result); err != nil {
		t.Fatal(err)
	}
	if got := request(t, a, token, "transfers/create", emptyRequest, 200); first != got {
		t.Fatal("중복 세션 생성")
	}
	route := "transfers/" + result.ID
	request(t, a, token, route+"/sign", `{"number":1}`, 400)
	request(t, a, token, route+"/pause", `{"revision":1}`, 200)
	request(t, a, token, route+"/cancel", `{"revision":1}`, 409)
	user.Grants["data"] = []string{"download"}
	request(t, a, token, route+"/cancel", `{"revision":2}`, 403)
	if got := request(t, a, token, "transfers/list", "{}", 200); got != `{"sessions":[]}` {
		t.Fatal("권한 회수 뒤 세션 노출")
	}
	user.Grants["data"] = []string{"create"}
	a.endpoints["data"].target = "g2"
	request(t, a, token, route+"/cancel", `{"revision":2}`, 404)
	request(t, a, token, "transfers/create", emptyRequest, 409)
}

func TestSessionCASAndParts(t *testing.T) {
	j := newJournal(t, filepath.Join(t.TempDir(), "sessions.sqlite"), true)
	v := testJob("active")
	v.Info.Size = partSize + 1
	ctx := t.Context()
	if ok, err := j.insert(ctx, v, "r", []byte("{}")); !ok || err != nil {
		t.Fatal(err)
	}
	if v.Info.length(0) != 0 || v.Info.length(1) != partSize || v.Info.length(2) != 1 || v.Info.length(3) != 0 {
		t.Fatal("분할 경계 불일치")
	}
	var wg sync.WaitGroup
	for i := range 32 {
		wg.Go(func() {
			n := int32(i%2 + 1)
			p := part{n, v.Info.length(n), emptySHA, `"part"`}
			if j.bindPart(ctx, v.Info.ID, p) != "" || j.confirm(ctx, v.Info.ID, p) != "" {
				t.Error("동일 파트 등록 실패")
			}
		})
	}
	wg.Wait()
	if j.amount(ctx, v) != "" || v.Info.Confirmed != v.Info.Size {
		t.Fatal("확인 바이트 중복")
	}
	if j.confirm(ctx, v.Info.ID, part{1, partSize, emptySHA, `"changed"`}) != partConflict {
		t.Fatal("기존 결과 변경")
	}
	var wins atomic.Int32
	for _, state := range []string{"completing", "cleaning"} {
		wg.Go(func() {
			copy := *v
			switch j.transition(ctx, &copy, state) {
			case "":
				wins.Add(1)
			case revisionConflict:
			default:
				t.Error("상태 전이 실패")
			}
		})
	}
	wg.Wait()
	if wins.Load() != 1 {
		t.Fatal("완료와 취소 중복 선점")
	}
}

func TestRecoverUncertainAndExpired(t *testing.T) {
	path := filepath.Join(t.TempDir(), "db.sqlite")
	j := newJournal(t, path, true)
	ctx := t.Context()
	pending, unknown, expired := testJob("completing"), testJob("preparing"), testJob("paused")
	expired.Info.Expires = time.Now().UTC().Add(-time.Minute)
	unknown.Info.Size = 123
	for _, v := range []*job{pending, unknown, expired} {
		if ok, err := j.insert(ctx, v, v.Info.ID, []byte("{}")); !ok || err != nil {
			t.Fatal(err)
		}
	}
	j.db.Close()
	j = newJournal(t, path, false)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "HEAD" {
			t.Error("복구 중 쓰기 호출")
		}
		w.Header().Set("ETag", `"final"`)
		w.Header().Set("Content-Length", "0")
		w.Header().Set("x-amz-meta-transfer-id", pending.Marker)
		if calls.Add(1) > 1 {
			w.Header().Set("x-amz-checksum-sha256", emptySHA)
		}
	}))
	defer server.Close()
	client := s3.New(s3.Options{BaseEndpoint: aws.String(server.URL), Region: "us-east-1", UsePathStyle: true,
		Credentials: credentials.NewStaticCredentialsProvider("fixture", "fixture", ""), RetryMaxAttempts: 1})
	a := api{journal: j, endpoints: map[string]*endpoint{"data": {target: pending.Target, writer: &s3Store{client, "bucket"}}}}
	check := func(v *job, want string) {
		t.Helper()
		got, err := j.get(ctx, v.Info.ID)
		if err != nil || got.Info.State != want {
			t.Fatalf("복구 상태 오류, 기대 %s", want)
		}
	}
	a.sweep(ctx)
	check(pending, "verifying")
	check(unknown, "verifying")
	check(expired, "expired")
	a.sweep(ctx)
	check(pending, "completed")
	check(unknown, "verifying")
	a.sweep(ctx)
	if calls.Load() != 2 {
		t.Fatal("미확정 업로드 인수 또는 완료 후 재실행")
	}
}

func TestResumeChecksDownloadBeforeLocalWrite(t *testing.T) {
	j := newJournal(t, filepath.Join(t.TempDir(), "sessions.sqlite"), true)
	v := testJob("paused")
	v.Info.Operation, v.Info.ETag, v.Info.Version = "download", `"old"`, "v1"
	ctx := t.Context()
	if ok, err := j.insert(ctx, v, "download", []byte("{}")); !ok || err != nil {
		t.Fatal(err)
	}
	var mode atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "HEAD" || r.URL.Query().Get("versionId") != "v1" {
			t.Error("고정 버전 조회 누락")
		}
		w.Header().Set("Content-Length", "0")
		w.Header().Set("x-amz-version-id", "v1")
		w.Header().Set("ETag", `"old"`)
		switch mode.Load() {
		case 0:
			w.Header().Set("ETag", `"new"`)
		case 1:
			w.Header().Set("Content-Length", "1")
		case 2:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	client := s3.New(s3.Options{BaseEndpoint: aws.String(server.URL), Region: "us-east-1", UsePathStyle: true,
		Credentials: credentials.NewStaticCredentialsProvider("fixture", "fixture", ""), RetryMaxAttempts: 1})
	e := &endpoint{reader: &s3Store{client, "bucket"}}
	for i, want := range []problem{changed, changed, missing, ""} {
		mode.Store(int32(i))
		if got := j.change(ctx, e, v, "resume", 1); got != want {
			t.Fatalf("재개 시도 %d: %q, 기대 %q", i, got, want)
		}
		if want != "" && (v.Info.State != "paused" || v.Info.Revision != 1) {
			t.Fatal("대조 실패 후 세션 변경")
		}
	}
	if v.Info.State != "active" || v.Info.Revision != 2 {
		t.Fatal("동일한 원본 재개 실패")
	}
}

func TestSessionPagesKeepRecentTransfersFirst(t *testing.T) {
	j := newJournal(t, filepath.Join(t.TempDir(), "sessions.sqlite"), true)
	ctx := t.Context()
	s := transferScope{owner: "first", space: "data", endpoint: &endpoint{target: "generation1"}, caps: capabilities{Create: true}}
	insert := func(i int) string {
		t.Helper()
		v := testJob("active")
		v.Info.ID = fmt.Sprintf("00000000-0000-4000-8000-%012d", i)
		if ok, err := j.insert(ctx, v, v.Info.ID, []byte("{}")); !ok || err != nil {
			t.Fatal(err)
		}
		return v.Info.ID
	}
	var ids []string
	for i := range pageSize + 2 {
		ids = append(ids, insert(i))
	}
	read := func(cursor string) sessionPage {
		t.Helper()
		raw, issue := j.list(ctx, s, cursor)
		if issue != "" {
			t.Fatal(issue)
		}
		return raw.(sessionPage)
	}
	first := read("")
	if len(first.Sessions) != pageSize || first.Sessions[0].ID != ids[pageSize+1] || first.Next != ids[2] {
		t.Fatal("최근 세션 또는 커서 불일치")
	}
	insert(pageSize + 2)
	last := read(first.Next)
	if len(last.Sessions) != 2 || last.Next != "" || last.Sessions[0].ID != ids[1] || last.Sessions[1].ID != ids[0] {
		t.Fatal("페이지 사이의 세션 추가로 중복 또는 누락 발생")
	}
}
