package main

import (
	"crypto/rand"
	"sync"
	"time"
)

type scope struct {
	user, workspace, prefix string
	limit                   int
}

type cursor struct {
	scope   scope
	token   string
	parent  string
	expires time.Time
}

// 연결 설정은 프로세스 수명 동안 고정된다. 재기동하면 이전 커서를 모두 무효화한다.
type cursors struct {
	mu    sync.Mutex
	items map[string]cursor
	now   func() time.Time
}

func newCursors() *cursors { return &cursors{items: make(map[string]cursor), now: time.Now} }

func (c *cursors) get(id string, s scope) (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	it, ok := c.items[id]
	if !ok || it.scope != s || !c.now().Before(it.expires) {
		return "", false
	}
	return it.token, true
}

const (
	perUser      = 128
	totalCursors = 2048
	cursorTTL    = 5 * time.Minute
)

func (c *cursors) put(s scope, token, parent string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	// 같은 커서를 재시도할 수 있으므로 현재 순회 경로의 조상만 비교한다.
	for id := parent; id != ""; {
		prior, ok := c.items[id]
		if !ok {
			break
		}
		if prior.token == token {
			return ""
		}
		id = prior.parent
	}
	now := c.now()
	var oldest, own string
	count := 0
	for id, it := range c.items {
		if !now.Before(it.expires) {
			delete(c.items, id)
			continue
		}
		if oldest == "" || it.expires.Before(c.items[oldest].expires) {
			oldest = id
		}
		if it.scope.user == s.user {
			count++
			if own == "" || it.expires.Before(c.items[own].expires) {
				own = id
			}
		}
	}
	if count >= perUser {
		delete(c.items, own)
	} else if len(c.items) >= totalCursors {
		delete(c.items, oldest)
	}
	id := rand.Text()
	c.items[id] = cursor{s, token, parent, now.Add(cursorTTL)}
	return id
}
