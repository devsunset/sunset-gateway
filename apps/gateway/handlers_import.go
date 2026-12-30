package main

import (
	"encoding/json"
	"fmt"
	"net/http"
)

// handleAdminImport: 비밀값은 가져오지 않으며 기존 클라이언트의 키는 건드리지 않습니다.
func (a *App) handleAdminImport(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
	body, err := a.readAdminBody(r)
	if err != nil {
		return err
	}
	if version, exists := body["version"]; exists && version != nil {
		if _, isNumber := normalizeJSONNumbers(version).(float64); !isNumber {
			return validationError("version", "숫자여야 합니다")
		}
	}
	ctx := r.Context()
	// 섹션별 관리 권한이 있어야 가져올 수 있습니다(settings:manage만으로
	// 역할·라우트·클라이언트를 탈취하는 우회 차단).
	for section, permission := range map[string]string{
		"roles": "roles:manage", "routes": "routes:manage", "clients": "clients:manage",
	} {
		if body[section] != nil && !contains(rc.AuthUser.Permissions, permission) {
			return forbiddenError("가져오기에 필요한 권한이 없습니다: "+permission, "")
		}
	}
	counts := map[string]int{"settings": 0, "routes": 0, "roles": 0, "clients": 0}

	if rawSettings, ok := body["settings"].(map[string]any); ok {
		patch := map[string]any{}
		for key, value := range normalizeJSONNumbers(rawSettings).(map[string]any) {
			if isSettingKey(key) {
				patch[key] = value
			}
		}
		if err := validateSettingValues(patch); err != nil {
			return err
		}
		if len(patch) > 0 {
			if _, err := a.Settings.Update(ctx, patch); err != nil {
				return err
			}
			counts["settings"] = len(patch)
		}
	} else if body["settings"] != nil {
		return validationError("settings", "객체여야 합니다")
	}

	if rawRoles, ok := body["roles"].([]any); ok {
		if len(rawRoles) > 200 {
			return validationError("roles", "최대 200개까지 허용합니다")
		}
		existing, err := listTyped[RoleDoc](ctx, a.Store, "roles")
		if err != nil {
			return err
		}
		for _, rawItem := range rawRoles {
			raw, ok := rawItem.(map[string]any)
			if !ok {
				return validationError("roles", "객체 배열이어야 합니다")
			}
			name, _ := raw["name"].(string)
			if !roleNameRe.MatchString(name) {
				continue
			}
			var permissionList []string
			if list, ok := raw["permissions"].([]any); ok {
				for _, item := range list {
					if code, ok := item.(string); ok && isPermissionCode(code) {
						permissionList = append(permissionList, code)
					}
				}
			}
			if permissionList == nil {
				permissionList = []string{}
			}
			if !actorCanGrant(rc, permissionList) {
				return forbiddenError("자신이 보유하지 않은 권한은 역할에 부여할 수 없습니다.", "")
			}
			var found *RoleDoc
			for i := range existing {
				if existing[i].Name == name {
					found = &existing[i]
				}
			}
			now := nowIso()
			role := RoleDoc{
				Name: name, Permissions: permissionList, UpdatedAt: now,
			}
			if found != nil {
				role.ID = found.ID
				role.System = found.System
				role.CreatedAt = found.CreatedAt
				role.Description = found.Description
			} else {
				role.ID = newID()
				role.CreatedAt = now
			}
			if description, ok := raw["description"].(string); ok {
				role.Description = description
			} else if raw["description"] != nil {
				role.Description = stringify(normalizeJSONNumbers(raw["description"]))
			}
			if name == "SUPER_ADMIN" {
				role.Permissions = allPermissions()
			}
			if err := putTyped(ctx, a.Store, "roles", role.ID, role); err != nil {
				return err
			}
			counts["roles"]++
		}
	} else if body["roles"] != nil {
		return validationError("roles", "배열이어야 합니다")
	}

	if rawRoutes, ok := body["routes"].([]any); ok {
		if len(rawRoutes) > 1000 {
			return validationError("routes", "최대 1000개까지 허용합니다")
		}
		existing, err := listTyped[RouteDoc](ctx, a.Store, "routes")
		if err != nil {
			return err
		}
		allowPrivate := a.Settings.Boolean(ctx, "gateway.allowPrivateUpstream")
		for _, rawItem := range rawRoutes {
			raw, ok := rawItem.(map[string]any)
			if !ok {
				return validationError("routes", "객체 배열이어야 합니다")
			}
			slug, _ := raw["slug"].(string)
			if !slugRe.MatchString(slug) {
				continue
			}
			var found *RouteDoc
			for i := range existing {
				if existing[i].Slug == slug {
					found = &existing[i]
				}
			}
			// 기존 문서 위에 가져온 값을 덮습니다(Node판 candidate 구성과 동일).
			merged := map[string]any{}
			if found != nil {
				merged = toMap(*found)
			}
			for key, value := range raw {
				merged[key] = normalizeJSONNumbers(value)
			}
			now := nowIso()
			if found != nil {
				merged["id"] = found.ID
				merged["createdAt"] = found.CreatedAt
			} else {
				merged["id"] = newID()
				merged["createdAt"] = now
			}
			merged["slug"] = slug
			merged["updatedAt"] = now
			headers := map[string]string{}
			if rawHeaders, ok := merged["headers"].(map[string]any); ok {
				for key, value := range rawHeaders {
					if text, ok := value.(string); ok {
						headers[key] = text
					} else {
						headers[key] = stringify(value)
					}
				}
			}
			if err := validateCustomHeaders(headers); err != nil {
				return badRequestError(
					fmt.Sprintf("라우트 %s: %s", slug, err.Error()), "HEADER_FORBIDDEN")
			}
			merged["headers"] = headers

			mergedRaw, err := marshalNoEscape(merged)
			if err != nil {
				return err
			}
			var candidate RouteDoc
			if err := json.Unmarshal(mergedRaw, &candidate); err != nil {
				continue
			}
			if candidate.Name == "" || candidate.UpstreamURL == "" {
				continue
			}
			if len(candidate.Methods) == 0 {
				candidate.Methods = []string{"GET", "POST", "PUT", "PATCH", "DELETE"}
			}
			if candidate.Tags == nil {
				candidate.Tags = []string{}
			}
			// 누락 필드 기본값: 원본 map에 키가 없을 때만 채웁니다.
			if _, ok := merged["healthPath"]; !ok {
				candidate.HealthPath = "/health"
			}
			if _, ok := merged["authRequired"]; !ok {
				candidate.AuthRequired = true
			}
			if _, ok := merged["rateLimitPerMinute"]; !ok {
				candidate.RateLimitPerMinute = 600
			}
			if _, ok := merged["timeoutMs"]; !ok {
				candidate.TimeoutMs = 10000
			}
			if _, ok := merged["stripPrefix"]; !ok {
				candidate.StripPrefix = true
			}
			if _, ok := merged["enabled"]; !ok {
				candidate.Enabled = true
			}
			if candidate.CacheTTLSeconds == nil {
				candidate.CacheTTLSeconds = intPtr(0)
			}
			if candidate.CompressResponse == nil {
				candidate.CompressResponse = boolPtr(true)
			}
			if found != nil {
				candidate.LastHealthStatus = found.LastHealthStatus
				candidate.LastHealthAt = found.LastHealthAt
			} else if candidate.LastHealthStatus == "" {
				candidate.LastHealthStatus = "unknown"
			}
			mode := normalizeEncryptionMode(&candidate)
			candidate.EncryptionMode = &mode
			candidate.RequireEncryption = mode == "required"
			if len([]rune(candidate.Name)) > 120 || len([]rune(candidate.Description)) > 500 ||
				!validateUpstreamPath(candidate.UpstreamPath) ||
				!validateUpstreamPath(candidate.HealthPath) ||
				len(candidate.Tags) > 20 || len(candidate.Upstreams) > 20 ||
				candidate.RateLimitPerMinute < 0 || candidate.RateLimitPerMinute > 1000000 ||
				candidate.TimeoutMs < 100 || candidate.TimeoutMs > 300000 ||
				candidate.RetryCount < 0 || candidate.RetryCount > 5 ||
				(candidate.CacheTTLSeconds != nil &&
					(*candidate.CacheTTLSeconds < 0 || *candidate.CacheTTLSeconds > 86400)) {
				return badRequestError(
					fmt.Sprintf("라우트 %s의 값이 허용 범위를 벗어났습니다.", slug), "VALIDATION_ERROR")
			}
			for _, method := range candidate.Methods {
				if !contains([]string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}, method) {
					return badRequestError(
						fmt.Sprintf("라우트 %s의 메서드가 올바르지 않습니다.", slug), "VALIDATION_ERROR")
				}
			}
			for _, upstream := range candidate.Upstreams {
				if upstream.Weight < 0 || upstream.Weight > 1000 {
					return badRequestError(
						fmt.Sprintf("라우트 %s의 업스트림 가중치가 올바르지 않습니다.", slug), "VALIDATION_ERROR")
				}
			}
			if _, err := validateUpstreamURLResolved(ctx, candidate.UpstreamURL, allowPrivate); err != nil {
				return badRequestError(fmt.Sprintf("라우트 %s: %s", slug, err.Error()), "UPSTREAM_INVALID")
			}
			for _, upstream := range candidate.Upstreams {
				if _, err := validateUpstreamURLResolved(ctx, upstream.URL, allowPrivate); err != nil {
					return badRequestError(fmt.Sprintf("라우트 %s: %s", slug, err.Error()), "UPSTREAM_INVALID")
				}
			}
			if err := putTyped(ctx, a.Store, "routes", candidate.ID, candidate); err != nil {
				return err
			}
			counts["routes"]++
		}
	} else if body["routes"] != nil {
		return validationError("routes", "배열이어야 합니다")
	}

	if rawClients, ok := body["clients"].([]any); ok {
		if len(rawClients) > 1000 {
			return validationError("clients", "최대 1000개까지 허용합니다")
		}
		existing, err := listTyped[ClientDoc](ctx, a.Store, "clients")
		if err != nil {
			return err
		}
		for _, rawItem := range rawClients {
			raw, ok := rawItem.(map[string]any)
			if !ok {
				return validationError("clients", "객체 배열이어야 합니다")
			}
			appID, _ := raw["appId"].(string)
			if !appIDRe.MatchString(appID) {
				continue
			}
			var found *ClientDoc
			for i := range existing {
				if existing[i].AppID == appID {
					found = &existing[i]
				}
			}
			now := nowIso()
			client := ClientDoc{
				AppID: appID, Name: appID, Enabled: true,
				AllowedRouteSlugs: []string{}, RateLimitPerMinute: 600,
				APIKeys: []APIKeyDoc{}, EncryptionKeyVersion: intPtr(0),
				CreatedAt: now, UpdatedAt: now,
			}
			if found != nil {
				client.ID = found.ID
				client.Name = found.Name
				client.Description = found.Description
				client.Enabled = found.Enabled
				client.AllowedRouteSlugs = found.AllowedRouteSlugs
				client.RateLimitPerMinute = found.RateLimitPerMinute
				// 키는 내보내기 대상이 아니므로 기존 키를 유지합니다.
				client.APIKeys = found.APIKeys
				client.EncryptionKeyEncrypted = found.EncryptionKeyEncrypted
				client.EncryptionKeyVersion = found.EncryptionKeyVersion
				if client.EncryptionKeyVersion == nil {
					client.EncryptionKeyVersion = intPtr(0)
				}
				client.EncryptionKeyFingerprint = found.EncryptionKeyFingerprint
				client.EncryptionKeyIssuedAt = found.EncryptionKeyIssuedAt
				client.CreatedAt = found.CreatedAt
			} else {
				client.ID = newID()
			}
			if name, ok := raw["name"].(string); ok {
				client.Name = name
			} else if raw["name"] != nil {
				client.Name = stringify(normalizeJSONNumbers(raw["name"]))
			}
			if description, ok := raw["description"].(string); ok {
				client.Description = description
			} else if raw["description"] != nil {
				client.Description = stringify(normalizeJSONNumbers(raw["description"]))
			}
			if enabled, ok := raw["enabled"].(bool); ok {
				client.Enabled = enabled
			}
			if list, ok := raw["allowedRouteSlugs"].([]any); ok {
				slugs := make([]string, 0, len(list))
				for _, item := range list {
					slugs = append(slugs, stringify(normalizeJSONNumbers(item)))
				}
				client.AllowedRouteSlugs = slugs
			}
			if rate, ok := normalizeJSONNumbers(raw["rateLimitPerMinute"]).(float64); ok {
				client.RateLimitPerMinute = int(rate)
			}
			if len([]rune(client.Name)) > 120 || len([]rune(client.Description)) > 500 ||
				len(client.AllowedRouteSlugs) > 100 ||
				client.RateLimitPerMinute < 0 || client.RateLimitPerMinute > 1000000 {
				return validationError("clients", "값이 허용 범위를 벗어났습니다")
			}
			for _, slug := range client.AllowedRouteSlugs {
				if !slugRe.MatchString(slug) {
					return validationError("clients.allowedRouteSlugs", "형식이 올바르지 않습니다")
				}
			}
			if err := putTyped(ctx, a.Store, "clients", client.ID, client); err != nil {
				return err
			}
			counts["clients"]++
		}
	} else if body["clients"] != nil {
		return validationError("clients", "배열이어야 합니다")
	}

	a.invalidateSnapshot("")
	a.audit(ctx, rc, "admin.import", "settings", strPtr("settings"),
		fmt.Sprintf("설정 가져오기: 설정 %d, 라우트 %d, 역할 %d, 클라이언트 %d",
			counts["settings"], counts["routes"], counts["roles"], counts["clients"]))
	writeJSON(w, 200, map[string]any{"ok": true, "counts": counts})
	return nil
}
