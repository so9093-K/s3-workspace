// 로컬 워크스페이스 조회 서버.
package main

import (
	"context"
	"encoding/json/v2"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

type workspace struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Bucket string `json:"bucket"`
	Root   string `json:"rootPrefix"`
}

type connection struct {
	Transfers       *transferConfig `json:"transfers"`
	ID              string          `json:"id"`
	Name            string          `json:"name"`
	Bucket          string          `json:"bucket"`
	Root            *string         `json:"rootPrefix"`
	Endpoint        string          `json:"endpoint"`
	Region          string          `json:"region"`
	Profile         string          `json:"profile"`
	CredentialsFile string          `json:"credentialsFile"`
	PathStyle       bool            `json:"pathStyle"`
	Versions        bool            `json:"versions"`
}

type account struct {
	ID       string              `json:"id"`
	TokenEnv string              `json:"tokenEnv"`
	Grants   map[string][]string `json:"grants"`
}

type settings struct {
	TransferDB string       `json:"transferDB"`
	Workspaces []connection `json:"workspaces"`
	Users      []account    `json:"users"`
}

type binding struct {
	info     workspace
	versions bool
	store    storage
}

var identifier = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
var bearer = regexp.MustCompile(`^[A-Za-z0-9._~+/-]{32,}={0,2}$`)

func loadAPI(path string) (*api, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, errors.New("설정 파일을 읽을 수 없습니다")
	}
	var cfg settings
	if json.Unmarshal(data, &cfg, json.RejectUnknownMembers(true)) != nil || len(cfg.Workspaces) == 0 || len(cfg.Users) == 0 {
		return nil, errors.New("workspaces 및 users 설정을 확인하세요")
	}
	a := &api{bindings: make(map[string]binding), users: make(map[string]account), cursors: newCursors()}
	for i, c := range cfg.Workspaces {
		if !identifier.MatchString(c.ID) || a.bindings[c.ID].store != nil || strings.TrimSpace(c.Name) == "" ||
			c.Root == nil || !validPrefix(*c.Root) || c.Profile == "" || c.CredentialsFile == "" {
			return nil, fmt.Errorf("workspaces[%d] 식별자, 루트 또는 프로필 오류", i)
		}
		if !filepath.IsAbs(c.CredentialsFile) {
			c.CredentialsFile = filepath.Join(filepath.Dir(path), c.CredentialsFile)
		}
		store, err := connect(c)
		if err != nil {
			return nil, fmt.Errorf("workspaces[%d] 연결 설정 오류: %w", i, err)
		}
		if err := a.configureTransfers(c, store); err != nil {
			return nil, err
		}
		info := workspace{c.ID, c.Name, c.Bucket, *c.Root}
		a.bindings[c.ID] = binding{info, c.Versions, store}
		a.workspaces = append(a.workspaces, info)
	}
	ids := map[string]bool{}
	for i, u := range cfg.Users {
		token := os.Getenv(u.TokenEnv)
		if !identifier.MatchString(u.ID) || ids[u.ID] || !bearer.MatchString(token) || a.users[token].ID != "" || u.Grants == nil {
			return nil, fmt.Errorf("users[%d] 사용자, 권한 또는 토큰 오류", i)
		}
		for id, actions := range u.Grants {
			if a.bindings[id].store == nil || len(actions) == 0 || (slices.Contains(actions, "version") && !slices.Contains(actions, "stat")) {
				return nil, fmt.Errorf("users[%d] 워크스페이스 오류", i)
			}
			for _, op := range actions {
				if !slices.Contains([]string{"list", "stat", "version", "download", "create", "replace"}, op) {
					return nil, fmt.Errorf("users[%d] 권한 오류", i)
				}
			}
		}
		ids[u.ID] = true
		a.users[token] = u
	}
	if len(a.endpoints) > 0 {
		if cfg.TransferDB == "" {
			return nil, errors.New("transferDB 경로 필요")
		}
		if !filepath.IsAbs(cfg.TransferDB) {
			cfg.TransferDB = filepath.Join(filepath.Dir(path), cfg.TransferDB)
		}
		a.journal, err = openJournal(cfg.TransferDB, false)
		if err != nil {
			return nil, errors.New("기존 전송 DB를 열 수 없습니다")
		}
	}
	return a, nil
}

func run() error {
	path := flag.String("config", "workspace.json", "워크스페이스 설정 파일")
	port := flag.Int("port", 8080, "루프백 HTTP 포트")
	initDB := flag.String("init-transfer-db", "", "새 전송 DB를 생성하고 종료")
	flag.Parse()
	if *initDB != "" {
		j, err := openJournal(*initDB, true)
		if err != nil {
			return err
		}
		return j.db.Close()
	}
	a, err := loadAPI(*path)
	if err != nil {
		return err
	}
	if a.journal != nil {
		defer a.journal.db.Close()
	}
	listener, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", *port))
	if err != nil {
		return err
	}
	defer listener.Close()
	srv := &http.Server{Handler: a, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second,
		WriteTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16384}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if a.journal != nil {
		go a.maintain(ctx)
	}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(listener) }()
	fmt.Printf("http://%s\n", listener.Addr())
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return srv.Shutdown(drain)
	}
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
