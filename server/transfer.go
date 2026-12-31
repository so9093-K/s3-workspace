package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json/v2"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

const (
	requestConflict  problem = "IDEMPOTENCY_CONFLICT"
	revisionConflict problem = "REVISION_CONFLICT"
	stateConflict    problem = "TRANSFER_STATE_CONFLICT"
	partConflict     problem = "PART_CONFLICT"
	changed          problem = "OBJECT_CHANGED"
	partSize         int64   = 16 << 20
	maxParts                 = 10000
	pageSize                 = 50
)

type transferConfig struct {
	Generation    string `json:"generation"`
	Download      bool   `json:"download"`
	WriterProfile string `json:"writerProfile"`
	Create        bool   `json:"create"`
	Replace       bool   `json:"replace"`
}

type endpoint struct {
	target         string
	reader, writer *s3Store
	rules          transferConfig
}

type capabilities struct {
	Checksum string `json:"checksum"`
	Download bool   `json:"download"`
	Create   bool   `json:"create"`
	Replace  bool   `json:"replace"`
	PartSize int64  `json:"partSize"`
	MaxParts int    `json:"maxParts"`
}

type transferScope struct {
	owner, space string
	endpoint     *endpoint
	caps         capabilities
	version      bool
}

func (a *api) scope(user account, b binding) transferScope {
	space := b.info.ID
	grants := user.Grants[space]
	e := a.endpoints[space]
	s := transferScope{owner: user.ID, space: space, endpoint: e, version: b.versions && slices.Contains(grants, "version")}
	s.caps = capabilities{Checksum: "SHA256", PartSize: partSize, MaxParts: maxParts}
	if e != nil {
		s.caps.Download = e.rules.Download && slices.Contains(grants, "download")
		s.caps.Create = e.rules.Create && slices.Contains(grants, "create")
		s.caps.Replace = e.rules.Replace && slices.Contains(grants, "replace")
	}
	return s
}

func (s transferScope) allows(op, version string) bool {
	switch op {
	case "download":
		return s.caps.Download && (version == "" || s.version)
	case "create":
		return s.caps.Create
	case "replace":
		return s.caps.Replace
	}
	return false
}

type creation struct {
	RequestID string `json:"requestId"`
	Operation string `json:"operation"`
	Key       string `json:"key"`
	Size      *int64 `json:"size,omitempty"`
	SHA       string `json:"sha256,omitempty"`
	ETag      string `json:"etag,omitempty"`
	Version   string `json:"versionId,omitempty"`
}

func digestOK(d string) bool {
	b, err := base64.StdEncoding.Strict().DecodeString(d)
	return err == nil && len(b) == 32 && base64.StdEncoding.EncodeToString(b) == d
}

func validTag(t string) bool {
	if len(t) < 3 || len(t) > 256 || t[0] != '"' || t[len(t)-1] != '"' {
		return false
	}
	for _, r := range t[1 : len(t)-1] {
		if r < 33 || r > 126 || r == '"' {
			return false
		}
	}
	return true
}

func (r creation) valid() bool {
	if !identifier.MatchString(r.RequestID) || len(r.RequestID) > 128 || r.Key == "" || len(r.Key) > 1024 || strings.ContainsRune(r.Key, 0) {
		return false
	}
	for _, seg := range strings.Split(r.Key, "/") {
		if seg == "." || seg == ".." {
			return false
		}
	}
	if r.Operation == "download" {
		return r.Size == nil && r.SHA == "" && r.Version != "null" && ((r.Version != "" && r.ETag == "") || validTag(r.ETag))
	}
	if r.Size == nil || *r.Size < 0 || *r.Size > partSize*maxParts || !digestOK(r.SHA) || r.Version != "" {
		return false
	}
	if *r.Size == 0 && r.SHA != "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=" {
		return false
	}
	return (r.Operation == "create" && r.ETag == "") || (r.Operation == "replace" && validTag(r.ETag))
}

func (a *api) createTransfer(ctx context.Context, s transferScope, r creation) (any, problem) {
	if !s.allows(r.Operation, r.Version) {
		return nil, denied
	}
	j := a.journal
	input, err := json.Marshal(r)
	if err != nil {
		return nil, invalid
	}
	existing := func() (any, problem) {
		v, prior, err := j.find(ctx, s, r.RequestID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ""
		}
		if err != nil {
			return nil, internal
		}
		if !bytes.Equal(prior, input) || v.Target != s.endpoint.target {
			return nil, requestConflict
		}
		return j.view(ctx, v)
	}
	if v, p := existing(); v != nil || p != "" {
		return v, p
	}
	v := &job{Owner: s.owner, Space: s.space, Target: s.endpoint.target, Condition: r.ETag, Marker: rand.Text(),
		Info: session{ID: uuid.NewString(), Operation: r.Operation, Key: r.Key, PartSize: partSize, Revision: 1, State: "active", Expires: time.Now().UTC().Add(24 * time.Hour), Fingerprint: r.SHA, Version: r.Version}}
	if r.Operation == "download" {
		meta, issue := s.endpoint.reader.stat(ctx, r.Key, r.Version)
		if issue != "" {
			return nil, issue
		}
		if !validTag(meta.ETag) || (r.ETag != "" && r.ETag != meta.ETag) {
			return nil, changed
		}
		if meta.Size > partSize*maxParts {
			return nil, invalid
		}
		v.Info.Size, v.Info.ETag = meta.Size, meta.ETag
	} else {
		v.Info.Size = *r.Size
		if v.Info.Size > 0 {
			v.Info.State = "preparing"
		}
	}
	defer j.lock(v.Info.ID)()
	added, err := j.insert(ctx, v, r.RequestID, input)
	if err != nil {
		return nil, internal
	}
	if !added {
		result, p := existing()
		if result == nil && p == "" {
			return nil, internal
		}
		return result, p
	}
	if v.Info.State == "preparing" {
		upload, issue := s.endpoint.begin(ctx, v)
		if issue != "" {
			state := "verifying"
			if issue == denied {
				state = "failed"
			}
			if p := j.transition(ctx, v, state); p != "" {
				return nil, p
			}
			return nil, issue
		}
		v.UploadID = upload
		if p := j.transition(ctx, v, "active"); p != "" {
			return nil, p
		}
	}
	return v.Info, ""
}

func (j *journal) view(ctx context.Context, v *job) (any, problem) {
	if p := j.amount(ctx, v); p != "" {
		return nil, p
	}
	return v.Info, ""
}

type sessionPage struct {
	Sessions []session `json:"sessions"`
	Next     string    `json:"nextCursor,omitempty"`
}

func (j *journal) list(ctx context.Context, s transferScope, cursor string) (any, problem) {
	// UUID는 생성 순서와 무관하다. 외부에는 UUID만 노출하고 내부에서 삽입 순서를 조회한다.
	query := "SELECT " + jobColumns + " FROM sessions s WHERE owner=? AND space=? AND target=?"
	args := []any{s.owner, s.space, s.endpoint.target}
	if cursor != "" {
		if len(cursor) != 36 || uuid.Validate(cursor) != nil {
			return nil, invalid
		}
		var before int64
		err := j.db.QueryRowContext(ctx, "SELECT rowid FROM sessions WHERE id=? AND owner=? AND space=? AND target=?",
			cursor, s.owner, s.space, s.endpoint.target).Scan(&before)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, invalid
		}
		if err != nil {
			return nil, internal
		}
		query += " AND s.rowid < ?"
		args = append(args, before)
	}
	rows, err := j.db.QueryContext(ctx, query+" ORDER BY s.rowid DESC", args...)
	if err != nil {
		return nil, internal
	}
	defer rows.Close()
	var jobs []*job
	var out sessionPage
	for rows.Next() {
		v, _, err := scanJob(rows)
		if err != nil {
			return nil, internal
		}
		if !s.allows(v.Info.Operation, v.Info.Version) {
			continue
		}
		if len(jobs) == pageSize {
			out.Next = jobs[len(jobs)-1].Info.ID
			break
		}
		jobs = append(jobs, v)
	}
	if rows.Close() != nil || rows.Err() != nil {
		return nil, internal
	}
	for _, v := range jobs {
		if p := j.amount(ctx, v); p != "" {
			return nil, p
		}
		out.Sessions = append(out.Sessions, v.Info)
	}
	return out, ""
}

func (a *api) transfer(r *http.Request, user account, b binding, path string) (any, problem) {
	s := a.scope(user, b)
	if path == "capabilities" && r.Method == "GET" {
		return s.caps, ""
	}
	if s.endpoint == nil || (!s.caps.Create && !s.caps.Replace && !s.caps.Download) {
		return nil, denied
	}
	ctx, j := r.Context(), a.journal
	if path == "create" && r.Method == "POST" {
		var req creation
		if !decodeTransfer(r, &req) {
			return nil, invalid
		}
		if !req.valid() {
			return nil, invalid
		}
		if !strings.HasPrefix(req.Key, b.info.Root) {
			return nil, denied
		}
		return a.createTransfer(ctx, s, req)
	}
	if path == "list" && r.Method == "POST" {
		var req struct {
			Cursor string `json:"cursor"`
		}
		if !decodeTransfer(r, &req) {
			return nil, invalid
		}
		return j.list(ctx, s, req.Cursor)
	}
	id, action, hasAction := strings.Cut(path, "/")
	if len(id) != 36 || uuid.Validate(id) != nil || (!hasAction && r.Method != "GET") || (hasAction && (action == "" || r.Method != "POST")) {
		return nil, missing
	}
	defer j.lock(id)()
	v, err := j.get(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, missing
	}
	if err != nil {
		return nil, internal
	}
	if v.Owner != s.owner || v.Space != s.space || v.Target != s.endpoint.target || !strings.HasPrefix(v.Info.Key, b.info.Root) {
		return nil, missing
	}
	if !s.allows(v.Info.Operation, v.Info.Version) {
		return nil, denied
	}
	if !time.Now().Before(v.Info.Expires) && (v.Info.State == "active" || v.Info.State == "paused" || v.Info.State == "conflict") {
		if p := j.clean(ctx, v, s.endpoint, "expired"); p != "" {
			return nil, p
		}
	}
	switch action {
	case "":
		return j.view(ctx, v)
	case "parts/list":
		var req struct {
			After int32 `json:"after"`
		}
		if !decodeTransfer(r, &req) || req.After < 0 || req.After > maxParts {
			return nil, invalid
		}
		parts, err := j.parts(ctx, id, req.After, pageSize+1)
		if err != nil {
			return nil, internal
		}
		return map[string]any{"parts": parts[:min(len(parts), pageSize)], "more": len(parts) > pageSize}, ""
	case "sign":
		var req struct {
			Number   int32  `json:"number"`
			Checksum string `json:"checksum"`
		}
		if !decodeTransfer(r, &req) {
			return nil, invalid
		}
		if v.Info.State != "active" {
			return nil, stateConflict
		}
		size := v.Info.length(req.Number)
		if size == 0 {
			return nil, invalid
		}
		p := part{Number: req.Number, Size: size, Checksum: req.Checksum}
		if v.Info.Operation != "download" {
			if !digestOK(req.Checksum) || (v.Info.Size == size && req.Checksum != v.Info.Fingerprint) {
				return nil, invalid
			}
			if issue := j.bindPart(ctx, id, p); issue != "" {
				return nil, issue
			}
		} else if req.Checksum != "" {
			return nil, invalid
		}
		return s.endpoint.sign(ctx, v, p)
	case "parts/confirm":
		var p part
		if !decodeTransfer(r, &p) || p.Size <= 0 || p.Size != v.Info.length(p.Number) || !digestOK(p.Checksum) {
			return nil, invalid
		}
		if v.Info.State != "active" && v.Info.State != "paused" {
			return nil, stateConflict
		}
		if v.Info.Operation == "download" {
			if p.ETag != "" {
				return nil, invalid
			}
			if issue := j.bindPart(ctx, id, p); issue != "" {
				return nil, issue
			}
		} else if !validTag(p.ETag) {
			return nil, invalid
		}
		if issue := j.confirm(ctx, id, p); issue != "" {
			return nil, issue
		}
		return j.view(ctx, v)
	case "pause", "resume", "cancel", "complete":
		var req struct {
			Revision int64 `json:"revision"`
		}
		if !decodeTransfer(r, &req) || req.Revision < 1 {
			return nil, invalid
		}
		if issue := j.change(ctx, s.endpoint, v, action, req.Revision); issue != "" {
			return nil, issue
		}
		return j.view(ctx, v)
	default:
		return nil, missing
	}
}

func (s session) length(n int32) int64 {
	if n < 1 || n > maxParts {
		return 0
	}
	return max(0, min(s.PartSize, s.Size-int64(n-1)*s.PartSize))
}
