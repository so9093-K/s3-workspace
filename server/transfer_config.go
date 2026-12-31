package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json/v2"
	"errors"
)

func (a *api) configureTransfers(c connection, reader *s3Store) error {
	if c.Transfers == nil {
		return nil
	}
	rules := *c.Transfers
	if !identifier.MatchString(rules.Generation) || !(rules.Download || rules.Create || rules.Replace) {
		return errors.New("전송 연결 세대 또는 작업 설정 오류")
	}
	target, err := json.Marshal([]any{rules.Generation, c.Endpoint, c.Region, c.PathStyle, c.Bucket, *c.Root})
	if err != nil {
		return err
	}
	digest := sha256.Sum256(target)
	e := &endpoint{target: hex.EncodeToString(digest[:]), reader: reader, rules: rules}
	if rules.Create || rules.Replace {
		if rules.WriterProfile == "" || rules.WriterProfile == c.Profile {
			return errors.New("별도 쓰기 프로필 필요")
		}
		c.Profile = rules.WriterProfile
		e.writer, err = connect(c)
		if err != nil {
			return errors.New("쓰기 프로필을 불러올 수 없습니다")
		}
		readKey, readErr := reader.client.Options().Credentials.Retrieve(context.Background())
		writeKey, writeErr := e.writer.client.Options().Credentials.Retrieve(context.Background())
		if readErr != nil || writeErr != nil || readKey.AccessKeyID == writeKey.AccessKeyID {
			return errors.New("읽기와 쓰기에 서로 다른 저장소 키 필요")
		}
	}
	if a.endpoints == nil {
		a.endpoints = map[string]*endpoint{}
	}
	a.endpoints[c.ID] = e
	return nil
}
