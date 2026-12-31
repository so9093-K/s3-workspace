package main

import (
	"context"
	"crypto/rand"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"io"
	"mime"
	"net/http"
	"slices"
	"strings"
	"time"
)

type api struct {
	journal    *journal
	endpoints  map[string]*endpoint
	workspaces []workspace
	bindings   map[string]binding
	users      map[string]account
	cursors    *cursors
}

type entry struct {
	Kind     string     `json:"kind"`
	Prefix   string     `json:"prefix,omitempty"`
	Key      string     `json:"key,omitempty"`
	Size     *int64     `json:"size,omitzero"`
	ETag     string     `json:"etag,omitempty"`
	Modified *time.Time `json:"lastModified,omitzero"`
}

type page struct {
	Prefix  string  `json:"prefix"`
	Entries []entry `json:"entries"`
	Next    string  `json:"nextCursor,omitempty"`
}

type metadata struct {
	Key         string     `json:"key"`
	Size        int64      `json:"size"`
	ETag        string     `json:"etag,omitempty"`
	Modified    *time.Time `json:"lastModified,omitzero"`
	ContentType string     `json:"contentType,omitempty"`
	Version     string     `json:"versionId,omitempty"`
}

type storage interface {
	list(ctx context.Context, prefix string, limit int, token string) ([]entry, string, problem)
	stat(ctx context.Context, key, version string) (metadata, problem)
}

type problem string

const (
	invalid         problem = "INVALID_REQUEST"
	unauthenticated problem = "UNAUTHENTICATED"
	denied          problem = "ACCESS_DENIED"
	missing         problem = "NOT_FOUND"
	stale           problem = "CURSOR_INVALID"
	unsupported     problem = "VERSION_UNSUPPORTED"
	protocol        problem = "STORAGE_PROTOCOL_ERROR"
	unavailable     problem = "STORAGE_UNAVAILABLE"
	internal        problem = "INTERNAL_ERROR"
)

var status = map[problem]int{
	requestConflict: 409, revisionConflict: 409, stateConflict: 409, partConflict: 409, changed: 412,
	invalid: 400, unauthenticated: 401, denied: 403, missing: 404, stale: 409, unsupported: 409,
	protocol: 502, unavailable: 503, internal: 500,
}

func (a *api) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	id := rand.Text()
	w.Header().Set("X-Request-Id", id)
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	result, issue := a.dispatch(r.WithContext(ctx))
	body, err := json.Marshal(result)
	if err != nil {
		issue = internal
	}
	if issue != "" {
		if issue == unauthenticated {
			w.Header().Set("WWW-Authenticate", "Bearer")
		}
		body, _ = json.Marshal(map[string]string{"code": string(issue), "requestId": id})
		w.WriteHeader(status[issue])
	} else if v, ok := result.(session); ok && (v.State == "cleaning" || v.State == "verifying" || v.State == "completing" || v.State == "preparing") {
		w.WriteHeader(http.StatusAccepted)
	}
	_, _ = w.Write(body)
}

func (a *api) dispatch(r *http.Request) (any, problem) {
	scheme, token, _ := strings.Cut(r.Header.Get("Authorization"), " ")
	user, ok := a.users[token]
	if len(r.Header.Values("Authorization")) != 1 || !strings.EqualFold(scheme, "Bearer") || !ok {
		return nil, unauthenticated
	}
	const base = "/v1/workspaces"
	if r.Method == "GET" && r.URL.Path == base {
		var visible []workspace
		for _, w := range a.workspaces {
			if len(user.Grants[w.ID]) > 0 {
				visible = append(visible, w)
			}
		}
		return map[string][]workspace{"workspaces": visible}, ""
	}
	rest, ok := strings.CutPrefix(r.URL.Path, base+"/")
	id, action, _ := strings.Cut(rest, "/")
	b, found := a.bindings[id]
	grants := user.Grants[id]
	if !ok || !found || len(grants) == 0 {
		return nil, missing
	}
	if path, ok := strings.CutPrefix(action, "transfers/"); ok {
		return a.transfer(r, user, b, path)
	}
	if r.Method != "POST" {
		return nil, missing
	}
	switch action {
	case "entries/list":
		if !slices.Contains(grants, "list") {
			return nil, denied
		}
		return a.browse(r, user.ID, b)
	case "objects/stat":
		if !slices.Contains(grants, "stat") {
			return nil, denied
		}
		return detail(r, grants, b)
	default:
		return nil, missing
	}
}

// null과 필드 생략은 구분한다. 중복 이름, 잘못된 유니코드와 미등록 필드도 거절한다.
func decode(r *http.Request, out any) bool {
	return decodeBody(r, out, false)
}

func decodeTransfer(r *http.Request, out any) bool {
	return decodeBody(r, out, true)
}

func decodeBody(r *http.Request, out any, rejectEmpty bool) bool {
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		return false
	}
	const maxBody = 16 << 10
	data, err := io.ReadAll(io.LimitReader(r.Body, maxBody+1))
	if err != nil || len(data) > maxBody {
		return false
	}
	var fields map[string]jsontext.Value
	if json.Unmarshal(data, &fields) != nil || fields == nil {
		return false
	}
	for _, raw := range fields {
		if raw.Kind() == 'n' || (rejectEmpty && string(raw) == `""`) {
			return false
		}
	}
	return json.Unmarshal(data, out, json.RejectUnknownMembers(true)) == nil
}

func validPrefix(p string) bool { return p == "" || strings.HasSuffix(p, "/") }

func (a *api) browse(r *http.Request, user string, b binding) (any, problem) {
	req := struct {
		Prefix string  `json:"prefix"`
		Limit  int     `json:"limit"`
		Cursor *string `json:"cursor"`
	}{Prefix: b.info.Root, Limit: 100}
	if !decode(r, &req) || !validPrefix(req.Prefix) || req.Limit < 1 || req.Limit > 1000 {
		return nil, invalid
	}
	if !strings.HasPrefix(req.Prefix, b.info.Root) {
		return nil, denied
	}
	s := scope{user, b.info.ID, req.Prefix, req.Limit}
	var token, parent string
	if req.Cursor != nil {
		if *req.Cursor == "" {
			return nil, invalid
		}
		var ok bool
		parent = *req.Cursor
		token, ok = a.cursors.get(parent, s)
		if !ok {
			return nil, stale
		}
	}
	entries, next, issue := b.store.list(r.Context(), req.Prefix, req.Limit, token)
	if issue != "" {
		return nil, issue
	}
	result := page{Prefix: req.Prefix, Entries: entries}
	if next != "" {
		if next == token {
			return nil, protocol
		}
		result.Next = a.cursors.put(s, next, parent)
		if result.Next == "" {
			return nil, protocol
		}
	}
	return result, ""
}

func detail(r *http.Request, grants []string, b binding) (any, problem) {
	var req struct {
		Key     string  `json:"key"`
		Version *string `json:"versionId"`
	}
	if !decode(r, &req) || req.Key == "" {
		return nil, invalid
	}
	if !strings.HasPrefix(req.Key, b.info.Root) {
		return nil, denied
	}
	version := ""
	if req.Version != nil {
		version = *req.Version
		if version == "" || version == "null" {
			return nil, invalid
		}
		if !slices.Contains(grants, "version") {
			return nil, denied
		}
		if !b.versions {
			return nil, unsupported
		}
	}
	return b.store.stat(r.Context(), req.Key, version)
}
