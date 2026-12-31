package main

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
)

func TestValidatePage(t *testing.T) {
	folder := func(key string) []types.CommonPrefix { return []types.CommonPrefix{{Prefix: &key}} }
	object := func(key string) []types.Object { return []types.Object{{Key: &key, Size: aws.Int64(0)}} }
	for name, out := range map[string]*s3.ListObjectsV2Output{
		"missing flag":  {},
		"missing token": {IsTruncated: aws.Bool(true)},
		"extra token":   {IsTruncated: aws.Bool(false), NextContinuationToken: aws.String("unexpected")},
		"outside":       {IsTruncated: aws.Bool(false), Contents: object("files-old/item")},
		"nested":        {IsTruncated: aws.Bool(false), Contents: object("files/a/b")},
		"self":          {IsTruncated: aws.Bool(false), CommonPrefixes: folder("files/")},
		"grandchild":    {IsTruncated: aws.Bool(false), CommonPrefixes: folder("files/a/b/")},
		"bad encoding":  {IsTruncated: aws.Bool(false), Contents: object("files/%zz"), EncodingType: types.EncodingTypeUrl},
		"overflow":      {IsTruncated: aws.Bool(false), CommonPrefixes: folder("files/a/"), Contents: object("files/a")},
	} {
		if rows, _, issue := parsePage(out, "files/", 1); issue != protocol || len(rows) != 0 {
			t.Errorf("잘못된 페이지 허용: %s", name)
		}
	}
	valid := &s3.ListObjectsV2Output{IsTruncated: aws.Bool(true), Contents: object("files%2Fa+%252F"), EncodingType: types.EncodingTypeUrl, NextContinuationToken: aws.String("%2F+")}
	rows, token, issue := parsePage(valid, "files/", 1)
	if issue != "" || token != "%2F+" || len(rows) != 1 || rows[0].Key != "files/a+%2F" {
		t.Fatal("키 또는 연속 토큰 손상")
	}
}

func TestHeadConditions(t *testing.T) {
	for _, tc := range []struct {
		status  int
		version string
		want    problem
	}{{200, "v1", ""}, {200, "v2", protocol}, {200, "", protocol}, {403, "", denied}, {404, "", missing}, {503, "", unavailable}} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "HEAD" || r.URL.Path != "/test-bucket/files/a" || r.URL.Query().Get("versionId") != "v1" {
				t.Error("지정 버전 요청 불일치")
			}
			w.Header().Set("Content-Length", "7")
			if tc.version != "" {
				w.Header().Set("x-amz-version-id", tc.version)
			}
			w.WriteHeader(tc.status)
		}))
		client := s3.New(s3.Options{BaseEndpoint: aws.String(server.URL), Region: "us-east-1", UsePathStyle: true,
			Credentials: credentials.NewStaticCredentialsProvider("fixture", "fixture", ""), RetryMaxAttempts: 1})
		store := s3Store{client, "test-bucket"}
		info, issue := store.stat(t.Context(), "files/a", "v1")
		server.Close()
		if issue != tc.want || (issue == "" && (info.Version != "v1" || info.Size != 7)) {
			t.Errorf("HTTP %d 버전 %q: got %q, want %q", tc.status, tc.version, issue, tc.want)
		}
	}
}
