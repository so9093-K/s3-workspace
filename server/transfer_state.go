package main

import (
	"context"
	"time"
)

// DB와 저장소의 확인 기록이 다르면 해당 파트만 재전송한다.
func (j *journal) reconcile(ctx context.Context, e *endpoint, v *job, parts []part) problem {
	if v.Info.Operation == "download" || v.Info.Size == 0 {
		return ""
	}
	remote, issue := e.remoteParts(ctx, v)
	if issue != "" {
		return issue
	}
	for _, p := range parts {
		if remote[p.Number] != p {
			if _, err := j.db.ExecContext(ctx, "UPDATE parts SET confirmed=0,etag='' WHERE session=? AND number=?", v.Info.ID, p.Number); err != nil {
				return internal
			}
		}
	}
	return ""
}

// 빈 파일은 조건부 범위 요청이 없으므로 저장 위치를 열기 전에 원본을 다시 대조한다.
func (e *endpoint) checkDownload(ctx context.Context, v *job) problem {
	meta, issue := e.reader.stat(ctx, v.Info.Key, v.Info.Version)
	if issue != "" {
		return issue
	}
	if meta.Size != v.Info.Size || meta.ETag != v.Info.ETag {
		return changed
	}
	return ""
}

func (j *journal) change(ctx context.Context, e *endpoint, v *job, action string, revision int64) problem {
	state := v.Info.State
	if (action == "complete" && state == "completed") || (action == "cancel" && state == "cancelled") {
		return ""
	}
	if v.Info.Revision != revision {
		return revisionConflict
	}
	switch action {
	case "pause":
		if state != "active" {
			return stateConflict
		}
		return j.transition(ctx, v, "paused")
	case "resume":
		if state != "paused" && state != "active" {
			return stateConflict
		}
		if v.Info.Operation == "download" {
			if issue := e.checkDownload(ctx, v); issue != "" {
				return issue
			}
			return j.transition(ctx, v, "active")
		}
		parts, err := j.parts(ctx, v.Info.ID, 0, maxParts)
		if err != nil {
			return internal
		}
		if p := j.reconcile(ctx, e, v, parts); p != "" {
			return p
		}
		return j.transition(ctx, v, "active")
	case "cancel":
		if state != "active" && state != "paused" && state != "conflict" {
			return stateConflict
		}
		return j.clean(ctx, v, e, "cancelled")
	case "complete":
		if state != "active" {
			return stateConflict
		}
		parts, err := j.parts(ctx, v.Info.ID, 0, maxParts)
		if err != nil {
			return internal
		}
		if int64(len(parts)) != (v.Info.Size+v.Info.PartSize-1)/v.Info.PartSize {
			return partConflict
		}
		for i, p := range parts {
			if p.Number != int32(i+1) || v.Info.length(p.Number) != p.Size {
				return partConflict
			}
		}
		if v.Info.Operation == "download" {
			if v.Info.Size == 0 {
				if issue := e.checkDownload(ctx, v); issue != "" {
					return issue
				}
			}
			return j.transition(ctx, v, "completed")
		}
		if p := j.reconcile(ctx, e, v, parts); p != "" {
			return p
		}
		if p := j.amount(ctx, v); p != "" {
			return p
		}
		if v.Info.Confirmed != v.Info.Size {
			return partConflict
		}
		if v.Info.Size > 0 && v.Info.PartSize >= v.Info.Size && parts[0].Checksum != v.Info.Fingerprint {
			return partConflict
		}
		if p := j.transition(ctx, v, "completing"); p != "" {
			return p
		}
		result := e.finish(ctx, v, parts)
		if result == changed || result == denied {
			if p := j.transition(ctx, v, "conflict"); p != "" {
				return p
			}
			return result
		}
		return j.verify(ctx, e, v)
	}
	return invalid
}

func (j *journal) verify(ctx context.Context, e *endpoint, v *job) problem {
	parts, err := j.parts(ctx, v.Info.ID, 0, maxParts)
	if err != nil {
		return internal
	}
	if e.verify(ctx, v, resultChecksum(v, parts)) {
		return j.transition(ctx, v, "completed")
	}
	if v.Info.State == "verifying" {
		return ""
	}
	return j.transition(ctx, v, "verifying")
}

func (j *journal) clean(ctx context.Context, v *job, e *endpoint, final string) problem {
	if v.Info.State != "cleaning" {
		v.AfterCleanup = final
		if p := j.transition(ctx, v, "cleaning"); p != "" {
			return p
		}
	}
	if !e.abort(ctx, v) {
		return ""
	}
	return j.transition(ctx, v, v.AfterCleanup)
}

// 재시작 직후부터 소유권이 확정된 작업만 대조한다. DB에는 서명이나 자격 증명을 보관하지 않는다.
func (a *api) maintain(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		a.sweep(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (a *api) sweep(ctx context.Context) {
	j := a.journal
	rows, err := j.db.QueryContext(ctx, `SELECT id FROM sessions WHERE state IN ('preparing','completing','verifying','cleaning')
 OR (state IN ('active','paused','conflict') AND expires<=?)`, time.Now().Unix())
	if err != nil {
		return
	}
	var ids []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil && len(id) == 36 {
			ids = append(ids, id)
		}
	}
	rows.Close()
	for _, id := range ids {
		if ctx.Err() != nil {
			return
		}
		func() {
			defer j.lock(id)()
			sub, cancel := context.WithTimeout(ctx, 15*time.Second)
			defer cancel()
			v, err := j.get(sub, id)
			if err != nil {
				return
			}
			e := a.endpoints[v.Space]
			if e == nil || e.target != v.Target || (v.Info.Operation != "download" && e.writer == nil) {
				return
			}
			switch v.Info.State {
			case "preparing":
				j.transition(sub, v, "verifying")
			case "completing", "verifying":
				if v.UploadID != "" || v.Info.Size == 0 {
					j.verify(sub, e, v)
				}
			case "cleaning":
				j.clean(sub, v, e, v.AfterCleanup)
			case "active", "paused", "conflict":
				if !v.Info.Expires.After(time.Now()) {
					j.clean(sub, v, e, "expired")
				}
			}
		}()
	}
}
