package main

import (
	"context"
	"encoding/base64"
	"time"
)

// seed: 멱등 시드. 기본 역할·설정, 최초 관리자(환경 변수), 데모 라우트·클라이언트.
func (a *App) seed(ctx context.Context) error {
	now := nowIso()

	existingRoles, err := listTyped[RoleDoc](ctx, a.Store, "roles")
	if err != nil {
		return err
	}
	roleByName := map[string]RoleDoc{}
	for _, role := range existingRoles {
		roleByName[role.Name] = role
	}
	for _, def := range systemRoles() {
		if _, exists := roleByName[def.Name]; !exists {
			role := RoleDoc{
				ID: newID(), Name: def.Name, Description: def.Description,
				Permissions: append([]string{}, def.Permissions...),
				System:      true, CreatedAt: now, UpdatedAt: now,
			}
			if err := putTyped(ctx, a.Store, "roles", role.ID, role); err != nil {
				return err
			}
			roleByName[def.Name] = role
		}
	}

	settings, err := getTyped[SettingsDoc](ctx, a.Store, "settings", "settings")
	if err != nil {
		return err
	}
	if settings == nil {
		if err := putTyped(ctx, a.Store, "settings", "settings", SettingsDoc{
			ID: "settings", Values: cloneSettings(settingDefaults), UpdatedAt: now,
		}); err != nil {
			return err
		}
	}

	if a.Config.AdminPassword != "" {
		users, err := listTyped[UserDoc](ctx, a.Store, "users")
		if err != nil {
			return err
		}
		exists := false
		for _, user := range users {
			if user.Username == a.Config.AdminUsername {
				exists = true
			}
		}
		if !exists {
			passwordHash, err := hashPassword(a.Config.AdminPassword)
			if err != nil {
				return err
			}
			var roleIDs []string
			if superAdmin, ok := roleByName["SUPER_ADMIN"]; ok {
				roleIDs = []string{superAdmin.ID}
			} else {
				roleIDs = []string{}
			}
			user := UserDoc{
				ID: newID(), Username: a.Config.AdminUsername, DisplayName: "관리자",
				PasswordHash: passwordHash, RoleIDs: roleIDs, Enabled: true,
				MustChangePassword: true, CreatedAt: now, UpdatedAt: now,
			}
			if err := putTyped(ctx, a.Store, "users", user.ID, user); err != nil {
				return err
			}
		}
	}

	if a.Config.SeedDemo {
		routes, err := listTyped[RouteDoc](ctx, a.Store, "routes")
		if err != nil {
			return err
		}
		hasSample := false
		for _, route := range routes {
			if route.Slug == "sample" {
				hasSample = true
			}
		}
		if !hasSample {
			route := RouteDoc{
				ID: newID(), Slug: "sample", Name: "샘플 서비스",
				Description:       "설치 직후 한 바퀴 흐름을 확인하는 샘플 업스트림",
				UpstreamURL:       a.Config.SampleServiceURL,
				UpstreamPath:      "",
				Methods:           []string{"GET", "POST", "PUT", "PATCH", "DELETE"},
				AuthRequired:      true,
				SessionRequired:   false,
				RequireEncryption: false,
				// 데모는 암호화 흐름 확인용이라 optional로 둡니다(신규 라우트 기본값은 off).
				EncryptionMode:     strPtr("optional"),
				CacheTTLSeconds:    intPtr(0),
				CompressResponse:   boolPtr(true),
				RateLimitPerMinute: 600,
				TimeoutMs:          10000,
				RetryCount:         1,
				StripPrefix:        true,
				Enabled:            true,
				Tags:               []string{"demo"},
				Headers:            map[string]string{},
				HealthPath:         "/health",
				LastHealthStatus:   "unknown",
				CreatedAt:          now,
				UpdatedAt:          now,
			}
			if err := putTyped(ctx, a.Store, "routes", route.ID, route); err != nil {
				return err
			}
		}

		clients, err := listTyped[ClientDoc](ctx, a.Store, "clients")
		if err != nil {
			return err
		}
		hasDemo := false
		for _, client := range clients {
			if client.AppID == "demo-web" {
				hasDemo = true
			}
		}
		if !hasDemo {
			demoClientID := newID()
			encrypted, err := encryptAtRestForClient(demoEncryptionKeyB64, a.Config.JWTSecret, demoClientID)
			if err != nil {
				return err
			}
			demoKey, _ := base64.StdEncoding.DecodeString(demoEncryptionKeyB64)
			client := ClientDoc{
				ID: demoClientID, Name: "데모 웹 클라이언트", AppID: "demo-web",
				Description:        "로컬 데모 전용 클라이언트(고정 데모 키 사용, 운영 금지)",
				Enabled:            true,
				AllowedRouteSlugs:  []string{"sample"},
				RateLimitPerMinute: 600,
				APIKeys: []APIKeyDoc{{
					ID: newID(), Prefix: demoAPIKey[:12], Hash: sha256Hex(demoAPIKey),
					CreatedAt: now,
				}},
				EncryptionKeyEncrypted:   &encrypted,
				EncryptionKeyVersion:     intPtr(1),
				EncryptionKeyFingerprint: strPtr(keyFingerprint(demoKey)),
				EncryptionKeyIssuedAt:    &now,
				CreatedAt:                now,
				UpdatedAt:                now,
			}
			if err := putTyped(ctx, a.Store, "clients", client.ID, client); err != nil {
				return err
			}
		}
	}

	// 로그 보관 기간 정리(시작 시 1회)
	retentionDays := a.Settings.Number(ctx, "log.retentionDays")
	if retentionDays > 0 {
		before := isoOf(time.Now().Add(-time.Duration(retentionDays * float64(24*time.Hour))))
		_, _ = a.Store.PruneRequestLogs(ctx, before)
	}
	return nil
}
