package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go/logging"
)

type s3Store struct {
	client *s3.Client
	bucket string
}

var bucketName = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`)

func connect(c connection) (*s3Store, error) {
	endpoint, err := url.Parse(c.Endpoint)
	if err != nil || endpoint.Hostname() == "" || endpoint.User != nil || endpoint.RawQuery != "" ||
		endpoint.Fragment != "" || (endpoint.Path != "" && endpoint.Path != "/") ||
		!bucketName.MatchString(c.Bucket) || !identifier.MatchString(c.Region) {
		return nil, errors.New("엔드포인트, 버킷 또는 리전 형식 오류")
	}
	if endpoint.Scheme != "https" && !(endpoint.Scheme == "http" && net.ParseIP(endpoint.Hostname()).IsLoopback()) {
		return nil, errors.New("루프백 IP 외에는 HTTPS 필요")
	}
	// 지정한 파일의 정적 프로필만 읽는다. 호스트의 기본 계정으로 대체하지 않는다.
	profile, err := config.LoadSharedConfigProfile(context.Background(), c.Profile, func(o *config.LoadSharedConfigOptions) {
		o.ConfigFiles = []string{}
		o.CredentialsFiles = []string{c.CredentialsFile}
		o.Logger = logging.Nop{}
	})
	keys := profile.Credentials
	if err != nil || !keys.HasKeys() {
		return nil, errors.New("지정된 읽기 프로필을 불러올 수 없습니다")
	}
	client := s3.New(s3.Options{
		Region: c.Region, BaseEndpoint: &c.Endpoint, UsePathStyle: c.PathStyle,
		Credentials:      credentials.NewStaticCredentialsProvider(keys.AccessKeyID, keys.SecretAccessKey, keys.SessionToken),
		RetryMaxAttempts: 2, Logger: logging.Nop{},
		HTTPClient: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
	})
	return &s3Store{client, c.Bucket}, nil
}

func storageIssue(err error) problem {
	var response interface{ HTTPStatusCode() int }
	if errors.As(err, &response) {
		code := response.HTTPStatusCode()
		switch code {
		case 401, 403:
			return denied
		case 404:
			return missing
		case 408, 429, 500, 502, 503, 504:
			return unavailable
		}
		if code != 0 {
			return protocol
		}
	}
	return unavailable
}

func (s *s3Store) list(ctx context.Context, prefix string, limit int, token string) ([]entry, string, problem) {
	input := &s3.ListObjectsV2Input{Bucket: &s.bucket, Prefix: &prefix, Delimiter: aws.String("/"),
		MaxKeys: aws.Int32(int32(limit)), EncodingType: types.EncodingTypeUrl}
	if token != "" {
		input.ContinuationToken = &token
	}
	out, err := s.client.ListObjectsV2(ctx, input)
	if err != nil {
		return nil, "", storageIssue(err)
	}
	return parsePage(out, prefix, limit)
}

func parsePage(out *s3.ListObjectsV2Output, prefix string, limit int) ([]entry, string, problem) {
	next := aws.ToString(out.NextContinuationToken)
	count := len(out.CommonPrefixes) + len(out.Contents)
	if out.IsTruncated == nil || *out.IsTruncated != (next != "") || count > limit ||
		(out.EncodingType != "" && out.EncodingType != types.EncodingTypeUrl) {
		return nil, "", protocol
	}
	// URL 인코딩된 키에만 한 번 적용한다. +는 공백이 아니며 연속 토큰은 원문 그대로 보관한다.
	decode := func(raw *string) (string, bool) {
		value := aws.ToString(raw)
		if out.EncodingType == types.EncodingTypeUrl {
			decoded, err := url.PathUnescape(value)
			if err != nil {
				return "", false
			}
			value = decoded
		}
		return value, value != "" && utf8.ValidString(value) && strings.HasPrefix(value, prefix)
	}
	entries := make([]entry, 0, count)
	for _, folder := range out.CommonPrefixes {
		key, ok := decode(folder.Prefix)
		if !ok || key == prefix || !strings.HasSuffix(key, "/") || strings.Count(key[len(prefix):], "/") != 1 {
			return nil, "", protocol
		}
		entries = append(entries, entry{Kind: "folder", Prefix: key})
	}
	for _, obj := range out.Contents {
		key, ok := decode(obj.Key)
		if !ok || strings.Contains(key[len(prefix):], "/") || obj.Size == nil || *obj.Size < 0 {
			return nil, "", protocol
		}
		entries = append(entries, entry{Kind: "object", Key: key, Size: obj.Size, ETag: aws.ToString(obj.ETag), Modified: obj.LastModified})
	}
	return entries, next, ""
}

func (s *s3Store) stat(ctx context.Context, key, version string) (metadata, problem) {
	input := &s3.HeadObjectInput{Bucket: &s.bucket, Key: &key}
	if version != "" {
		input.VersionId = &version
	}
	out, err := s.client.HeadObject(ctx, input)
	if err != nil {
		return metadata{}, storageIssue(err)
	}
	got := aws.ToString(out.VersionId)
	if got == "null" {
		got = ""
	}
	if (version != "" && got != version) || out.ContentLength == nil || *out.ContentLength < 0 {
		return metadata{}, protocol
	}
	return metadata{Key: key, Size: *out.ContentLength, Version: got, ETag: aws.ToString(out.ETag),
		Modified: out.LastModified, ContentType: aws.ToString(out.ContentType)}, ""
}
