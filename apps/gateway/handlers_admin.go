package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"net/http"
	"regexp"
	"strings"
)

var roleNameRe = regexp.MustCompile(`^[A-Z][A-Z0-9_]{1,63}$`)

func (a *App) resolveRoleIDs(ctx context.Context, roleNames, roleIDs []string) ([]string, error) {
	roles, err := listTyped[RoleDoc](ctx, a.Store, "roles")
	if err != nil {
		return nil, err
	}
	ids := []string{}
	seen := map[string]bool{}
	add := func(id string) {
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	for _, id := range roleIDs {
		found := false
		for _, role := range roles {
			if role.ID == id {
				found = true
			}
		}
		if !found {
			return nil, badRequestError("존재하지 않는 역할입니다: "+id, "")
		}
		add(id)
	}
	for _, name := range roleNames {
		found := ""
		for _, role := range roles {
			if role.Name == name || role.ID == name {
				found = role.ID
			}
		}
		if found == "" {
			return nil, badRequestError("존재하지 않는 역할입니다: "+name, "")
		}
		add(found)
	}
	return ids, nil
}

func (a *App) assertNotLastSuperAdmin(ctx context.Context, user *UserDoc) error {
	roles, err := listTyped[RoleDoc](ctx, a.Store, "roles")
	if err != nil {
		return err
	}
	var superAdmin *RoleDoc
	for i := range roles {
		if roles[i].Name == "SUPER_ADMIN" {
			superAdmin = &roles[i]
		}
	}
	if superAdmin == nil || !contains(user.RoleIDs, superAdmin.ID) {
		return nil
	}
	users, err := listTyped[UserDoc](ctx, a.Store, "users")
	if err != nil {
		return err
	}
	for _, candidate := range users {
		if candidate.ID != user.ID && candidate.Enabled && contains(candidate.RoleIDs, superAdmin.ID) {
			return nil
		}
	}
	return conflictError("마지막 최고 관리자는 삭제·비활성화할 수 없습니다.")
}

// actorCanGrant: 행위자가 보유하지 않은 권한은 누구에게도 부여할 수 없습니다.
// (users:manage만으로 SUPER_ADMIN을 자신에게 부여하는 승격 차단)
func actorCanGrant(rc *requestContext, permissions []string) bool {
	for _, permission := range permissions {
		if !contains(rc.AuthUser.Permissions, permission) {
			return false
		}
	}
	return true
}

func (a *App) permissionsOfRoleIDs(ctx context.Context, roleIDs []string) ([]string, error) {
	roles, err := listTyped[RoleDoc](ctx, a.Store, "roles")
	if err != nil {
		return nil, err
	}
	var out []string
	for _, role := range roles {
		if contains(roleIDs, role.ID) {
			out = append(out, role.Permissions...)
		}
	}
	return out, nil
}

func (a *App) assertCanManageTargetUser(
	ctx context.Context, rc *requestContext, target *UserDoc,
) error {
	if rc.AuthUser.ID == target.ID {
		return nil
	}
	targetPermissions, err := a.permissionsOfRoleIDs(ctx, target.RoleIDs)
	if err != nil {
		return err
	}
	if !actorCanGrant(rc, targetPermissions) {
		return forbiddenError("자신보다 높은 권한의 사용자는 관리할 수 없습니다.", "")
	}
	return nil
}

func (a *App) registerAdminRoutes(rt *router) {
	// ---------- 사용자 ----------
	rt.add(http.MethodGet, "/api/users",
		a.requirePermission("users:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			users, err := listTyped[UserDoc](ctx, a.Store, "users")
			if err != nil {
				return err
			}
			roles, err := listTyped[RoleDoc](ctx, a.Store, "roles")
			if err != nil {
				return err
			}
			items := make([]map[string]any, 0, len(users))
			for i := range users {
				items = append(items, publicUser(&users[i], roles))
			}
			writeJSON(w, 200, paginate(items, parsePageQuery(r.URL.Query(), "username"),
				[]string{"username", "displayName"}))
			return nil
		}))

	rt.add(http.MethodPost, "/api/users",
		a.requirePermission("users:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			body, err := a.readAdminBody(r)
			if err != nil {
				return err
			}
			var input struct {
				Username    *string   `json:"username"`
				DisplayName *string   `json:"displayName"`
				Password    *string   `json:"password"`
				Roles       *[]string `json:"roles"`
				RoleIDs     *[]string `json:"roleIds"`
				Enabled     *bool     `json:"enabled"`
			}
			if err := decodeBody(body, &input); err != nil {
				return err
			}
			if input.Username == nil || input.DisplayName == nil || input.Password == nil {
				return validationError("", "필수 항목이 없습니다")
			}
			if err := checkString("username", *input.Username, 2, 100); err != nil {
				return err
			}
			if err := checkString("displayName", *input.DisplayName, 1, 100); err != nil {
				return err
			}
			if err := checkString("password", *input.Password, 8, 200); err != nil {
				return err
			}
			if err := checkPasswordLength("password", *input.Password); err != nil {
				return err
			}
			if strings.ContainsAny(*input.Username, " \t\r\n") {
				return validationError("username", "공백·제어문자를 포함할 수 없습니다")
			}
			ctx := r.Context()
			users, err := listTyped[UserDoc](ctx, a.Store, "users")
			if err != nil {
				return err
			}
			for _, user := range users {
				if user.Username == *input.Username {
					return conflictError("이미 존재하는 사용자 이름입니다: " + *input.Username)
				}
			}
			roleNames, roleIDList := []string{}, []string{}
			if input.Roles != nil {
				roleNames = *input.Roles
			}
			if input.RoleIDs != nil {
				roleIDList = *input.RoleIDs
			}
			roleIDs, err := a.resolveRoleIDs(ctx, roleNames, roleIDList)
			if err != nil {
				return err
			}
			grantPermissions, err := a.permissionsOfRoleIDs(ctx, roleIDs)
			if err != nil {
				return err
			}
			if !actorCanGrant(rc, grantPermissions) {
				return forbiddenError("자신이 보유하지 않은 권한의 역할은 부여할 수 없습니다.", "")
			}
			hash, err := hashPassword(*input.Password)
			if err != nil {
				return err
			}
			now := nowIso()
			enabled := true
			if input.Enabled != nil {
				enabled = *input.Enabled
			}
			user := UserDoc{
				ID: newID(), Username: *input.Username, DisplayName: *input.DisplayName,
				PasswordHash: hash, RoleIDs: roleIDs, Enabled: enabled,
				MustChangePassword: true, CreatedAt: now, UpdatedAt: now,
			}
			if err := putTyped(ctx, a.Store, "users", user.ID, user); err != nil {
				return err
			}
			a.audit(ctx, rc, "user.create", "user", &user.ID, "사용자 생성: "+user.Username)
			roles, err := listTyped[RoleDoc](ctx, a.Store, "roles")
			if err != nil {
				return err
			}
			writeJSON(w, 201, publicUser(&user, roles))
			return nil
		}))

	rt.add(http.MethodGet, "/api/users/:id",
		a.requirePermission("users:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			user, err := getTyped[UserDoc](r.Context(), a.Store, "users", rc.Params["id"])
			if err != nil {
				return err
			}
			if user == nil {
				return notFoundError("사용자를 찾을 수 없습니다.")
			}
			roles, err := listTyped[RoleDoc](r.Context(), a.Store, "roles")
			if err != nil {
				return err
			}
			writeJSON(w, 200, publicUser(user, roles))
			return nil
		}))

	rt.add(http.MethodPut, "/api/users/:id",
		a.requirePermission("users:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			user, err := getTyped[UserDoc](ctx, a.Store, "users", id)
			if err != nil {
				return err
			}
			if user == nil {
				return notFoundError("사용자를 찾을 수 없습니다.")
			}
			body, err := a.readAdminBody(r)
			if err != nil {
				return err
			}
			var input struct {
				DisplayName *string   `json:"displayName"`
				Roles       *[]string `json:"roles"`
				RoleIDs     *[]string `json:"roleIds"`
				Enabled     *bool     `json:"enabled"`
			}
			if err := decodeBody(body, &input); err != nil {
				return err
			}
			if input.DisplayName != nil {
				if err := checkString("displayName", *input.DisplayName, 1, 100); err != nil {
					return err
				}
				user.DisplayName = *input.DisplayName
			}
			if err := a.assertCanManageTargetUser(ctx, rc, user); err != nil {
				return err
			}
			originalRoleIDs := append([]string{}, user.RoleIDs...)
			originalEnabled := user.Enabled
			if input.Roles != nil || input.RoleIDs != nil {
				roleNames, roleIDList := []string{}, []string{}
				if input.Roles != nil {
					roleNames = *input.Roles
				}
				if input.RoleIDs != nil {
					roleIDList = *input.RoleIDs
				}
				roleIDs, err := a.resolveRoleIDs(ctx, roleNames, roleIDList)
				if err != nil {
					return err
				}
				grantPermissions, err := a.permissionsOfRoleIDs(ctx, roleIDs)
				if err != nil {
					return err
				}
				if !actorCanGrant(rc, grantPermissions) {
					return forbiddenError("자신이 보유하지 않은 권한의 역할은 부여할 수 없습니다.", "")
				}
				user.RoleIDs = roleIDs
			}
			if input.Enabled != nil {
				user.Enabled = *input.Enabled
			}
			// 마지막 최고 관리자가 역할 제거·비활성화로 사라지는 것을 막습니다.
			roles, err := listTyped[RoleDoc](ctx, a.Store, "roles")
			if err != nil {
				return err
			}
			var superAdminID string
			for _, role := range roles {
				if role.Name == "SUPER_ADMIN" {
					superAdminID = role.ID
				}
			}
			wasSuperAdmin := superAdminID != "" && contains(originalRoleIDs, superAdminID) && originalEnabled
			isSuperAdmin := superAdminID != "" && contains(user.RoleIDs, superAdminID) && user.Enabled
			if wasSuperAdmin && !isSuperAdmin {
				probe := *user
				probe.RoleIDs = originalRoleIDs
				probe.Enabled = originalEnabled
				if err := a.assertNotLastSuperAdmin(ctx, &probe); err != nil {
					return err
				}
			}
			if originalEnabled && !user.Enabled {
				user.TokenVersion++
			}
			user.UpdatedAt = nowIso()
			if err := putTyped(ctx, a.Store, "users", id, *user); err != nil {
				return err
			}
			a.audit(ctx, rc, "user.update", "user", &id, "사용자 수정: "+user.Username)
			writeJSON(w, 200, publicUser(user, roles))
			return nil
		}))

	rt.add(http.MethodDelete, "/api/users/:id",
		a.requirePermission("users:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			if rc.AuthUser.ID == id {
				return forbiddenError("자기 자신은 삭제할 수 없습니다.", "")
			}
			user, err := getTyped[UserDoc](ctx, a.Store, "users", id)
			if err != nil {
				return err
			}
			if user == nil {
				return notFoundError("사용자를 찾을 수 없습니다.")
			}
			if err := a.assertCanManageTargetUser(ctx, rc, user); err != nil {
				return err
			}
			if err := a.assertNotLastSuperAdmin(ctx, user); err != nil {
				return err
			}
			if _, err := a.Store.Remove(ctx, "users", id); err != nil {
				return err
			}
			a.audit(ctx, rc, "user.delete", "user", &id, "사용자 삭제: "+user.Username)
			writeJSON(w, 200, map[string]any{"ok": true})
			return nil
		}))

	rt.add(http.MethodPost, "/api/users/:id/reset-password",
		a.requirePermission("users:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			user, err := getTyped[UserDoc](ctx, a.Store, "users", id)
			if err != nil {
				return err
			}
			if user == nil {
				return notFoundError("사용자를 찾을 수 없습니다.")
			}
			body, err := a.readAdminBody(r)
			if err != nil {
				return err
			}
			var input struct {
				NewPassword *string `json:"newPassword"`
			}
			if err := decodeBody(body, &input); err != nil {
				return err
			}
			temporaryPassword := ""
			if input.NewPassword != nil {
				if err := checkString("newPassword", *input.NewPassword, 8, 200); err != nil {
					return err
				}
				if err := checkPasswordLength("newPassword", *input.NewPassword); err != nil {
					return err
				}
				temporaryPassword = *input.NewPassword
			} else {
				random := make([]byte, 9)
				if _, err := rand.Read(random); err != nil {
					return err
				}
				temporaryPassword = "Sg!" + base64.RawURLEncoding.EncodeToString(random)
			}
			hash, err := hashPassword(temporaryPassword)
			if err != nil {
				return err
			}
			if err := a.assertCanManageTargetUser(ctx, rc, user); err != nil {
				return err
			}
			user.PasswordHash = hash
			user.MustChangePassword = true
			user.TokenVersion++
			user.UpdatedAt = nowIso()
			if err := putTyped(ctx, a.Store, "users", id, *user); err != nil {
				return err
			}
			a.audit(ctx, rc, "user.reset-password", "user", &id, "비밀번호 초기화: "+user.Username)
			response := map[string]any{"ok": true, "mustChangePassword": true}
			if input.NewPassword == nil {
				response["temporaryPassword"] = temporaryPassword
			}
			writeJSON(w, 200, response)
			return nil
		}))

	// ---------- 역할·권한 ----------
	rt.add(http.MethodGet, "/api/permissions",
		a.requirePermission("roles:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			writeJSON(w, 200, map[string]any{"items": permissions, "total": len(permissions)})
			return nil
		}))

	rt.add(http.MethodGet, "/api/roles",
		a.requirePermission("roles:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			roles, err := listTyped[RoleDoc](r.Context(), a.Store, "roles")
			if err != nil {
				return err
			}
			items := make([]map[string]any, 0, len(roles))
			for i := range roles {
				items = append(items, toMap(roles[i]))
			}
			writeJSON(w, 200, paginate(items, parsePageQuery(r.URL.Query(), "name"),
				[]string{"name", "description"}))
			return nil
		}))

	rt.add(http.MethodPost, "/api/roles",
		a.requirePermission("roles:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			body, err := a.readAdminBody(r)
			if err != nil {
				return err
			}
			var input struct {
				Name        *string   `json:"name"`
				Description *string   `json:"description"`
				Permissions *[]string `json:"permissions"`
			}
			if err := decodeBody(body, &input); err != nil {
				return err
			}
			if input.Name == nil || !roleNameRe.MatchString(*input.Name) {
				return validationError("name", "역할 이름은 대문자·숫자·_ 형식입니다.")
			}
			description := ""
			if input.Description != nil {
				if err := checkString("description", *input.Description, 0, 500); err != nil {
					return err
				}
				description = *input.Description
			}
			permissionList := []string{}
			if input.Permissions != nil {
				permissionList = *input.Permissions
			}
			for _, code := range permissionList {
				if !isPermissionCode(code) {
					return badRequestError("알 수 없는 권한 코드가 포함되어 있습니다.", "")
				}
			}
			if !actorCanGrant(rc, permissionList) {
				return forbiddenError("자신이 보유하지 않은 권한은 역할에 부여할 수 없습니다.", "")
			}
			ctx := r.Context()
			roles, err := listTyped[RoleDoc](ctx, a.Store, "roles")
			if err != nil {
				return err
			}
			for _, role := range roles {
				if role.Name == *input.Name {
					return conflictError("이미 존재하는 역할입니다: " + *input.Name)
				}
			}
			now := nowIso()
			role := RoleDoc{
				ID: newID(), Name: *input.Name, Description: description,
				Permissions: permissionList, System: false,
				CreatedAt: now, UpdatedAt: now,
			}
			if err := putTyped(ctx, a.Store, "roles", role.ID, role); err != nil {
				return err
			}
			a.audit(ctx, rc, "role.create", "role", &role.ID, "역할 생성: "+role.Name)
			writeJSON(w, 201, role)
			return nil
		}))

	rt.add(http.MethodGet, "/api/roles/:id",
		a.requirePermission("roles:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			role, err := getTyped[RoleDoc](r.Context(), a.Store, "roles", rc.Params["id"])
			if err != nil {
				return err
			}
			if role == nil {
				return notFoundError("역할을 찾을 수 없습니다.")
			}
			writeJSON(w, 200, role)
			return nil
		}))

	rt.add(http.MethodPut, "/api/roles/:id",
		a.requirePermission("roles:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			role, err := getTyped[RoleDoc](ctx, a.Store, "roles", id)
			if err != nil {
				return err
			}
			if role == nil {
				return notFoundError("역할을 찾을 수 없습니다.")
			}
			body, err := a.readAdminBody(r)
			if err != nil {
				return err
			}
			var input struct {
				Name        *string   `json:"name"`
				Description *string   `json:"description"`
				Permissions *[]string `json:"permissions"`
			}
			if err := decodeBody(body, &input); err != nil {
				return err
			}
			if input.Name != nil && !roleNameRe.MatchString(*input.Name) {
				return validationError("name", "역할 이름은 대문자·숫자·_ 형식입니다.")
			}
			if input.Description != nil {
				if err := checkString("description", *input.Description, 0, 500); err != nil {
					return err
				}
			}
			// Node판 zod partial 스키마는 기본값이 항상 적용되어,
			// 생략한 description/permissions는 ''/[]로 초기화됩니다.
			if input.Description == nil {
				empty := ""
				input.Description = &empty
			}
			if input.Permissions == nil {
				empty := []string{}
				input.Permissions = &empty
			}
			if role.Name == "SUPER_ADMIN" {
				// 최고 관리자 권한은 잠금 해제할 수 없습니다(자기 잠금 방지).
				role.Permissions = allPermissions()
				role.Description = *input.Description
			} else {
				if input.Name != nil && *input.Name != role.Name {
					if role.System {
						return forbiddenError("시스템 역할 이름은 변경할 수 없습니다.", "")
					}
					roles, err := listTyped[RoleDoc](ctx, a.Store, "roles")
					if err != nil {
						return err
					}
					for _, candidate := range roles {
						if candidate.Name == *input.Name && candidate.ID != id {
							return conflictError("이미 존재하는 역할입니다: " + *input.Name)
						}
					}
					role.Name = *input.Name
				}
				if input.Description != nil {
					role.Description = *input.Description
				}
				if input.Permissions != nil {
					for _, code := range *input.Permissions {
						if !isPermissionCode(code) {
							return badRequestError("알 수 없는 권한 코드가 포함되어 있습니다.", "")
						}
					}
					role.Permissions = *input.Permissions
				}
			}
			if !actorCanGrant(rc, role.Permissions) {
				return forbiddenError("자신이 보유하지 않은 권한은 역할에 부여할 수 없습니다.", "")
			}
			role.UpdatedAt = nowIso()
			if err := putTyped(ctx, a.Store, "roles", id, *role); err != nil {
				return err
			}
			a.audit(ctx, rc, "role.update", "role", &id, "역할 수정: "+role.Name)
			writeJSON(w, 200, role)
			return nil
		}))

	rt.add(http.MethodDelete, "/api/roles/:id",
		a.requirePermission("roles:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			role, err := getTyped[RoleDoc](ctx, a.Store, "roles", id)
			if err != nil {
				return err
			}
			if role == nil {
				return notFoundError("역할을 찾을 수 없습니다.")
			}
			if role.System {
				return forbiddenError("시스템 역할은 삭제할 수 없습니다.", "")
			}
			users, err := listTyped[UserDoc](ctx, a.Store, "users")
			if err != nil {
				return err
			}
			for _, user := range users {
				if contains(user.RoleIDs, id) {
					return conflictError("이 역할을 사용하는 사용자가 있어 삭제할 수 없습니다.")
				}
			}
			if _, err := a.Store.Remove(ctx, "roles", id); err != nil {
				return err
			}
			a.audit(ctx, rc, "role.delete", "role", &id, "역할 삭제: "+role.Name)
			writeJSON(w, 200, map[string]any{"ok": true})
			return nil
		}))

	// ---------- 설정 ----------
	rt.add(http.MethodGet, "/api/settings",
		a.requirePermission("settings:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			values, err := a.Settings.Values(r.Context())
			if err != nil {
				return err
			}
			writeJSON(w, 200, map[string]any{"values": values})
			return nil
		}))

	rt.add(http.MethodPut, "/api/settings",
		a.requirePermission("settings:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			body, err := a.readAdminBody(r)
			if err != nil {
				return err
			}
			rawValues, ok := body["values"].(map[string]any)
			if !ok {
				return validationError("values", "필수입니다")
			}
			values := normalizeJSONNumbers(rawValues).(map[string]any)
			if err := validateSettingValues(values); err != nil {
				return err
			}
			updated, err := a.Settings.Update(r.Context(), values)
			if err != nil {
				return err
			}
			keys := make([]string, 0, len(values))
			for key := range values {
				keys = append(keys, key)
			}
			a.audit(r.Context(), rc, "settings.update", "settings", strPtr("settings"),
				"설정 변경: "+strings.Join(keys, ", "))
			writeJSON(w, 200, map[string]any{"values": updated})
			return nil
		}))

	// ---------- 설정 내보내기/가져오기 ----------
	rt.add(http.MethodGet, "/api/admin/export",
		a.requirePermission("settings:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			routes, err := listTyped[RouteDoc](ctx, a.Store, "routes")
			if err != nil {
				return err
			}
			clients, err := listTyped[ClientDoc](ctx, a.Store, "clients")
			if err != nil {
				return err
			}
			roles, err := listTyped[RoleDoc](ctx, a.Store, "roles")
			if err != nil {
				return err
			}
			settings, err := a.Settings.Values(ctx)
			if err != nil {
				return err
			}
			routeMaps := make([]map[string]any, 0, len(routes))
			for i := range routes {
				m := a.publicRoute(&routes[i])
				delete(m, "circuitState")
				routeMaps = append(routeMaps, m)
			}
			clientMaps := make([]map[string]any, 0, len(clients))
			for i := range clients {
				clientMaps = append(clientMaps, publicClient(&clients[i]))
			}
			if roles == nil {
				roles = []RoleDoc{}
			}
			writeJSON(w, 200, map[string]any{
				"version": 1, "exportedAt": nowIso(), "settings": settings,
				"routes": routeMaps, "roles": roles, "clients": clientMaps,
			})
			return nil
		}))

	rt.add(http.MethodPost, "/api/admin/import",
		a.requirePermission("settings:manage", a.handleAdminImport))

	// ---------- AI ----------
	rt.add(http.MethodGet, "/api/ai/status",
		a.requirePermission("ai:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			suggestions, err := listTyped[SuggestionDoc](r.Context(), a.Store, "suggestions")
			if err != nil {
				return err
			}
			pending := 0
			for _, suggestion := range suggestions {
				if suggestion.Status == "pending" {
					pending++
				}
			}
			external := a.externalAIConfigured()
			var model any
			note := "외부 AI 키가 없어 규칙 기반 분석만 동작합니다."
			if external {
				model = a.Config.AIModel
				note = "규칙 기반 분석과 외부 AI 분석을 함께 사용합니다."
			}
			writeJSON(w, 200, map[string]any{
				"enabled":   a.Settings.Boolean(r.Context(), "ai.enabled"),
				"ruleBased": true, "externalAi": external, "model": model,
				"pendingSuggestions": pending, "note": note,
			})
			return nil
		}))

	rt.add(http.MethodPost, "/api/ai/analyze",
		a.requirePermission("ai:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			if !a.Settings.Boolean(ctx, "ai.enabled") {
				return forbiddenError("AI 분석이 설정에서 비활성화되어 있습니다.", "AI_DISABLED")
			}
			a.flushRequestLogs(ctx)
			result, err := a.analyze(ctx)
			if err != nil {
				return err
			}
			a.audit(ctx, rc, "ai.analyze", "ai", nil,
				fmt.Sprintf("AI 분석 실행: 로그 %d건, 제안 %d건 생성", result.AnalyzedLogs, len(result.Created)))
			writeJSON(w, 200, map[string]any{
				"created": result.Created, "externalAi": result.ExternalAI,
				"externalError": result.ExternalError, "analyzedLogs": result.AnalyzedLogs,
			})
			return nil
		}))

	rt.add(http.MethodGet, "/api/ai/suggestions",
		a.requirePermission("ai:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			suggestions, err := listTyped[SuggestionDoc](r.Context(), a.Store, "suggestions")
			if err != nil {
				return err
			}
			status := r.URL.Query().Get("status")
			var items []map[string]any
			for i := range suggestions {
				if status != "" && suggestions[i].Status != status {
					continue
				}
				items = append(items, toMap(suggestions[i]))
			}
			writeJSON(w, 200, paginate(items, parsePageQuery(r.URL.Query(), "createdAt"),
				[]string{"title", "description", "type", "routeSlug"}))
			return nil
		}))

	rt.add(http.MethodPost, "/api/ai/suggestions/:id/approve",
		a.requirePermission("ai:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			suggestion, err := getTyped[SuggestionDoc](ctx, a.Store, "suggestions", id)
			if err != nil {
				return err
			}
			if suggestion == nil {
				return notFoundError("제안을 찾을 수 없습니다.")
			}
			if suggestion.Status != "pending" {
				return conflictError("이미 처리된 제안입니다.")
			}
			applied := "반영할 자동 조치가 없습니다(확인 완료로 처리)."
			if suggestion.RouteSlug != nil && suggestion.Action.Kind != "none" {
				routes, err := listTyped[RouteDoc](ctx, a.Store, "routes")
				if err != nil {
					return err
				}
				for i := range routes {
					route := &routes[i]
					if route.Slug != *suggestion.RouteSlug {
						continue
					}
					switch suggestion.Action.Kind {
					case "route.rateLimit":
						current := route.RateLimitPerMinute
						if current <= 0 {
							current = 600
						}
						if suggestion.Action.Value != nil {
							route.RateLimitPerMinute = int(*suggestion.Action.Value)
							if route.RateLimitPerMinute < 1 {
								route.RateLimitPerMinute = 1
							}
							if route.RateLimitPerMinute > 1000000 {
								route.RateLimitPerMinute = 1000000
							}
						} else {
							route.RateLimitPerMinute = current * 2
						}
						applied = fmt.Sprintf("%s 분당 제한을 %d으로 상향", route.Slug, route.RateLimitPerMinute)
					case "route.timeout":
						if suggestion.Action.Value != nil && *suggestion.Action.Value != 0 {
							route.TimeoutMs = int(*suggestion.Action.Value)
							if route.TimeoutMs < 100 {
								route.TimeoutMs = 100
							}
							if route.TimeoutMs > 300000 {
								route.TimeoutMs = 300000
							}
							applied = fmt.Sprintf("%s 타임아웃을 %dms로 변경", route.Slug, route.TimeoutMs)
						}
					case "route.retry":
						if suggestion.Action.Value != nil {
							route.RetryCount = int(*suggestion.Action.Value)
							if route.RetryCount < 0 {
								route.RetryCount = 0
							}
							if route.RetryCount > 5 {
								route.RetryCount = 5
							}
							applied = fmt.Sprintf("%s 재시도 횟수를 %d로 변경", route.Slug, route.RetryCount)
						}
					case "route.disable":
						route.Enabled = false
						applied = route.Slug + " 라우트 비활성화"
					}
					route.UpdatedAt = nowIso()
					if err := putTyped(ctx, a.Store, "routes", route.ID, *route); err != nil {
						return err
					}
					a.invalidateSnapshot(route.Slug)
				}
			}
			suggestion.Status = "approved"
			suggestion.DecidedBy = &rc.AuthUser.Username
			now := nowIso()
			suggestion.DecidedAt = &now
			suggestion.UpdatedAt = now
			if err := putTyped(ctx, a.Store, "suggestions", id, *suggestion); err != nil {
				return err
			}
			a.audit(ctx, rc, "ai.suggestion.approve", "suggestion", &id,
				"제안 승인: "+suggestion.Title+" / "+applied)
			writeJSON(w, 200, map[string]any{"suggestion": suggestion, "applied": applied})
			return nil
		}))

	rt.add(http.MethodPost, "/api/ai/suggestions/:id/reject",
		a.requirePermission("ai:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			suggestion, err := getTyped[SuggestionDoc](ctx, a.Store, "suggestions", id)
			if err != nil {
				return err
			}
			if suggestion == nil {
				return notFoundError("제안을 찾을 수 없습니다.")
			}
			if suggestion.Status != "pending" {
				return conflictError("이미 처리된 제안입니다.")
			}
			suggestion.Status = "rejected"
			suggestion.DecidedBy = &rc.AuthUser.Username
			now := nowIso()
			suggestion.DecidedAt = &now
			suggestion.UpdatedAt = now
			if err := putTyped(ctx, a.Store, "suggestions", id, *suggestion); err != nil {
				return err
			}
			a.audit(ctx, rc, "ai.suggestion.reject", "suggestion", &id, "제안 거부: "+suggestion.Title)
			writeJSON(w, 200, map[string]any{"suggestion": suggestion})
			return nil
		}))
}

// normalizeJSONNumbers는 json.Number를 float64로 바꿉니다(설정값 저장 형태 통일).
func normalizeJSONNumbers(value any) any {
	switch v := value.(type) {
	case map[string]any:
		out := make(map[string]any, len(v))
		for key, item := range v {
			out[key] = normalizeJSONNumbers(item)
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = normalizeJSONNumbers(item)
		}
		return out
	default:
		if number, ok := value.(interface{ Float64() (float64, error) }); ok {
			if parsed, err := number.Float64(); err == nil {
				return parsed
			}
		}
		return value
	}
}
