package main

import (
	"context"
	"database/sql"
	"encoding/json/v2"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

const transferSchema = `
CREATE TABLE sessions (
 id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, space TEXT NOT NULL, target TEXT NOT NULL,
 request_id TEXT NOT NULL, request BLOB NOT NULL, revision INTEGER NOT NULL,
 state TEXT NOT NULL, expires INTEGER NOT NULL, record BLOB NOT NULL,
 UNIQUE(owner,space,request_id)
);
CREATE INDEX sessions_by_owner ON sessions(owner,space,target,id);
CREATE INDEX sessions_by_state ON sessions(state,expires);
CREATE TABLE parts (
 session TEXT NOT NULL REFERENCES sessions(id), number INTEGER NOT NULL,
 size INTEGER NOT NULL, digest TEXT NOT NULL, etag TEXT NOT NULL DEFAULT '',
 confirmed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(session,number)
);
PRAGMA user_version=1;
`

type journal struct {
	db *sql.DB
	// 단일 프로세스에서 같은 세션의 원격 작업과 파트 등록을 직렬화한다.
	locks [64]sync.Mutex
}

func (j *journal) lock(id string) func() {
	m := &j.locks[(id[0]*17+id[1])%64]
	m.Lock()
	return m.Unlock
}

// 최초 생성은 명시적으로만 허용한다. 복원 실패나 잘못된 경로를 새 DB로 대체하지 않는다.
func openJournal(path string, init bool) (*journal, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if init {
		file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		if err != nil {
			return nil, err
		}
		if err = file.Close(); err != nil {
			return nil, err
		}
	}
	name := filepath.ToSlash(path)
	if !strings.HasPrefix(name, "/") {
		name = "/" + name
	}
	u := url.URL{Scheme: "file", Path: name, RawQuery: "mode=rw&_pragma=locking_mode(EXCLUSIVE)&_pragma=busy_timeout(3000)&_pragma=foreign_keys(1)&_pragma=synchronous(FULL)"}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	ok := false
	defer func() {
		if !ok {
			db.Close()
		}
	}()
	if init {
		tx, err := db.Begin()
		if err != nil {
			return nil, err
		}
		defer tx.Rollback()
		if _, err = tx.Exec(transferSchema); err != nil {
			return nil, err
		}
		if err = tx.Commit(); err != nil {
			return nil, err
		}
	}
	// 같은 DB를 사용하는 두 번째 서버의 상태 대조와 파트 변경을 차단한다.
	if _, err = db.Exec("BEGIN EXCLUSIVE; COMMIT"); err != nil {
		return nil, err
	}
	var version int
	var check string
	if db.QueryRow("PRAGMA user_version").Scan(&version) != nil || version != 1 ||
		db.QueryRow("PRAGMA quick_check").Scan(&check) != nil || check != "ok" {
		return nil, errors.New("전송 DB 버전 또는 무결성 오류")
	}
	if _, err = db.Exec("SELECT " + jobColumns + ", p.number, p.size, p.digest, p.etag, p.confirmed FROM sessions s LEFT JOIN parts p ON p.session=s.id LIMIT 0"); err != nil {
		return nil, err
	}
	ok = true
	return &journal{db: db}, nil
}

type session struct {
	ID          string    `json:"id"`
	Operation   string    `json:"operation"`
	Key         string    `json:"key"`
	Size        int64     `json:"size"`
	PartSize    int64     `json:"partSize"`
	Confirmed   int64     `json:"confirmedBytes"`
	Revision    int64     `json:"revision"`
	State       string    `json:"state"`
	Expires     time.Time `json:"expiresAt"`
	ETag        string    `json:"etag,omitempty"`
	Version     string    `json:"versionId,omitempty"`
	Fingerprint string    `json:"sha256,omitempty"`
}

type job struct {
	Info                                      session
	Owner, Space, Target                      string
	UploadID, Marker, Condition, AfterCleanup string
}

type part struct {
	Number   int32  `json:"number"`
	Size     int64  `json:"size"`
	Checksum string `json:"checksum"`
	ETag     string `json:"etag,omitempty"`
}

const jobColumns = "s.record, s.revision, s.state, s.expires, s.request_id, s.request, s.owner, s.space, s.target, s.id"

type scanner interface{ Scan(...any) error }

func scanJob(row scanner) (*job, []byte, error) {
	var record, request []byte
	var v job
	var rev, expires int64
	var state, id, owner, space, target, requestID string
	if err := row.Scan(&record, &rev, &state, &expires, &requestID, &request, &owner, &space, &target, &id); err != nil {
		return nil, nil, err
	}
	if json.Unmarshal(record, &v) != nil || v.Info.ID != id || v.Owner != owner || v.Space != space || v.Target != target || v.Info.State != state ||
		v.Info.Revision != rev || v.Info.Expires.Unix() != expires || v.Info.PartSize <= 0 || v.Info.Size < 0 {
		return nil, nil, errors.New("불일치하는 전송 기록")
	}
	return &v, request, nil
}

func (j *journal) get(ctx context.Context, id string) (*job, error) {
	v, _, err := scanJob(j.db.QueryRowContext(ctx, "SELECT "+jobColumns+" FROM sessions s WHERE id=?", id))
	return v, err
}

func (j *journal) find(ctx context.Context, scope transferScope, req string) (*job, []byte, error) {
	return scanJob(j.db.QueryRowContext(ctx, "SELECT "+jobColumns+" FROM sessions s WHERE owner=? AND space=? AND request_id=?", scope.owner, scope.space, req))
}

func (j *journal) insert(ctx context.Context, v *job, req string, input []byte) (bool, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return false, err
	}
	res, err := j.db.ExecContext(ctx, `INSERT INTO sessions(id,owner,space,target,request_id,request,revision,state,expires,record)
 VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner,space,request_id) DO NOTHING`, v.Info.ID, v.Owner, v.Space, v.Target, req, input, v.Info.Revision, v.Info.State, v.Info.Expires.Unix(), b)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n == 1, err
}

// 원격 호출 전에 상태와 변경 번호를 한 문장으로 선점한다. 네트워크 대기 중 DB 잠금을 유지하지 않는다.
func (j *journal) transition(ctx context.Context, v *job, state string) problem {
	next := *v
	next.Info.State = state
	next.Info.Revision++
	b, err := json.Marshal(next)
	if err != nil {
		return internal
	}
	res, err := j.db.ExecContext(ctx, `UPDATE sessions SET state=?,revision=?,record=? WHERE id=? AND revision=? AND state=?`, state, next.Info.Revision, b, v.Info.ID, v.Info.Revision, v.Info.State)
	if err != nil {
		return internal
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return revisionConflict
	}
	*v = next
	return ""
}

func (j *journal) amount(ctx context.Context, v *job) problem {
	if err := j.db.QueryRowContext(ctx, "SELECT COALESCE(SUM(size),0) FROM parts WHERE session=? AND confirmed=1", v.Info.ID).Scan(&v.Info.Confirmed); err != nil {
		return internal
	}
	return ""
}

func (j *journal) parts(ctx context.Context, id string, after int32, limit int) ([]part, error) {
	rows, err := j.db.QueryContext(ctx, `SELECT number,size,digest,etag FROM parts WHERE session=? AND confirmed=1 AND number>? ORDER BY number LIMIT ?`, id, after, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []part
	for rows.Next() {
		var p part
		if err = rows.Scan(&p.Number, &p.Size, &p.Checksum, &p.ETag); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (j *journal) bindPart(ctx context.Context, id string, p part) problem {
	res, err := j.db.ExecContext(ctx, `INSERT INTO parts(session,number,size,digest) VALUES(?,?,?,?)
 ON CONFLICT(session,number) DO UPDATE SET digest=excluded.digest
 WHERE parts.digest=excluded.digest AND parts.size=excluded.size`, id, p.Number, p.Size, p.Checksum)
	if err != nil {
		return internal
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return partConflict
	}
	return ""
}

func (j *journal) confirm(ctx context.Context, id string, p part) problem {
	res, err := j.db.ExecContext(ctx, `UPDATE parts SET etag=?,confirmed=1 WHERE session=? AND number=? AND size=? AND digest=? AND (confirmed=0 OR etag=?)`,
		p.ETag, id, p.Number, p.Size, p.Checksum, p.ETag)
	if err != nil {
		return internal
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return partConflict
	}
	return ""
}
