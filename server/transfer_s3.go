package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
)

// 생성·완료 응답을 잃어버린 경우 재호출보다 원격 결과 확인이 우선한다.
func once(o *s3.Options) { o.Retryer = aws.NopRetryer{}; o.RetryMaxAttempts = 1 }

func (e *endpoint) begin(ctx context.Context, v *job) (string, problem) {
	out, err := e.writer.client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{
		Bucket: &e.writer.bucket, Key: &v.Info.Key, ChecksumAlgorithm: types.ChecksumAlgorithmSha256,
		Metadata: map[string]string{"transfer-id": v.Marker},
	}, once)
	if err != nil {
		return "", storageIssue(err)
	}
	if aws.ToString(out.UploadId) == "" {
		return "", protocol
	}
	return *out.UploadId, ""
}

type ticket struct {
	URL     string            `json:"url"`
	Method  string            `json:"method"`
	Headers map[string]string `json:"headers"`
	Expires time.Time         `json:"expiresAt"`
}

func (e *endpoint) sign(ctx context.Context, v *job, p part) (any, problem) {
	ttl := min(5*time.Minute, time.Until(v.Info.Expires)).Truncate(time.Second)
	if ttl < time.Second {
		return nil, stateConflict
	}
	options := func(o *s3.PresignOptions) { o.Expires = ttl }
	t := ticket{Expires: time.Now().UTC().Add(ttl), Headers: map[string]string{}}
	var headers http.Header
	if v.Info.Operation == "download" {
		start := int64(p.Number-1) * v.Info.PartSize
		interval := fmt.Sprintf("bytes=%d-%d", start, start+p.Size-1)
		req := &s3.GetObjectInput{Bucket: &e.reader.bucket, Key: &v.Info.Key, Range: &interval, IfMatch: &v.Info.ETag}
		if v.Info.Version != "" {
			req.VersionId = &v.Info.Version
		}
		r, err := s3.NewPresignClient(e.reader.client).PresignGetObject(ctx, req, options)
		if err != nil {
			return nil, unavailable
		}
		t.URL, t.Method, headers = r.URL, r.Method, r.SignedHeader
		if headers.Get("Range") != interval || headers.Get("If-Match") != v.Info.ETag {
			return nil, protocol
		}
	} else {
		req := &s3.UploadPartInput{Bucket: &e.writer.bucket, Key: &v.Info.Key, UploadId: &v.UploadID, PartNumber: &p.Number, ContentLength: &p.Size, ChecksumSHA256: &p.Checksum}
		r, err := s3.NewPresignClient(e.writer.client).PresignUploadPart(ctx, req, options)
		if err != nil {
			return nil, unavailable
		}
		t.URL, t.Method, headers = r.URL, r.Method, r.SignedHeader
		if headers.Get("Content-Length") != strconv.FormatInt(p.Size, 10) || headers.Get("X-Amz-Checksum-Sha256") != p.Checksum {
			return nil, protocol
		}
	}
	for key, values := range headers {
		switch http.CanonicalHeaderKey(key) {
		case "Host", "Content-Length":
			continue
		case "Range", "If-Match", "X-Amz-Checksum-Sha256":
			if len(values) != 1 {
				return nil, protocol
			}
			t.Headers[key] = values[0]
		default:
			return nil, protocol
		}
	}
	u, err := url.Parse(t.URL)
	if err != nil || u.Host == "" || u.User != nil {
		return nil, protocol
	}
	return t, ""
}

func (e *endpoint) remoteParts(ctx context.Context, v *job) (map[int32]part, problem) {
	in := &s3.ListPartsInput{Bucket: &e.writer.bucket, Key: &v.Info.Key, UploadId: &v.UploadID}
	parts := make(map[int32]part)
	var prior int
	for {
		out, err := e.writer.client.ListParts(ctx, in)
		if err != nil {
			return nil, storageIssue(err)
		}
		if out.IsTruncated == nil {
			return nil, protocol
		}
		for _, item := range out.Parts {
			num := aws.ToInt32(item.PartNumber)
			if _, found := parts[num]; found || num < 1 || num > maxParts {
				return nil, protocol
			}
			parts[num] = part{num, aws.ToInt64(item.Size), aws.ToString(item.ChecksumSHA256), aws.ToString(item.ETag)}
		}
		if !*out.IsTruncated {
			return parts, ""
		}
		next, err := strconv.Atoi(aws.ToString(out.NextPartNumberMarker))
		if err != nil || next <= prior || next > maxParts {
			return nil, protocol
		}
		prior = next
		in.PartNumberMarker = out.NextPartNumberMarker
	}
}

func (e *endpoint) finish(ctx context.Context, v *job, parts []part) problem {
	var create, replace *string
	if v.Info.Operation == "create" {
		create = aws.String("*")
	} else {
		replace = &v.Condition
	}
	var err error
	if v.Info.Size == 0 {
		_, err = e.writer.client.PutObject(ctx, &s3.PutObjectInput{Bucket: &e.writer.bucket, Key: &v.Info.Key,
			IfNoneMatch: create, IfMatch: replace, ContentLength: aws.Int64(0), ChecksumSHA256: &v.Info.Fingerprint,
			Metadata: map[string]string{"transfer-id": v.Marker}}, once)
	} else {
		confirmed := make([]types.CompletedPart, 0, len(parts))
		for _, p := range parts {
			confirmed = append(confirmed, types.CompletedPart{PartNumber: &p.Number, ETag: &p.ETag, ChecksumSHA256: &p.Checksum})
		}
		_, err = e.writer.client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{
			Bucket: &e.writer.bucket, Key: &v.Info.Key, UploadId: &v.UploadID, IfNoneMatch: create, IfMatch: replace,
			MultipartUpload: &types.CompletedMultipartUpload{Parts: confirmed}}, once)
	}
	if err == nil {
		return ""
	}
	var response interface{ HTTPStatusCode() int }
	if errors.As(err, &response) && (response.HTTPStatusCode() == 409 || response.HTTPStatusCode() == 412) {
		return changed
	}
	return storageIssue(err)
}

// 멀티파트 결과는 파트별 이진 해시를 순서대로 결합한 체크섬이다.
// 원본 파일의 지문은 빈 PUT에서만 저장소의 전체 체크섬과 직접 비교할 수 있다.
func resultChecksum(v *job, parts []part) string {
	if v.Info.Size == 0 {
		return v.Info.Fingerprint
	}
	if int64(len(parts)) != 1+(v.Info.Size-1)/v.Info.PartSize {
		return ""
	}
	sum := sha256.New()
	for i, p := range parts {
		if p.Number != int32(i+1) || v.Info.length(p.Number) != p.Size || !digestOK(p.Checksum) {
			return ""
		}
		raw, _ := base64.StdEncoding.DecodeString(p.Checksum)
		sum.Write(raw)
	}
	return base64.StdEncoding.EncodeToString(sum.Sum(nil)) + "-" + strconv.Itoa(len(parts))
}

func (e *endpoint) verify(ctx context.Context, v *job, expected string) bool {
	out, err := e.writer.client.HeadObject(ctx, &s3.HeadObjectInput{Bucket: &e.writer.bucket, Key: &v.Info.Key, ChecksumMode: types.ChecksumModeEnabled})
	if err != nil || expected == "" || aws.ToString(out.ChecksumSHA256) != expected || out.ContentLength == nil || *out.ContentLength != v.Info.Size || out.Metadata["transfer-id"] != v.Marker ||
		!validTag(aws.ToString(out.ETag)) {
		return false
	}
	v.Info.ETag = aws.ToString(out.ETag)
	if version := aws.ToString(out.VersionId); version != "null" {
		v.Info.Version = version
	}
	return true
}

func (e *endpoint) abort(ctx context.Context, v *job) bool {
	if v.UploadID == "" {
		return true
	}
	_, err := e.writer.client.AbortMultipartUpload(ctx, &s3.AbortMultipartUploadInput{Bucket: &e.writer.bucket, Key: &v.Info.Key, UploadId: &v.UploadID})
	if err != nil && storageIssue(err) != missing {
		return false
	}
	_, issue := e.remoteParts(ctx, v)
	return issue == missing
}
