// 경량 바이너리 암호화 프레이밍 v2와 클라이언트 키 캐시.
// v2는 [0x02][nonce 12B][ciphertext+tag 16B] 바이너리 프레임으로 오버헤드가 29바이트입니다.
// Go 표준 AES-GCM은 하드웨어 가속(AES-NI 등)을 사용합니다.
package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"sync"
	"time"
)

const v2ContentType = "application/vnd.sunset.encrypted"
const v2FrameVersion = 0x02

// v2Aad: 라우트와 클라이언트에 암호문을 묶어 다른 라우트/클라이언트로의 재사용을 막습니다.
func v2Aad(routeSlug, clientAppID string) []byte {
	return []byte(fmt.Sprintf("sunset-gateway/v2|%s|%s", routeSlug, clientAppID))
}

func v2ResponseAad(routeSlug, clientAppID string) []byte {
	return []byte(fmt.Sprintf("sunset-gateway/v2-response|%s|%s", routeSlug, clientAppID))
}

func encryptV2Frame(plaintext, key, aad []byte) ([]byte, error) {
	if len(key) != 32 {
		return nil, errors.New("암호화 키 길이가 올바르지 않습니다.")
	}
	gcm, err := aesGCM(key)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, 12)
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	frame := make([]byte, 0, 1+12+len(plaintext)+16)
	frame = append(frame, v2FrameVersion)
	frame = append(frame, nonce...)
	frame = gcm.Seal(frame, nonce, plaintext, aad)
	return frame, nil
}

func decryptV2Frame(frame, key, aad []byte) ([]byte, error) {
	if len(key) != 32 {
		return nil, errors.New("암호화 키 길이가 올바르지 않습니다.")
	}
	if len(frame) < 1+12+16 || frame[0] != v2FrameVersion {
		return nil, errors.New("v2 암호화 프레임 형식이 올바르지 않습니다.")
	}
	gcm, err := aesGCM(key)
	if err != nil {
		return nil, err
	}
	return gcm.Open(nil, frame[1:13], frame[13:], aad)
}

// keyFingerprint: sha256 hex 앞 16자.
func keyFingerprint(key []byte) string {
	sum := sha256.Sum256(key)
	return hex.EncodeToString(sum[:])[:16]
}

type keyCacheEntry struct {
	key       []byte
	expiresAt time.Time
}

// KeyCache: 클라이언트 암호화 키 복호화 결과 캐시(clientId+version, TTL 10분, 최대 1000 LRU).
type KeyCache struct {
	mu         sync.Mutex
	entries    map[string]keyCacheEntry
	order      []string
	ttl        time.Duration
	maxEntries int
	Hits       int64
	Misses     int64
}

func NewKeyCache() *KeyCache {
	return &KeyCache{
		entries:    map[string]keyCacheEntry{},
		ttl:        10 * time.Minute,
		maxEntries: 1000,
	}
}

func (c *KeyCache) cacheKey(client *ClientDoc) string {
	version := 0
	if client.EncryptionKeyVersion != nil {
		version = *client.EncryptionKeyVersion
	} else if client.EncryptionKeyEncrypted != nil {
		version = 1
	}
	return fmt.Sprintf("%s:%d", client.ID, version)
}

// Resolve는 클라이언트 키를 반환합니다. 키가 발급되지 않았으면 nil입니다.
func (c *KeyCache) Resolve(client *ClientDoc, jwtSecret string) ([]byte, error) {
	if client.EncryptionKeyEncrypted == nil {
		return nil, nil
	}
	cacheKey := c.cacheKey(client)
	c.mu.Lock()
	if entry, ok := c.entries[cacheKey]; ok && entry.expiresAt.After(time.Now()) {
		c.Hits++
		c.touchLocked(cacheKey)
		key := entry.key
		c.mu.Unlock()
		return key, nil
	}
	c.Misses++
	c.mu.Unlock()

	keyB64, err := decryptAtRestForClient(*client.EncryptionKeyEncrypted, jwtSecret, client.ID)
	if err != nil {
		return nil, err
	}
	key, err := base64.StdEncoding.DecodeString(keyB64)
	if err != nil {
		return nil, err
	}
	if len(key) != 32 {
		return nil, errors.New("암호화 키 길이가 올바르지 않습니다.")
	}
	if client.EncryptionKeyFingerprint != nil &&
		keyFingerprint(key) != *client.EncryptionKeyFingerprint {
		return nil, errors.New("암호화 키 지문이 일치하지 않습니다.")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.entries[cacheKey]; !exists {
		c.order = append(c.order, cacheKey)
	} else {
		c.touchLocked(cacheKey)
	}
	c.entries[cacheKey] = keyCacheEntry{key: key, expiresAt: time.Now().Add(c.ttl)}
	for len(c.entries) > c.maxEntries && len(c.order) > 0 {
		oldest := c.order[0]
		c.order = c.order[1:]
		delete(c.entries, oldest)
	}
	return key, nil
}

func (c *KeyCache) touchLocked(cacheKey string) {
	for i, key := range c.order {
		if key == cacheKey {
			c.order = append(c.order[:i], c.order[i+1:]...)
			break
		}
	}
	c.order = append(c.order, cacheKey)
}

func (c *KeyCache) InvalidateClient(clientID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	prefix := clientID + ":"
	kept := c.order[:0]
	for _, key := range c.order {
		if len(key) >= len(prefix) && key[:len(prefix)] == prefix {
			delete(c.entries, key)
		} else {
			kept = append(kept, key)
		}
	}
	c.order = kept
}

func (c *KeyCache) Size() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.entries)
}
